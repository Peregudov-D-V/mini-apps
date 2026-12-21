// light.wgsl — СВЕТ И ДЫМКА: собирает слой граней из геометрического буфера и маски теней.
//
// Читает:
//   albedo — цвет поверхности (rgba8unorm, rgb), из shaders/gbuf.wgsl;
//   normal — нормаль поверхности (rgba16float, xyz), оттуда же;
//   dist   — расстояние вдоль луча (r32float, −1 — небо), оттуда же;
//   shadow — маска теней (r8unorm, 1 — свет проходит), из shaders/shadow.wgsl;
//   sky    — готовая картинка неба: по ней считается дымка далёкого тела.
// Пишет ту же текстуру faces, что читала сборка кадра (shaders/blit.wgsl):
//   rgb — освещённый цвет поверхности (уже с дымкой), a — маска неба (1 — небо, 0 — тело).
//
// Свет, блик, ободковый свет (rim) и дымка — все эффекты поверхности здесь;
// сборщик кадра (blit.wgsl) только складывает готовые слои.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl

@group(0) @binding(1) var albedoTex : texture_2d<f32>;
@group(0) @binding(2) var normalTex : texture_2d<f32>;
@group(0) @binding(3) var distTex : texture_2d<f32>;
@group(0) @binding(4) var shadowTex : texture_2d<f32>;
@group(0) @binding(5) var skyTex : texture_2d<f32>;
@group(0) @binding(6) var skySamp : sampler;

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

// 2. ОСВЕЩЕНИЕ ПОВЕРХНОСТИ
//    скайбокс-свет всегда + прямое солнце с жёсткой тенью + слабый блик.
fn shadeSurface(n : vec3f, albedo : vec3f, rd : vec3f, sun : vec3f,
                ndl0 : f32, spec0 : f32, shadow : f32) -> vec3f {
  // скайбокс-свет: сверху — небо, снизу — его отскок от земли.
  // Без нижнего света поверхность с нормалью вниз (потолок, низ куба) получала
  // ровно ноль и выглядела чёрной, будто провал в небе.
  let ambK = max(0.5 + 0.5 * n.y, 0.30 * (0.5 - 0.5 * n.y));
  let ambient = P.skyAmbient.rgb * ambK;
  let lit = shadow * P.frame2.x;                // «день для поверхности» с процессора

  var col = albedo * (ambient + sun * saturate(ndl0) * lit);

  // блик уже умножен на lit: в тени и ночью его нет — не считаем степень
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

  // небо этого пикселя — из готовой картинки неба (выборка обязана быть
  // в едином потоке управления, поэтому берём её здесь, до всех ветвлений)
  let skyCol = textureSample(skyTex, skySamp, v.uv).rgb;

  let t = textureLoad(distTex, p, 0).x;
  if (t < 0.0) {
    // небо: цвета нет, маска неба 1 — сборка положит сюда картинку неба
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }

  let albedo = textureLoad(albedoTex, p, 0).rgb;
  let n = textureLoad(normalTex, p, 0).xyz;
  let rd = camRay(v.uv, size.x / size.y);
  let sunDir = P.sunDir.xyz;
  let sun = P.frame2.yzw;                       // цвет солнца, уже умноженный на силу

  let ndl0 = dot(n, sunDir);
  let halfV = normalize(sunDir - rd);
  let spec0 = dot(n, halfV);

  // тень: 1 — свет проходит; выключенные тени и ночь — тоже 1
  var shadow = 1.0;
  if (P.extra.y > 0.5 && P.frame2.x > 0.0) {
    shadow = textureLoad(shadowTex, p, 0).x;
  }

  var col = shadeSurface(n, albedo, rd, sun, ndl0, spec0, shadow);

  // дымка: далёкое уходит в небо того пикселя, что за ним (готовая картинка неба)
  let fog = clamp(1.0 - exp(-t * 0.011), 0.0, 0.94);
  col = mix(col, skyCol, fog);
  return vec4f(col, 0.0);
}
