// v2_light.wgsl — СВЕТ v2: поверхность + маска теней + отражения + небо → кадр тел.
//
// Тот же шейдинг, что у light.wgsl (скайбокс-свет, солнце, блик, ободок, дымка),
// плюс слагаемое отражений из v2_refl.wgsl (binding 7, rgba16float: rgb уже
// умножен на маску, a — маска). Пишет ту же текстуру faces (rgb + маска неба),
// что читает blit.wgsl → сборка кадра не меняется.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl

@group(0) @binding(1) var surfaceTex : texture_2d<f32>;
@group(0) @binding(2) var normalTex : texture_2d<f32>;
@group(0) @binding(3) var distTex : texture_2d<f32>;
@group(0) @binding(4) var shadowTex : texture_2d<f32>;
@group(0) @binding(5) var skyTex : texture_2d<f32>;
@group(0) @binding(6) var skySamp : sampler;
@group(0) @binding(7) var reflTex : texture_2d<f32>;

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

fn shadeSurface(n : vec3f, albedo : vec3f, rd : vec3f, sun : vec3f,
                ndl0 : f32, spec0 : f32, shadow : f32) -> vec3f {
  let ambK = max(0.5 + 0.5 * n.y, 0.30 * (0.5 - 0.5 * n.y));
  let ambient = P.skyAmbient.rgb * ambK;
  let lit = shadow * P.frame2.x;

  var col = albedo * (ambient + sun * saturate(ndl0) * lit);
  if (lit > 0.0) {
    col = col + sun * (pow40(saturate(spec0)) * lit) * 0.35;
  }
  let rim = 1.0 - saturate(dot(n, -rd));
  col = col + P.skyAmbient.rgb * pow4(rim) * 0.18;
  return col;
}

@fragment
fn fs_main(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let p = vec2i(v.clip.xy);
  let skyCol = textureSample(skyTex, skySamp, v.uv).rgb;

  let t = textureLoad(distTex, p, 0).x;
  if (t < 0.0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let surf = textureLoad(surfaceTex, p, 0);
  let albedo = surf.rgb;
  let n = textureLoad(normalTex, p, 0).xyz;
  let rd = camRay(v.uv, size.x / size.y);
  let sunDir = P.sunDir.xyz;
  let sun = P.frame2.yzw;

  let ndl0 = dot(n, sunDir);
  let halfV = normalize(sunDir - rd);
  let spec0 = dot(n, halfV);

  var shadow = 1.0;
  if (P.extra.y > 0.5 && P.frame2.x > 0.0) {
    shadow = textureLoad(shadowTex, p, 0).x;
  }

  var col = shadeSurface(n, albedo, rd, sun, ndl0, spec0, shadow);

  // отражения: rgb уже умножен на маску, добавляем поверх освещённой поверхности
  let refl = textureLoad(reflTex, p, 0);
  col = col + refl.rgb;

  let fog = clamp(1.0 - exp(-t * 0.011), 0.0, 0.94);
  col = mix(col, skyCol, fog);
  return vec4f(col, 0.0);
}
