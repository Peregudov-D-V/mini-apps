// gbuf.wgsl — ГЕОМЕТРИЧЕСКИЙ БУФЕР ГРАНЕЙ (G-буфер): рейкаст сцены БЕЗ СВЕТА.
//
// Первый из трёх проходов граней (шаг 1 разделения):
//   gbuf.wgsl   — геометрия: находит ближайшую поверхность луча и пишет albedo,
//                 нормаль и расстояние (этот файл);
//   shadow.wgsl — тени: читает нормаль и расстояние, кидает луч к солнцу → маска;
//   light.wgsl  — свет и дымка: нормаль + albedo + расстояние + тень + небо →
//                 цвет поверхности с маской неба (та же текстура faces, что читает blit).
//
// Проход пишет ТРИ цели:
//   location 0 — rg8 цвет поверхности (albedo) + маска неба в альфе (1 — небо, 0 — тело);
//   location 1 — xyz нормаль поверхности в системе сцены (rgba16float);
//   location 2 — расстояние до найденной поверхности (r32float, −1 — промах).
//                Его читают проход теней (восстановление точки) и проход линий
//                (рёбра за первой поверхностью не считаются).
//
// Здесь только пересечения: ни света, ни тени, ни дымки — их считают следующие
// проходы, поэтому этот шейдер остаётся чистым «поиском граней» (он же основа
// для растеризатора: в шаге 2 та же цель заполняется треугольниками моделей).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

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

struct GbufOut {
  @location(0) albedo : vec4f,   // rgb — цвет поверхности, a — маска неба (1 — небо)
  @location(1) normal : vec4f,   // xyz — нормаль поверхности в системе сцены
  @location(2) dist : f32,       // расстояние вдоль луча (T_MISS → −1)
}

@fragment
fn fs_main(v : VSOut) -> GbufOut {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let aspect = size.x / size.y;

  // пиксель → луч (тот же camRay, что у неба и остальных проходов)
  let ro = P.camPos.xyz;
  let rd = camRay(v.uv, aspect);

  // мир на пиксель кадра при t = 1: нужен дереву коробок (упрощение на расстоянии)
  let kpx = 2.0 * P.frame.x / size.y;

  // ближайшая поверхность: дерево коробок (примитивы, сетки)
  let hit = traceScene(ro, rd, kpx);

  if (hit.t < T_MISS) {
    return GbufOut(vec4f(hit.albedo, 0.0), vec4f(hit.normal, 0.0), hit.t);
  }
  // промах: маска неба 1, расстояния нет (−1)
  return GbufOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
}
