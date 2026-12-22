// v2_geom.wgsl — ГЕОМЕТРИЯ v2: г-буфер с ДВУМЯ КАРТАМИ ID.
//
// Пишет пять целей:
//   location 0 — albedo (rgb цвет поверхности, a — маска неба, 1 — небо);
//   location 1 — нормаль поверхности (rgba16float);
//   location 2 — расстояние вдоль луча (r32float, −1 — небо);
//   location 3 — objId (r32uint): номер объекта (примитива), 0xFFFFFFFF — нет;
//   location 4 — matId (r32uint): номер материала (байт из prim.m.w), 0 — цвет объекта.
//
// Дальше материалы применяются ОТДЕЛЬНЫМ проходом (v2_mat.wgsl) по этим картам:
// geom не знает ни шейдинга, ни таблицы материалов — только геометрию и id.
// Формат дерева прежний (js/scene/tree.js), но само дерево теперь однородное
// L-ичное: L ветвей на L уровнях (см. js/gfx/v2/scale.js).
//
//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include primitives.wgsl

// карты растеризатора моделей (как у gbuf.wgsl) — только в старом пути
//#if !VIS_DEPTH
@group(0) @binding(7) var rastAlbedoTex : texture_2d<f32>;
@group(0) @binding(8) var rastNormalTex : texture_2d<f32>;
@group(0) @binding(9) var rastZTex : texture_2d<f32>;
@group(0) @binding(10) var rastObjIdTex : texture_2d<u32>;
@group(0) @binding(11) var rastMatIdTex : texture_2d<u32>;
//#endif

const NO_ID : u32 = 0xFFFFFFFFu;
const NODE_ID : u32 = 0xFFFFFFFEu;
// та же перспектива, что у растеризатора (raster_common.wgsl → project)
const Z_NEAR_V : f32 = 0.05;
const Z_FAR_V : f32 = 1000.0;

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

struct GeomOut {
  @location(0) albedo : vec4f,   // rgb — цвет, a — маска неба (1 — небо)
  @location(1) normal : vec4f,   // xyz — нормаль в системе сцены
  @location(2) dist : f32,       // расстояние вдоль луча (−1 — небо)
  @location(3) objId : u32,      // номер объекта (примитива)
  @location(4) matId : u32,      // номер материала
//#if VIS_DEPTH
  @builtin(frag_depth) depth : f32, // нелинейная z-глубина, как у растеризатора
//#endif
}

@fragment
fn fs_main(v : VSOut) -> GeomOut {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let aspect = size.x / size.y;
  let p = vec2i(v.clip.xy);
  let ro = P.camPos.xyz;
  let rd = camRay(v.uv, aspect);
  let kpx = 2.0 * P.frame.x / size.y;

//#if VIS_DEPTH
  // НОВАЯ ВИДИМОСТЬ: растр уже лежит в общих картах и в аппаратном depth-буфере,
  // шейдер добивает только аналитику/CSG. Сравнение с растром делает depth-тест
  // (less-equal): ближе — перекрыли, дальше — фрагмент отбрасывается.
  let hit = traceScene(ro, rd, kpx, T_MISS);
  if (hit.t < T_MISS) {
    var mid : u32 = 0u;
    if (hit.id < NO_ID) { mid = primMat(prims[hit.id]); }
    let pos = ro + rd * hit.t;
    let zv = dot(pos - P.camPos.xyz, P.camForward.xyz);
    let zc = zv * (Z_FAR_V / (Z_FAR_V - Z_NEAR_V)) -
      (Z_FAR_V * Z_NEAR_V / (Z_FAR_V - Z_NEAR_V));
    let depth = select(1.0, clamp(zc / zv, 0.0, 1.0), zv > Z_NEAR_V);
    return GeomOut(vec4f(hit.albedo, 0.0), vec4f(hit.normal, 0.0), hit.t, hit.id, mid, depth);
  }
  // небо: глубина 1.0 проходит «меньше-или-равно» по чистой глубине,
  // но не перекрывает растр (у растра глубина < 1)
  return GeomOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 0.0), -1.0, NO_ID, 0u, 1.0);
//#else
  // СТАРЫЙ ПУТЬ: растеризованная модель (как в gbuf): её расстояние — предел
  // поиска; читаем также её id и материал, чтобы материалы работали и у моделей.
  let rasterOn = (P.counts.w & 1024u) != 0u;
  var rz = -1.0;
  var limit = T_MISS;
  if (rasterOn) {
    rz = textureLoad(rastZTex, p, 0).x;
    if (rz >= 0.0) { limit = rz; }
  }

  let hit = traceScene(ro, rd, kpx, limit);

  if (hit.t < T_MISS) {
    var mid : u32 = 0u;
    if (hit.id < NO_ID) { mid = primMat(prims[hit.id]); }
    return GeomOut(vec4f(hit.albedo, 0.0), vec4f(hit.normal, 0.0), hit.t, hit.id, mid);
  }
  if (rz >= 0.0) {
    let ra = textureLoad(rastAlbedoTex, p, 0).rgb;
    let rn = textureLoad(rastNormalTex, p, 0).xyz;
    let rid = textureLoad(rastObjIdTex, p, 0).x;
    let rmid = textureLoad(rastMatIdTex, p, 0).x;
    return GeomOut(vec4f(ra, 0.0), vec4f(rn, 0.0), rz, rid, rmid);
  }
  return GeomOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 0.0), -1.0, NO_ID, 0u);
//#endif
}
