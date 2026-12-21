// blit.wgsl — сборка кадра на экран, копии текстур и показ промежуточной текстуры.
//
// Экран между кадрами ничего не хранит, поэтому слои живут в своих текстурах
// (см. js/gfx/renderer.js):
//   грани   — shaders/scene.wgsl: цвет + маска неба (a) и расстояния граней (r32float);
//   рёбра   — shaders/wire_round.wgsl, wire_poly.wgsl, wire_box.wgsl (компоненты)
//              и wire_merge.wgsl (сборка): цвет×покрытие + маска неба слоя рёбер
//              (1−покрытие) и расстояния рёбер (r32float);
//   небо    — shaders/sky.wgsl  : готовая картинка неба (обновляется по требованию).
//
// fs_present — сборка финального кадра из двух слоёв и неба:
//              • грани поверх неба по маске граней:  base = face.rgb + sky·face.a;
//              • рёбра поверх граней: линия видна, если её z не дальше z грани
//                (допуск в полтора пикселя, как в компонентах рёбер) или буфер граней
//                выключен («линии сквозь тела», бит 6 counts.w, или грани выключены);
//              • мягкий край линии подмешивается к грани и небу по её маске:
//                col = wire.rgb + base · wire.a  (wire.rgb уже умножен на покрытие).
//              Яркость с процессора (P.extra.x) и дизеринг — в конце.
// fs_sky_only — только небо: тела и рёбра выключены, слои не читаются вовсе.
// fs_copy     — цветная текстура → текстура (подложка паузы) или → экран (показ).
// fs_copy_depth — буфер расстояний → буфер расстояний (подложка паузы, r32float).
// fs_view_depth — показ буфера расстояний на экран тем же логарифмическим
//              градиентом, что и миниатюры панели (диапазон — в V).

//#include params.wgsl

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@group(0) @binding(0) var facesTex : texture_2d<f32>;    // цвет граней + маска неба (a)
@group(0) @binding(1) var samp : sampler;
@group(0) @binding(2) var skyTex : texture_2d<f32>;      // готовая картинка неба
@group(0) @binding(3) var<uniform> P : Params;
@group(0) @binding(4) var facesZ : texture_2d<f32>;      // расстояния граней (r32float)
@group(0) @binding(5) var wireTex : texture_2d<f32>;     // цвет×покрытие рёбер + маска неба (a)
@group(0) @binding(6) var wireZ : texture_2d<f32>;       // расстояния рёбер (r32float)

// показ буфера расстояний: диапазон логарифмической шкалы (миниатюры считают свой)
struct View {
  lmin : f32,
  lspan : f32,
  pad0 : f32,
  pad1 : f32,
};
@group(0) @binding(7) var<uniform> V : View;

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

// расстояние из буфера (r32float не фильтруется — читаем по ближайшему пикселю)
fn loadDist(t : texture_2d<f32>, uv : vec2f) -> f32 {
  let dims = vec2i(textureDimensions(t));
  let p = clamp(vec2i(uv * vec2f(dims)), vec2i(0, 0), dims - vec2i(1, 1));
  return textureLoad(t, p, 0).x;
}

// Сборка кадра: грани + рёбра + небо.
@fragment
fn fs_present(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let flags = P.counts.w;
  let facesOn = (flags & 1u) != 0u;
  // рёбра включены, если разрешён хотя бы один компонент (биты 7–9 counts.w)
  // и для него есть вид тел (биты 1–4: 1 примитивы, 2 коробки, 3 сетка, 4 BVH)
  let wireOn = ((flags & 128u) != 0u && (flags & 2u) != 0u) ||
    ((flags & 256u) != 0u && (flags & 10u) != 0u) ||
    ((flags & 512u) != 0u && (flags & 20u) != 0u);
  let through = (flags & 64u) != 0u;         // «линии сквозь тела»

  let sky = textureSample(skyTex, samp, v.uv).rgb;

  // слой граней поверх неба
  var base = sky;
  var faceZ = -1.0;
  if (facesOn) {
    let f = textureSample(facesTex, samp, v.uv);
    faceZ = loadDist(facesZ, v.uv);
    base = f.rgb + sky * f.a;
  }

  // слой рёбер поверх граней: z-буфер рёбер против z-буфера граней,
  // мягкий край линии — по её маске (a = 1 − покрытие)
  var col = base;
  if (wireOn) {
    let w = textureSample(wireTex, samp, v.uv);
    let wz = loadDist(wireZ, v.uv);
    var vis = wz >= 0.0 && w.a < 0.999;
    if (vis && !through && facesOn && faceZ >= 0.0) {
      let kpx = 2.0 * P.frame.x / size.y;
      vis = wz <= faceZ * (1.0 + kpx * 1.5);
    }
    if (vis) {
      col = w.rgb + base * w.a;
    }
  }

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

// копия цветной текстуры: подложка полного кадра на паузе или показ текстуры на экран
@fragment
fn fs_copy(v : VSOut) -> @location(0) vec4f {
  return textureSample(facesTex, samp, v.uv);
}

// копия буфера расстояний (r32float → r32float): ближайший пиксель источника
@fragment
fn fs_copy_depth(v : VSOut) -> @location(0) f32 {
  return loadDist(facesZ, v.uv);
}

// градиент расстояний — тот же, что у миниатюр панели (js/gfx/renderer.js → DEPTH_RAMP)
fn depthRamp(t : f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0) * 4.0;
  let i = min(i32(floor(x)), 3);
  let f = x - f32(i);
  var c : array<vec3f, 5> = array<vec3f, 5>(
    vec3f(0.992, 0.906, 0.145),
    vec3f(0.624, 0.792, 0.227),
    vec3f(0.149, 0.588, 0.471),
    vec3f(0.192, 0.306, 0.549),
    vec3f(0.180, 0.047, 0.329));
  return mix(c[i], c[i + 1], f);
}

@fragment
fn fs_view_depth(v : VSOut) -> @location(0) vec4f {
  let d = loadDist(facesZ, v.uv);
  if (d > 1e-6) {
    let t = (log(d) - V.lmin) / max(V.lspan, 1e-6);
    return vec4f(depthRamp(t), 1.0);
  }
  if (d < -1e-6) {
    return vec4f(0.306, 0.337, 0.388, 1.0);   // здесь небо
  }
  return vec4f(0.102, 0.118, 0.149, 1.0);     // сюда ещё не писали
}
