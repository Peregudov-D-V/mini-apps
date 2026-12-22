// v2_shadow.wgsl — МАСКА ТЕНЕЙ v2 с вариантами сборки.
//
// Варианты задаются до компиляции (рубильники //#if и числа {{...}}):
//   без V2_SOFT  — один жёсткий луч к солнцу (shadowScene);
//   с V2_SOFT    — четыре луча к диску солнца (мягкая полутень), усредняются.
// Третий вариант — «затенение по нормали» без луча — получается без этого
// прохода: тени выключены, маска очищается единицей (CPU).
//
// Читает нормаль и расстояние из v2_geom (location 1 и 2 г-буфера), пишет
// маску r8unorm: 1 — свет проходит, 0 — тень.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

@group(0) @binding(7) var normalTex : texture_2d<f32>;
@group(0) @binding(8) var distTex : texture_2d<f32>;

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var res : VSOut;
  res.clip = vec4f(xy, 0.0, 1.0);
  res.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return res;
}

@fragment
fn fs_main(v : VSOut) -> @location(0) f32 {
  if (P.extra.y <= 0.5 || P.frame2.x <= 0.0) { return 1.0; }

  let p = vec2i(v.clip.xy);
  let t = textureLoad(distTex, p, 0).x;
  if (t < 0.0) { return 1.0; }

  let n = textureLoad(normalTex, p, 0).xyz;
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let rd = camRay(v.uv, size.x / size.y);
  let sunDir = P.sunDir.xyz;

  let ndl0 = dot(n, sunDir);
  let halfV = normalize(sunDir - rd);
  let spec0 = dot(n, halfV);
  if (!(ndl0 > 0.0 || spec0 > 0.0)) { return 1.0; }

  let pos = P.camPos.xyz + rd * t;
  let kpx = 2.0 * P.frame.x / size.y;

//#if V2_SOFT
  // мягкая тень: четыре луча к диску солнца (радиус 0.035)
  var u = cross(sunDir, vec3f(0.0, 1.0, 0.0));
  if (dot(u, u) < 1e-6) { u = vec3f(1.0, 0.0, 0.0); }
  u = normalize(u);
  let w = cross(sunDir, u);
  let r = 0.035;
  var m = 0.0;
  m = m + shadowScene(pos, normalize(sunDir + u * r), kpx);
  m = m + shadowScene(pos, normalize(sunDir - u * r), kpx);
  m = m + shadowScene(pos, normalize(sunDir + w * r), kpx);
  m = m + shadowScene(pos, normalize(sunDir - w * r), kpx);
  return m * 0.25;
//#else
  return shadowScene(pos, sunDir, kpx);
//#endif
}
