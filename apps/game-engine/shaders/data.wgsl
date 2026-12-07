// data.wgsl — то, что лежит на GPU от сцены: примитивы, сетки, дерево коробок.
//
// Вынесено из primitives.wgsl, потому что читать это стали ДВА прохода:
//   shaders/scene.wgsl — грани: цвет, маска неба, расстояние попадания (t);
//   shaders/wire.wgsl  — рёбра: линии поверх готового кадра, с отсечением по t.
// Раскладка буферов и проверка коробки объявлены здесь один раз, чтобы проходы
// не разъехались в понимании одного и того же дерева.
//
// Подключается ПОСЛЕ params.wgsl: тип Params объявляет сам проход (в каждом свой
// @group(0) @binding(0)), а здесь от него ничего не зависит — P не объявляется.
//
// Раскладка буфера примитивов (заполняет js/scene/pack.js → GE.packScene):
// один примитив = 8 vec4 = 32 float = 128 Б.
//   m : vec4f   x = вид (1 сфера, 2 куб, 3 конус, 4 цилиндр, 5 плоскость, 6 прямоугольник, 7 сетка),
//               y = вывернуть (0/1), z = двусторонний (0/1), w = matId
//   a..f : vec4f — геометрия вида (см. шапку primitives.wgsl)
//   g : vec4f   rgb = цвет, a = зарезервировано

@group(0) @binding(1) var<storage, read> prims : array<Prim>;
@group(0) @binding(2) var<storage, read> csg : array<u32>;
// треугольные сетки: узлы BVH и треугольники подряд (js/scene/mesh.js)
@group(0) @binding(3) var<storage, read> meshBuf : array<vec4f>;
// отладочные каркасы: по 6 vec4 на тело — вид и толщина в пикселях, центр и радиус,
// три оси с полуразмерами, цвет и верхний радиус (см. js/gfx/renderer.js → addWire)
@group(0) @binding(4) var<storage, read> wires : array<vec4f>;
// дерево коробок: узел = 4 vec4, два массива по 2 vec4 на узел (см. js/scene/tree.js):
//   nodes     : [(начало.xyz относительно начала сцены), глубина], [(размер.xyz), вид узла]
//   nodeAux   : [детейBase, детей, программаBase, программа],
//               [объектовBase, объектов, цвет u32, 0]
//   nodeObjs  : (примитив, узел BVH, узел-начало координат модели, 0) — прямые сетки
// У каждого узла СВОЁ начало координат: min коробки локально всегда 0, а в буфер
// кладётся начало и размер. Поэтому геометрия внутри узла лежит маленькими числами
// (js/scene/pack.js вычитает начало при упаковке), и точность не зависит от того,
// насколько далеко сцена от нуля мира.
@group(0) @binding(5) var<storage, read> nodes : array<vec4f>;
@group(0) @binding(6) var<storage, read> nodeAux : array<vec4u>;
@group(0) @binding(7) var<storage, read> nodeObjs : array<vec4u>;

struct Prim {
  m : vec4f,
  a : vec4f,
  b : vec4f,
  c : vec4f,
  d : vec4f,
  e : vec4f,
  f : vec4f,
  g : vec4f,
};

// промах: расстояние-заглушка, заведомо больше любой сцены
const T_MISS : f32 = 1e9;
const T_EPS : f32 = 1e-3;
const PI : f32 = 3.141592653589793;

// виды примитивов (в m.x)
const K_SPHERE : f32 = 1.0;
const K_BOX    : f32 = 2.0;
const K_CONE   : f32 = 3.0;
const K_CYL    : f32 = 4.0;
const K_PLANE  : f32 = 5.0;
const K_RECT   : f32 = 6.0;
const K_MESH   : f32 = 7.0;

// пересечение луча с коробкой: x — вход, y — выход; y < x — промах
fn boxEnter(ro : vec3f, rd : vec3f, bmin : vec3f, bmax : vec3f) -> vec2f {
  let safe = select(vec3f(1e-8), rd, abs(rd) > vec3f(1e-8));
  let ta = (bmin - ro) / safe;
  let tb = (bmax - ro) / safe;
  let lo = min(ta, tb);
  let hi = max(ta, tb);
  return vec2f(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}

// ------------------------------------------------------------
// ДЕРЕВО КОРОБОК (AABB)
// Дерево строит процессор (js/scene/tree.js): корень — вся сцена, ниже октанты,
// объекты лежат в узлах. Шейдер только ходит по нему: луч проверяет коробку узла
// и идёт в детей только если попал. Коробки раздуты на процессоре (там же BOX_PAD):
// отсев может ошибиться только в сторону лишней работы, но не в сторону дырки в тени.
// ------------------------------------------------------------

// начало координат узла: всё внутри него считается от этого места
fn nodeOrigin(i : u32) -> vec3f { return nodes[i * 2u].xyz; }
// размер коробки: min локально всегда 0, поэтому размер — это и есть вторая граница
fn nodeSize(i : u32) -> vec3f { return nodes[i * 2u + 1u].xyz; }
fn nodeMin(i : u32) -> vec3f { return vec3f(0.0, 0.0, 0.0); }
fn nodeMax(i : u32) -> vec3f { return nodeSize(i); }
fn nodeType(i : u32) -> u32 { return u32(nodes[i * 2u + 1u].w); }
fn nodeDepth(i : u32) -> f32 { return nodes[i * 2u].w; }

// цвет узла — средний цвет его объектов: им рисуется коробка, когда она мелка
fn nodeColor(i : u32) -> vec3f {
  let c = nodeAux[i * 2u + 1u].z;
  return vec3f(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u)) * (1.0 / 255.0);
}

fn nodeRange(i : u32, ro : vec3f, rd : vec3f) -> vec2f {
  // луч переводится в систему координат узла — и только потом проверяется коробка
  return boxEnter(ro - nodeOrigin(i), rd, vec3f(0.0, 0.0, 0.0), nodeSize(i));
}

// прошёл ли луч мимо коробки. Зазор 1e-3 — под касание (луч глазом по краю
// коробки) и под сдвиг теневого луча на 1e-3 от своей же поверхности.
fn boxPass(bb : vec2f) -> bool {
  return bb.y >= max(bb.x, 0.0) - 1e-3;
}

// сколько пикселей занимает коробка на расстоянии t (k — мир на пиксель при t = 1).
// По этому числу работает упрощение: мельче регулятора — содержимое не ищем.
fn nodePixels(i : u32, t : f32, k : f32) -> f32 {
  let d = length(nodeSize(i));
  return d / (k * max(t, 1e-4));
}

// нормаль ближайшей грани коробки — для коробки-заместителя на расстоянии
fn boxFaceNormal(p : vec3f, mn : vec3f, mx : vec3f) -> vec3f {
  let d0 = p - mn;
  let d1 = mx - p;
  var best = d0.x;
  var n = vec3f(-1.0, 0.0, 0.0);
  if (d1.x < best) { best = d1.x; n = vec3f(1.0, 0.0, 0.0); }
  if (d0.y < best) { best = d0.y; n = vec3f(0.0, -1.0, 0.0); }
  if (d1.y < best) { best = d1.y; n = vec3f(0.0, 1.0, 0.0); }
  if (d0.z < best) { best = d0.z; n = vec3f(0.0, 0.0, -1.0); }
  if (d1.z < best) { n = vec3f(0.0, 0.0, 1.0); }
  return n;
}
