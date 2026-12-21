// shadow.wgsl — МАСКА ТЕНЕЙ ВТОРЫМ ПРОХОДОМ.
//
// Читает геометрический буфер (shaders/gbuf.wgsl): нормаль и расстояние до
// поверхности. Для каждой точки с поверхностью, которую солнце реально освещает
// (поверхность не отвернута от солнца), пускает луч к солнцу по той же сцене —
// деревом коробок и BVH моделей (primitives.wgsl → shadowScene), — и пишет маску:
//   1 — свет проходит (или тени выключены, или здесь небо);
//   0 — между точкой и солнцем есть тело.
//
// Отдельный проход, а не часть поиска граней: тени всегда считаются рейкастом —
// и когда грани находит рейкаст (шаг 1), и когда их рисует растеризатор (шаг 2).
// Маску читает проход света (shaders/light.wgsl).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

// геометрический буфер граней: нормаль (rgba16float) и расстояние (r32float)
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
  // тени выключены или солнце под горизонтом — всё освещено
  if (P.extra.y <= 0.5 || P.frame2.x <= 0.0) { return 1.0; }

  let p = vec2i(v.clip.xy);
  let t = textureLoad(distTex, p, 0).x;
  if (t < 0.0) { return 1.0; }                   // небо — тени нет

  let n = textureLoad(normalTex, p, 0).xyz;
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let rd = camRay(v.uv, size.x / size.y);
  let sunDir = P.sunDir.xyz;

  // тот же порог, что был в проходе граней: луч к солнцу нужен, только если
  // от солнца на точку хоть что-то попадает (диффуз или блик)
  let ndl0 = dot(n, sunDir);
  let halfV = normalize(sunDir - rd);
  let spec0 = dot(n, halfV);
  if (!(ndl0 > 0.0 || spec0 > 0.0)) { return 1.0; }

  let pos = P.camPos.xyz + rd * t;
  let kpx = 2.0 * P.frame.x / size.y;
  return shadowScene(pos, sunDir, kpx);
}
