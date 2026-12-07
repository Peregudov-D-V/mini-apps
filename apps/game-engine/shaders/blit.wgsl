// blit.wgsl — всё, что попадает на экран, и слияние кадра при наполнении статики.
//
// Экран между кадрами ничего не хранит, поэтому кадр живёт в текстуре
// (см. js/gfx/renderer.js): её можно наполнять по частям, а на экран — целиком.
//
// fs_present — кадр тел на экран: небо кладётся сверху по маске из прозрачности.
//              Кадр тел (shaders/scene.wgsl) неба не содержит: rgb — цвет поверхности,
//              УЖЕ УМНОЖЕННЫЙ на «небо ли здесь» (предумноженный), a — сама маска
//              (1 там, где небо, 0 там, где тело). Поэтому небо складывается
//              умножением, а не выбором одного из двух: у мягкого края линии
//              (shaders/wire.wgsl) маска дробная, и это то, что нужно —
//              (1−a)·небо + a·линия.
//              Само небо — готовая картинка из отдельного прохода (shaders/sky.wgsl),
//              поэтому здесь только две выборки: градиент, солнце и звёзды
//              уже нарисованы и не считаются на каждый кадр заново.
// fs_sky_only — только небо: тела выключены, кадр тел не читается вовсе (ни маски,
//              ни выборки). Нагрузка — как у пустой сцены: один проход неба в кеше
//              и одна выборка на пиксель экрана.
// fs_copy    — просто текстура кадра в другую текстуру (растяжка при наполнении).
// fs_merge   — слияние «своего» прохода с уже собранным кадром: точки решётки
//              берутся из маленькой текстуры (её пиксель — это точка полного кадра,
//              поэтому никакого сглаживания), остальные пиксели — из собранного.
//              Два прохода с разными смещениями дают вдвое больше точек, весь
//              квадрат решётки — целый кадр без единой растянутой точки.

//#include params.wgsl

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@group(0) @binding(0) var src : texture_2d<f32>;   // кадр тел: rgb — поверхность, a — маска неба
@group(0) @binding(1) var samp : sampler;
@group(0) @binding(2) var acc : texture_2d<f32>;   // уже собранный кадр

// решётка: шаг и смещение первой точки
struct Merge {
  step : f32,
  ox   : f32,
  oy   : f32,
  pad  : f32,
};
@group(0) @binding(3) var<uniform> M : Merge;

// значения кадра: камера, солнце (для неба), яркость, время
@group(0) @binding(4) var<uniform> P : Params;

// готовая картинка неба (отдельный проход, shaders/sky.wgsl)
@group(0) @binding(5) var skyTex : texture_2d<f32>;

//#include common.wgsl

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var o : VSOut;
  o.clip = vec4f(xy, 0.0, 1.0);
  o.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return o;
}

@fragment
fn fs_copy(v : VSOut) -> @location(0) vec4f {
  return textureSample(src, samp, v.uv);
}

// Кадр тел + небо поверх него = кадр на экран.
// Небо берётся готовой картинкой того же размера, что и кадр тел: она пересчитывается
// только при смене камеры или солнца (js/gfx/renderer.js → drawSky), а не каждый кадр.
@fragment
fn fs_present(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));

  // маска неба: a — 1 там, где небо, 0 там, где тело, и дробная на мягком
  // краю линии. Цвет кадра предумножен на неё — так небо и кладётся одним умножением
  let f = textureSample(src, samp, v.uv);
  let sky = textureSample(skyTex, samp, v.uv).rgb;
  var col = f.rgb + sky * f.a;

  // яркость с процессора + дизеринг против полос на градиентах
  col = col * max(P.extra.x, 0.05);
  let px = v.uv * size;
  let dither = (hash21(px + vec2f(P.time * 37.0, 11.0)) - 0.5) * (1.0 / 255.0);
  col = col + vec3f(dither, dither, dither);
  return vec4f(clamp(col, vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 1.0)), 1.0);
}

@fragment
fn fs_sky_only(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  var col = textureSample(skyTex, samp, v.uv).rgb * max(P.extra.x, 0.05);
  let px = v.uv * size;
  let dither = (hash21(px + vec2f(P.time * 37.0, 11.0)) - 0.5) * (1.0 / 255.0);
  col = col + vec3f(dither, dither, dither);
  return vec4f(clamp(col, vec3f(0.0, 0.0, 0.0), vec3f(1.0, 1.0, 1.0)), 1.0);
}

@fragment
fn fs_merge(v : VSOut) -> @location(0) vec4f {
  let p = vec2i(vec2u(v.clip.xy));
  let s = max(i32(M.step), 1);

  // Оба значения берём всегда, а выбираем без ветвления: textureSample нельзя
  // звать под условием (выборка должна быть в едином потоке управления).
  // Точка этого прохода: пиксель маленькой текстуры — ровно эта точка кадра.
  let own = textureLoad(src, vec2i(p.x / s, p.y / s), 0);
  // Остальное — из собранного кадра (для первого прохода — растянутый кадр движения).
  let accCol = textureSample(acc, samp, v.uv);

  let mine = (p.x % s == i32(M.ox)) && (p.y % s == i32(M.oy));
  return select(accCol, own, mine);
}
