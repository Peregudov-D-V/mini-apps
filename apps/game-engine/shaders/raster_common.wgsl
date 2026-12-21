// raster_common.wgsl — ОБЩЕЕ ДЛЯ ПРОХОДОВ РАСТЕРИЗАТОРА.
//
// Два прохода рисуют модели треугольной геометрией (классический растеризатор
// вместо трассировки лучей):
//   shaders/raster.wgsl      — треугольники в геометрический буфер (albedo, нормаль, глубина);
//   shaders/wire_raster.wgsl — рёбра моделей линиями в свой слой рёбер.
//
// Вершинных буферов нет: вся геометрия уже лежит в storage-буферах сцены, поэтому
// вершины «вытягиваются» в шейдере по индексам (vertex pulling):
//   rasterList[instance] — номер записи каркаса (wires) этого экземпляра модели;
//   wires[rec]           — вид (5 — модель), номер примитива и начало узла в мире;
//   prims[pid]           — смещение экземпляра, масштаб, оси поворота, цвет;
//   models[mid]          — вершины, треугольники, уникальные рёбра модели.
//
// Координаты — МИРОВЫЕ (как у каркасов рёбер): начало узла в мире + смещение
// экземпляра + оси × локальная вершина × масштаб. Камера в мире — P.camPos + P.origin.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include data.wgsl

// список экземпляров моделей для вызовов draw (groups строит процессор,
// js/gfx/renderer.js → buildRasterList): одна модель — один вызов draw,
// её экземпляры идут подряд
@group(0) @binding(7) var<storage, read> rasterList : array<u32>;

const Z_NEAR : f32 = 0.05;
const Z_FAR  : f32 = 1000.0;

// камера в мире (P.camPos — в системе сцены)
fn camWorld() -> vec3f { return P.camPos.xyz + P.origin.xyz; }

// вершина модели → мир: смещение экземпляра, оси поворота, масштаб
fn instPos(w1 : vec4f, p : Prim, vl : vec3f) -> vec3f {
  let scl = max(p.a.w, 1e-6);
  let base = vec3f(w1.y, w1.z, w1.w) + p.a.xyz;
  return base + (p.b.xyz * vl.x + p.c.xyz * vl.y + p.d.xyz * vl.z) * scl;
}

// вектор модели (нормаль) → мир
fn instDir(p : Prim, nl : vec3f) -> vec3f {
  return normalize(p.b.xyz * nl.x + p.c.xyz * nl.y + p.d.xyz * nl.z);
}

// мировая точка → clip-координаты камеры кадра (та же камера, что у camRay).
// Проекция перспективная (z_ndc = f/(f−n) − f·n/((f−n)·z)), поэтому глубина
// ложится в аппаратный depth-буфер как у обычного растеризатора.
fn project(pt : vec3f) -> vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let aspect = size.x / size.y;
  let tanHalf = P.frame.x;
  let d = pt - camWorld();
  let xv = dot(d, P.camRight.xyz);
  let yv = dot(d, P.camUp.xyz);
  let zv = dot(d, P.camForward.xyz);
  let zc = zv * (Z_FAR / (Z_FAR - Z_NEAR)) - (Z_FAR * Z_NEAR / (Z_FAR - Z_NEAR));
  return vec4f(xv / (tanHalf * aspect), yv / tanHalf, zc, zv);
}

// сколько пикселей кадра в пикселе экрана (толщина линий задана в экранных)
fn pxScale() -> f32 { return P.mask.w; }
