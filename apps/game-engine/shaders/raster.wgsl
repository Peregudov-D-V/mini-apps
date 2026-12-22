// raster.wgsl — РАСТЕРИЗАТОР МОДЕЛЕЙ: ТРЕУГОЛЬНИКИ В ГЕОМЕТРИЧЕСКИЙ БУФЕР.
//
// Классический растеризатор вместо трассировки лучей по полигонам:
//   • вершины вытягиваются из буфера моделей по индексу экземпляра (vertex pulling,
//     см. shaders/raster_common.wgsl); вызовов draw столько, сколько моделей на сцене;
//   • грани плоские (чёткие рёбра): нормаль — векторное произведение рёбер треугольника,
//     она же интерполируется как flat;
//   • задние грани отсекаются: если нормаль смотрит от глаза, весь треугольник
//     уводится за пределы отсечения;
//   • глубина — аппаратный depth-буфер (depth32float, пишет этот проход), в цели
//     расстояний идёт то же расстояние вдоль луча t, что у рейкаста (|P − глаз|).
//
// Цели — СВОИ карты растеризатора (не G-буфер лучей): albedo, нормаль, расстояние.
// Полноэкранный проход граней (shaders/gbuf.wgsl) сравнивает их со своими лучами
// и пишет итоговый G-буфер: растр ближе — в кадре модель, луч ближе (тело
// впереди модели) — тело.

//#include raster_common.wgsl

struct TriOut {
  @builtin(position) clip : vec4f,
  @location(0) world : vec3f,                        // мир (интерполяция перспективная)
  @location(1) @interpolate(flat) normal : vec3f,    // нормаль грани в мире
  @location(2) albedo : vec3f,                       // цвет примитива
  @location(3) @interpolate(flat) pid : u32,         // номер примитива (объект)
};

fn deadTri() -> TriOut {
  var o : TriOut;
  o.clip = vec4f(2.0, 2.0, 2.0, 1.0);               // за пределами клипа: грани нет
  o.world = vec3f(0.0);
  o.normal = vec3f(0.0, 1.0, 0.0);
  o.albedo = vec3f(0.0);
  o.pid = 0u;
  return o;
}

@vertex
fn vs_tri(@builtin(vertex_index) vi : u32, @builtin(instance_index) ii : u32) -> TriOut {
  let rec = rasterList[ii];                        // запись каркаса этого экземпляра
  let w1 = wires[rec * 6u + 1u];
  let pid = u32(w1.x);
  let p = prims[pid];
  let mid = primModel(p);
  if (mid == NO_MODEL) { return deadTri(); }

  let ti = vi / 3u;
  if (ti >= modelTris(mid)) { return deadTri(); }
  let vBase = modelVBase(mid);
  let tri = modelTri(modelTriBase(mid), ti);
  let a = modelVertPos(vBase, tri.x);
  let b = modelVertPos(vBase, tri.y);
  let c = modelVertPos(vBase, tri.z);

  // плоская нормаль грани в системе модели
  var nl = cross(b - a, c - a);
  let ll = length(nl);
  if (ll < 1e-12) { return deadTri(); }
  nl = nl / ll;

  let A = instPos(w1, p, a);
  let B = instPos(w1, p, b);
  let C = instPos(w1, p, c);
  var n = instDir(p, nl);
  if (p.m.y > 0.5) { n = -n; }                     // «вывернуть» — как у рейкаста

  // задние грани: нормаль смотрит от глаза (центр треугольника)
  let center = (A + B + C) * (1.0 / 3.0);
  if (dot(n, camWorld() - center) <= 0.0) { return deadTri(); }

  let corner = vi - ti * 3u;
  var pw = A;
  if (corner == 1u) { pw = B; } else if (corner == 2u) { pw = C; }
  let clip = project(pw);
  if (clip.w <= 1e-4) { return deadTri(); }

  var o : TriOut;
  o.clip = clip;
  o.world = pw;
  o.normal = n;
  o.albedo = p.g.rgb;                              // цвет примитива (материал 0)
  o.pid = pid;                                     // id объекта для карт id
  return o;
}

struct TriBufOut {
  @location(0) albedo : vec4f,   // rgb — цвет поверхности (маски неба нет: пиксель либо занят, либо нет)
  @location(1) normal : vec4f,   // xyz — нормаль грани в мире
  @location(2) dist : f32,       // расстояние вдоль луча (|точка − глаз|)
  @location(3) objId : u32,      // номер примитива (объект)
  @location(4) matId : u32,      // номер материала
};

@fragment
fn fs_tri(v : TriOut) -> TriBufOut {
  let t = length(v.world - camWorld());
  let p = prims[v.pid];
  return TriBufOut(vec4f(v.albedo, 0.0), vec4f(normalize(v.normal), 0.0), t,
    v.pid, primMat(p));
}
