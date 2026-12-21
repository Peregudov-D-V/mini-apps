// gbuf.wgsl — ГЕОМЕТРИЧЕСКИЙ БУФЕР ГРАНЕЙ (G-буфер): рейкаст сцены БЕЗ СВЕТА,
// со сравнением с растеризатором моделей.
//
// Первый из трёх проходов граней (шаг 1 разделения):
//   gbuf.wgsl   — геометрия: находит ближайшую поверхность луча и пишет albedo,
//                 нормаль и расстояние (этот файл);
//   shadow.wgsl — тени: читает нормаль и расстояние, кидает луч к солнцу → маска;
//   light.wgsl  — свет и дымка: нормаль + albedo + расстояние + тень + небо →
//                 цвет поверхности с маской неба (та же текстура faces, что читает blit).
//
// В шаге 2 часть граней рисует растеризатор (shaders/raster.wgsl): модели
// треугольниками в СВОИ карты — albedo, нормаль, расстояние (в аппаратном
// depth-буфере — своя глубина). Их читает этот проход (binding 7, 8, 9):
//   • луч камеры ищет только аналитические тела (модели пропускает флаг bit 10:
//     в primitives.wgsl → modelLeaf) и только до растровой поверхности: её
//     расстояние — предел поиска tMax для дерева коробок и BVH (всё, что дальше,
//     закрыто моделью и не проверяется);
//   • если луч нашёл тело ближе растровой поверхности — в кадре тело, иначе —
//     растеризованная модель.
// Флаг bit 10 снят (грани рисует рейкаст) — растровые карты не читаются вовсе,
// модели ищет луч, как в 1.50.0.
//
// Проход пишет ТРИ цели:
//   location 0 — rgb цвет поверхности (albedo) + маска неба в альфе (1 — небо, 0 — тело);
//   location 1 — xyz нормаль поверхности в системе сцены (rgba16float);
//   location 2 — расстояние до найденной поверхности (r32float, −1 — промах).
//                Его читают проход теней (восстановление точки) и проход линий
//                (рёбра за первой поверхностью не считаются).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

// карты растеризатора моделей (shaders/raster.wgsl): цвет, нормаль и расстояние
@group(0) @binding(7) var rastAlbedoTex : texture_2d<f32>;
@group(0) @binding(8) var rastNormalTex : texture_2d<f32>;
@group(0) @binding(9) var rastZTex : texture_2d<f32>;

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
  let p = vec2i(v.clip.xy);

  // пиксель → луч (тот же camRay, что у неба и остальных проходов)
  let ro = P.camPos.xyz;
  let rd = camRay(v.uv, aspect);

  // мир на пиксель кадра при t = 1: нужен дереву коробок (упрощение на расстоянии)
  let kpx = 2.0 * P.frame.x / size.y;

  // растеризованная модель в этом пикселе (bit 10 counts.w): её расстояние —
  // предел поиска для луча и ответ, если луч не нашёл тело ближе
  let rasterOn = (P.counts.w & 1024u) != 0u;
  var rz = -1.0;
  var limit = T_MISS;
  if (rasterOn) {
    rz = textureLoad(rastZTex, p, 0).x;
    if (rz >= 0.0) { limit = rz; }
  }

  // ближайшая поверхность: дерево коробок (примитивы, сетки) в пределах limit
  let hit = traceScene(ro, rd, kpx, limit);

  if (hit.t < T_MISS) {
    return GbufOut(vec4f(hit.albedo, 0.0), vec4f(hit.normal, 0.0), hit.t);
  }
  if (rz >= 0.0) {
    let ra = textureLoad(rastAlbedoTex, p, 0).rgb;
    let rn = textureLoad(rastNormalTex, p, 0).xyz;
    return GbufOut(vec4f(ra, 0.0), vec4f(rn, 0.0), rz);
  }
  // промах: маска неба 1, расстояния нет (−1)
  return GbufOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
}
