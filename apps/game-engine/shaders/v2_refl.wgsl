// v2_refl.wgsl — ПЕРЕНАПРАВЛЕНИЕ ЛУЧА И ОТРАЖЕНИЯ.
//
// Из произвольной точки (поверхность из v2_geom) пускает вторичный луч по
// заданному направлению (отражение взгляда от нормали) и ищет попадание по той же
// сцене (traceScene). Без попадания берётся небо этого пикселя. Это первый шаг
// к «перенаправлению луча из произвольной точки и угла»: позже сюда же придут
// SDF-рендер и объёмные эффекты — им нужна ровно эта операция.
//
// Работает ПОСЛЕ материалов: силу отражения даёт surface.a (таблица материалов),
// а если включён рубильник «отражения везде» — константа REFL_ALL варианта.
//
// РАЗДЕЛЕНИЕ РЕСУРСОВ: сцену этот проход только ЧИТАЕТ (буферы и нормаль/dist),
// а пишет в СВОЮ текстуру refl; исходные карты не перезаписываются, поэтому
// чтения-записи одной текстуры здесь не возникает (для таких случаев — пара
// ping-pong, см. v2_mod.wgsl).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

@group(0) @binding(7) var surfaceTex : texture_2d<f32>;
@group(0) @binding(8) var normalTex : texture_2d<f32>;
@group(0) @binding(9) var distTex : texture_2d<f32>;
@group(0) @binding(10) var skyTex : texture_2d<f32>;
@group(0) @binding(11) var skySamp : sampler;

// 0 — только там, где материал просит (surface.a > 0); >0 — отражение везде
const REFL_ALL : f32 = {{V2_REFL_ALL:0.0}};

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

@fragment
fn fs_main(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let p = vec2i(v.clip.xy);
  // небо пикселя читаем ДО ветвлений: textureSample обязан быть в едином потоке
  let skyCol = textureSample(skyTex, skySamp, v.uv).rgb;
  let t = textureLoad(distTex, p, 0).x;
  if (t < 0.0) { return vec4f(0.0, 0.0, 0.0, 0.0); }

  let surf = textureLoad(surfaceTex, p, 0);
  let strength = max(surf.a, REFL_ALL);
  if (strength <= 1e-4) { return vec4f(0.0, 0.0, 0.0, 0.0); }

  let n = textureLoad(normalTex, p, 0).xyz;
  let rd = camRay(v.uv, size.x / size.y);
  let pos = P.camPos.xyz + rd * t + n * 2e-3;
  let rdir = reflect(rd, n);
  let kpx = 2.0 * P.frame.x / size.y;

  let hit = traceScene(pos, rdir, kpx, T_MISS);
  var col = vec3f(0.0);
  var mask = 0.0;
  if (hit.t < T_MISS) {
    // попадание вторичного луча: простое освещение той же формулой, что у света
    let sun = P.frame2.yzw;
    let ndl = max(dot(hit.normal, P.sunDir.xyz), 0.0);
    col = hit.albedo * (P.skyAmbient.rgb * 0.7 + sun * ndl * 0.6);
    mask = strength;
  } else {
    col = skyCol * 0.85;
    mask = strength * 0.6;
  }
  return vec4f(col * mask, mask);
}
