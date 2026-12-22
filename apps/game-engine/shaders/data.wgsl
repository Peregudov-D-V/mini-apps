// data.wgsl — то, что лежит на GPU от сцены: примитивы, сетки, дерево коробок.
//
// Вынесено из primitives.wgsl, потому что читать это стали ДВА прохода:
//   shaders/scene.wgsl — грани: цвет, маска неба, расстояние попадания (t);
//   shaders/wire_*.wgsl — рёбра (компоненты round/poly/box): линии с отсечением по t.
// Раскладка буферов и проверка коробки объявлены здесь один раз, чтобы проходы
// не разъехались в понимании одного и того же дерева.
//
// Подключается ПОСЛЕ params.wgsl: тип Params объявляет сам проход (в каждом свой
// @group(0) @binding(0)), а здесь от него ничего не зависит — P не объявляется.
//
// Раскладка буфера примитивов (заполняет js/scene/pack.js → GE.packScene):
// один примитив = 8 vec4 = 32 float = 128 Б — структура ФИКСИРОВАННОГО размера.
//   m : vec4f   x = вид (1 сфера, 2 куб, 3 конус, 4 цилиндр, 5 плоскость, 6 прямоугольник;
//                       0 — у типа «с моделью» форма не нужна),
//               y = вывернуть (0/1), z = двусторонний (0/1),
//               w = упакованные байты (биты u32): matId | modelId << 8 | type << 16
//   a..f : vec4f — геометрия вида (см. шапку primitives.wgsl)
//   g : vec4f   rgb = цвет, a = флаг граней (у прямоугольника и модели)
//
// Типы объектов (байт, 0..254; 255 — нет/неизвестно):
//   0 — обычный примитив (цветное тело), 1 — невидимый (виден только в режиме рёбер,
//   проход граней его полностью игнорирует), 2 — объект с моделью внутри (куб + BVH),
//   3..254 — резерв под отдельные проходы своих шейдеров.
// Материалов и моделей тоже по 255 (id 0..254); материал 0 — просто цвет примитива.
// Модель с id N лежит в общем буфере models: заголовок по адресу N * 2 (vec4),
// данные (вершины, индексы, узлы BVH) — по смещениям из заголовка.

@group(0) @binding(1) var<storage, read> prims : array<Prim>;
@group(0) @binding(2) var<storage, read> csg : array<u32>;
// модели: заголовки 256 мест по 2 vec4, дальше блоки данных (js/scene/mesh.js)
@group(0) @binding(3) var<storage, read> models : array<vec4u>;
// отладочные каркасы: по 6 vec4 на тело — вид и толщина в пикселях, центр и радиус,
// три оси с полуразмерами, цвет и верхний радиус (см. js/gfx/renderer.js → addWire)
@group(0) @binding(4) var<storage, read> wires : array<vec4f>;
// дерево коробок: узел = 4 vec4, два массива по 2 vec4 на узел (см. js/scene/tree.js):
//   nodes     : [(начало.xyz относительно начала сцены), глубина], [(размер.xyz), вид узла]
//   nodeAux   : [детейBase, детей, программаBase, программа],
//               [объектовBase, объектов (0), цвет u32, 0]
// У каждого узла СВОЁ начало координат: min коробки локально всегда 0, а в буфер
// кладётся начало и размер. Поэтому геометрия внутри узла лежит маленькими числами
// (js/scene/pack.js вычитает начало при упаковке), и точность не зависит от того,
// насколько далеко сцена от нуля мира.
@group(0) @binding(5) var<storage, read> nodes : array<vec4f>;
@group(0) @binding(6) var<storage, read> nodeAux : array<vec4u>;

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

// виды примитивов (в m.x; только у типа 0 — обычного примитива)
const K_SPHERE : f32 = 1.0;
const K_BOX    : f32 = 2.0;
const K_CONE   : f32 = 3.0;
const K_CYL    : f32 = 4.0;
const K_PLANE  : f32 = 5.0;
const K_RECT   : f32 = 6.0;

// типы объектов (байт из m.w); 0 — обычный, 1 — невидимый, 2 — с моделью внутри
const TYPE_NORMAL    : u32 = 0u;
const TYPE_INVISIBLE : u32 = 1u;
const TYPE_MODEL     : u32 = 2u;
const NO_MODEL       : u32 = 255u;

// упакованные байты примитива (m.w): matId | modelId << 8 | type << 16 | мёртвый << 24
fn primMat(p : Prim) -> u32 { return bitcast<u32>(p.m.w) & 255u; }
fn primModel(p : Prim) -> u32 { return (bitcast<u32>(p.m.w) >> 8u) & 255u; }
fn primType(p : Prim) -> u32 { return (bitcast<u32>(p.m.w) >> 16u) & 255u; }
// мёртвый слот (объект удалён со сцены, js/gfx/renderer.js → killObject): лист пропускается
fn primDead(p : Prim) -> bool { return ((bitcast<u32>(p.m.w) >> 24u) & 1u) != 0u; }

// ---- общий буфер моделей (js/scene/mesh.js, js/gfx/renderer.js → modelSlot) ----
// Заголовок модели id (0..254) — три vec4 по адресу id * 3:
//   (vBase, vCount, triBase, triCount), (nodeBase, nodeCount, root, flags),
//   (edgeBase, edgeCount, 0, 0).
// Все смещения — в vec4 (4 слова u32) внутри этого же буфера.
// Вершина: 2 vec4 — (x, y, z, 0) и (nx, ny, nz, 0) биты float.
// Треугольник: 1 vec4 — (i0, i1, i2, 0), индексы вершин u32.
// Узел BVH: 2 vec4 — (bmin.xyz, left | лист), (bmax.xyz, right | число).
// У листа в первом .w старший бит 1 и номер первого треугольника (0x80000000 | start),
// во втором .w — число треугольников. У ветви в .w — номера левого и правого потомков.
// Ребро (уникальное): 1 vec4 — (i0, i1, 0, 0), индексы концов (рисует растеризатор).
fn modelVBase(mid : u32) -> u32 { return models[mid * 3u].x; }
fn modelTris(mid : u32) -> u32 { return models[mid * 3u].w; }
fn modelTriBase(mid : u32) -> u32 { return models[mid * 3u].z; }
fn modelNodeBase(mid : u32) -> u32 { return models[mid * 3u + 1u].x; }
fn modelNodes(mid : u32) -> u32 { return models[mid * 3u + 1u].y; }
fn modelEdgeBase(mid : u32) -> u32 { return models[mid * 3u + 2u].x; }
fn modelEdgeCount(mid : u32) -> u32 { return models[mid * 3u + 2u].y; }
fn modelNodeLo(nodeBase : u32, ni : u32) -> vec4u { return models[nodeBase + ni * 2u]; }
fn modelNodeHi(nodeBase : u32, ni : u32) -> vec4u { return models[nodeBase + ni * 2u + 1u]; }
fn modelVertPos(vBase : u32, v : u32) -> vec3f { return bitcast<vec3f>(models[vBase + v * 2u].xyz); }
fn modelVertNrm(vBase : u32, v : u32) -> vec3f { return bitcast<vec3f>(models[vBase + v * 2u + 1u].xyz); }
fn modelTri(triBase : u32, t : u32) -> vec3u { return models[triBase + t].xyz; }
fn modelLeafNode(lo : vec4u) -> bool { return (lo.w & 0x80000000u) != 0u; }
// мир -> модель: обратный поворот (столбцы X/Y/Z — оси экземпляра) и деление на масштаб
fn modelRay(p : Prim, roG : vec3f, rdG : vec3f) -> array<vec3f, 2> {
  let scl = max(p.a.w, 1e-6);
  let rel = roG - p.a.xyz;
  return array<vec3f, 2>(
    vec3f(dot(p.b.xyz, rel), dot(p.c.xyz, rel), dot(p.d.xyz, rel)) / scl,
    vec3f(dot(p.b.xyz, rdG), dot(p.c.xyz, rdG), dot(p.d.xyz, rdG)) / scl);
}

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
// флаги ветви (js/scene/tree.js → NF_ACTIVE/NF_FROZEN/NF_DEAD): dead = 1 бит,
// ветвь удалена целиком — обход пропускает узел со всем поддеревом
fn nodeDead(i : u32) -> bool { return (nodeAux[i * 2u + 1u].w & 4u) != 0u; }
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
