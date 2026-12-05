// sky.wgsl — НЕБО ОТДЕЛЬНЫМ ПРОХОДОМ.
//
// Это самостоятельный шейдер: он рисует только небо — градиент, диск и ореол
// солнца, закатную полосу, звёзды — в свою текстуру. Тела сюда не попадают:
// их рисует shaders/scene.wgsl, а соединяет их shaders/blit.wgsl → fs_present
// по маске неба из прозрачности кадра тел.
//
// Почему отдельный проход, а не как раньше — одной строкой посреди кадра:
//   * небо не зависит от тел вообще, поэтому его не надо считать заново каждый
//     кадр. Оно меняется только вместе с камерой и солнцем — значит, его можно
//     посчитать ОДИН раз и хранить (см.
//     js/gfx/renderer.js → drawSky / skyKey). На неподвижной камере это
//     выкидывает из кадра всю цену неба — а она была не маленькой: там pow(),
//     smoothstep, хеши звёзд на каждый пиксель;
//   * по этой же картинке неба считается дымка в проходе тел (далёкое тело
//     уходит в небо того пикселя, который за ним) — без второй копии формул;
//   * маска неба остаётся в прозрачности кадра тел. Следующий шаг — засветка
//     тел на границе с солнцем (см. README, «Что делать дальше»).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var o : VSOut;
  o.clip = vec4f(xy, 0.0, 1.0);
  o.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return o;
}

// ------------------------------------------------------------
// 1. ЗВЁЗДЫ — сетка ячеек по направлению луча, в каждой ячейке своя звезда.
//    Дорогое (цвет, яркость) считается только там, где звезда
//    действительно накрыла пиксель; остальные случаи — те же нули, но сразу.
// ------------------------------------------------------------

fn starField(rd : vec3f, ro : vec3f, dayFactor : f32, cosSun : f32) -> vec3f {
  let zero = vec3f(0.0, 0.0, 0.0);

  // условия, при которых вклад всё равно ноль (см. vis ниже)
  if (dayFactor >= 1.0) { return zero; }        // день: (1 - day) = 0
  if (cosSun > 0.985) { return zero; }          // рядом с солнцем: засветка
  if (rd.y <= -0.02) { return zero; }           // ниже горизонта: купол = 0

  let sd = normalize(rd + ro * 0.0008);

  let cellF = sd * 90.0;
  let cell = floor(cellF);
  let fcell = fract(cellF);

  let seed = hash21(vec2f(cell.x, cell.y) + vec2f(cell.z * 17.0));

  if (hash11(seed + 0.37) < 0.80) { return zero; }   // step(0.80, …): в ячейке нет звезды
  let starPos = vec3f(hash11(seed + 1.11), hash11(seed + 2.27), hash11(seed + 3.73));
  let starRadius = mix(0.22, 0.60, hash11(seed + 5.17));

  let d3 = fcell - starPos;
  let dist = sqrt(dot(d3, d3));
  if (dist >= starRadius) { return zero; }           // звезда не накрыла этот пиксель

  let shape = 1.0 - smoothstep(starRadius * 0.15, starRadius, dist);

  // яркость: совсем тусклых нет — иначе на малом кадре звёзды не видно совсем
  let b = hash11(seed + 7.91);
  let brightness = 0.60 + pow2(b) * 1.4;
  let tintMix = hash31(seed + 5.23).r;
  let tint = mix(vec3f(0.75, 0.85, 1.0), vec3f(1.0, 0.85, 0.7), tintMix);

  // Небо статично: звёзды не мерцают. Иначе картинка неба зависела бы от времени
  // и пересчитывалась бы каждый кадр — кеш (см. skyKey) терял бы весь смысл.

  let sunOcclusion = 1.0 - smoothstep(0.92, 0.985, cosSun);   // рядом с солнцем звёзд нет
  // у самого горизонта звёзды гасим, но быстро: рамка кадра низкая, иначе их не видно совсем
  let dome = smoothstep(-0.02, 0.25, rd.y);
  let vis = (1.0 - dayFactor) * sunOcclusion * dome;

  return tint * (shape * brightness * vis);
}

// ------------------------------------------------------------
// 2. НЕБО И СОЛНЦЕ. Цвет и сила солнца, день и закат приходят с процессора
//    (зависят от высоты над горизонтом), поэтому закат/ночь — это ползунок.
// ------------------------------------------------------------

fn skyColor(rd : vec3f, sun : vec3f, cosSun : f32, dayFactor : f32,
            sunVis : f32, dusk : f32) -> vec3f {
  let dayNear = vec3f(0.55, 0.75, 1.00);
  let dayFar = vec3f(0.05, 0.12, 0.35);
  let nightCol = vec3f(0.01, 0.02, 0.05);

  let dayCol = mix(dayFar, dayNear, pow(cosSun, 1.6));
  var col = mix(nightCol, dayCol, dayFactor);

  // в стороне от солнца ни одна из этих добавок не даёт ничего: экономим три степени
  if (cosSun > 0.0) {
    // закатная полоса у горизонта
    let horizon = 1.0 - saturate(abs(rd.y) * 2.5);
    col = mix(col, vec3f(1.0, 0.55, 0.20), horizon * dusk * pow2(cosSun) * 0.55);

    // диск и широкое рассеяние вокруг солнца
    let disk = smoothstep(0.9995, 0.9998, cosSun);
    let scatter = pow6(cosSun);
    var glow = disk * 4.0 + scatter * 0.15;

    // ореол виден только вплотную к солнцу (pow(0.5, 200) ≈ 0) — остальным он не нужен
    if (cosSun > 0.5) {
      glow = glow + pow200(cosSun) * 0.8;
    }

    col = col + sun * glow * sunVis;
  }

  return col;
}

@fragment
fn fs_sky(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let aspect = size.x / size.y;
  let roW = P.camPos.xyz + P.origin.xyz;    // звёзды живут в мире, не в системе сцены
  let rd = camRay(v.uv, aspect);
  let cosSun = saturate(dot(rd, P.sunDir.xyz));

  // звёзды — всегда часть неба (ночью их видно, днём dayFactor их гасит)
  let col = skyColor(rd, P.frame2.yzw, cosSun, P.frame.y, P.frame.z, P.frame.w)
    + starField(rd, roW, P.frame.y, cosSun);
  return vec4f(col, 1.0);
}
