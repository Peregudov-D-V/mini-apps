// primitives.wgsl — примитивы сцены: раскладка буфера, пересечения, нормали,
// булевы операции (CSG) над твёрдыми телами и поверхности (плоскость,
// прямоугольник) как отдельные листы.
//
// Раскладка буфера (заполняет js/scene/pack.js → GE.packScene): один примитив = 8 vec4 = 32 float = 128 Б.
//   m : vec4f   x = вид (1 сфера, 2 куб, 3 конус, 4 цилиндр, 5 плоскость, 6 прямоугольник, 7 сетка),
//               y = вывернуть (0/1), z = двусторонний (0/1), w = matId (задел под карту нормалей, 0 — нет)
//   a..f : vec4f — геометрия вида (см. ниже)
//   g : vec4f   rgb = цвет, a = зарезервировано
//
// Геометрия по видам:
//   сфера:    a = (центр.xyz, r)
//   куб:      a = (центр.xyz, 0), b = (полуразмеры.xyz, 0), c = базис X, d = базис Y (Z = X × Y)
//             e = (грани 0/1, рёбра 0/1, толщина линий в пикселях, 0), f = (цвет рёбер.rgb, 0)
//   конус:    a = (A.xyz, rA), b = (B.xyz, rB), c = (n1.xyz, d1), d = (n2.xyz, d2)  — две наклонные режущие плоскости
//   цилиндр:  то же, что конус (rA = rB = r)
//   плоскость:a = (точка.xyz, 0), b = (нормаль.xyz, 0), e.x = радиус (0 — бесконечная)
//   прямоуг.: a = (центр.xyz, 0), b = (базис U.xyz, 0), c = (базис V.xyz, 0), d = (полуW, полуH, 0, 0)
//   сетка:    a = (смещение треугольников, число, смещение узлов BVH, число узлов) — в float'ах буфера meshBuf
//             b = (bmin.xyz модели, масштаб), c = (bmax.xyz, 0),
//             d/e/f = (оси поворота X/Y/Z, сдвиг центра модели по этой оси в w); см. js/scene/mesh.js
//             Сдвиг в w — это проекция центра модели на свою же ось (dot(ось, центр − начало узла)),
//             поэтому при развороте луча он вычитается ПОСЛЕ проекции.
//             Поворот и сдвиг применяются к лучу, а не к вершинам: модель можно крутить
//             без пересылки буфера. Масштаб равномерный.
//             Сетка — тоже лист, как плоскость: булевы операции над её объёмом не считаются.
//
// Плоскости конуса/цилиндра заданы уравнением dot(n, x) + d <= 0 (внутри тела).
// Правило видимости: грань видна, только если нормаль смотрит на луч (dot(n, rd) < 0);
// глядя изнутри тело прозрачно. Флаг «вывернуть» разворачивает нормали (видим изнутри).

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

// коды операций CSG-программы (в буфере csg, два u32 на инструкцию: код, операнд)
const OP_LEAF : u32 = 0u;
const OP_UNION : u32 = 1u;
const OP_INTER : u32 = 2u;
const OP_SUB   : u32 = 3u;
const OP_ROOT  : u32 = 4u;

struct Hit {
  t      : f32,     // расстояние вдоль луча (T_MISS — промах)
  normal : vec3f,   // нормаль поверхности, наружу (с учётом «вывернуть»)
  albedo : vec3f,   // цвет поверхности
};

fn miss() -> Hit {
  return Hit(T_MISS, vec3f(0.0, 1.0, 0.0), vec3f(0.5, 0.5, 0.55));
}

// ------------------------------------------------------------
// ИНТЕРВАЛЫ: твёрдое тело вдоль луча — набор отрезков [t0, t1] (внутри тела).
// Для каждого отрезка храним нормали входа (t0) и выхода (t1) и цвет (albedo.w — двусторонность).
// Поверхности (плоскость, прямоугольник) — вырожденный отрезок [t, t].
// ------------------------------------------------------------

struct Interval {
  t0 : f32,
  t1 : f32,
  n0 : vec3f,   // внешняя нормаль в t0 (с учётом «вывернуть»)
  n1 : vec3f,   // внешняя нормаль в t1
  albedo : vec4f, // rgb — цвет, w — двусторонность (0/1)
};

const INT_MAX = 4;     // интервалов в одном списке (вычитание может удвоить)
const STACK_MAX = 4;   // глубина стека CSG
const CAP = 16;        // INT_MAX * STACK_MAX

var<private> s_t0 : array<f32, CAP>;
var<private> s_t1 : array<f32, CAP>;
var<private> s_n0 : array<vec3f, CAP>;
var<private> s_n1 : array<vec3f, CAP>;
var<private> s_al : array<vec4f, CAP>;
var<private> s_cnt : array<i32, STACK_MAX>;
var<private> s_top : i32;

fn setIv(base : i32, k : i32, t0 : f32, t1 : f32, n0 : vec3f, n1 : vec3f, albedo : vec4f) {
  let i = base + k;
  s_t0[i] = t0;
  s_t1[i] = t1;
  s_n0[i] = n0;
  s_n1[i] = n1;
  s_al[i] = albedo;
}

// ---------------- сфера --------------

// грани могут быть спрятаны переключателем в интерфейсе («видимость граней»).
// Тогда тела не дают ни цвета, ни тени, ни участия в булевых операциях, но листья
// всё равно просматриваются: из сфер считается обводка (sphereOutline).
fn facesOn() -> bool { return (P.counts.w & 1u) != 0u; }

fn sphereIntervals(pid : u32, ro : vec3f, rd : vec3f, base : i32, shadow : bool) -> i32 {
  let p = prims[pid];
  let c = p.a.xyz;
  let r = p.a.w;
  let oc = ro - c;
  let b = dot(oc, rd);
  let cc = dot(oc, oc) - r * r;
  // обводка (силуэт) считается здесь же, перед проверкой граней: так у сферы
  // она есть и когда грани выключены, и когда спрятаны все грани разом.
  // Без каркасов (//#if WIRES выключен) её нет и в программе — ни вызова, ни кода.
//#if WIRES
  if (!shadow && r > 1e-5) { sphereOutline(p, ro, rd, c, r, b, cc); }
//#endif
  if (p.e.x < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  let inv = p.m.y;
  let alb = vec4f(p.g.rgb, p.m.z);
  if (r <= 1e-5) { return 0; }

  let disc = b * b - cc;
  if (disc < 0.0) { return 0; }
  let s = sqrt(disc);
  let t0 = -b - s;
  let t1 = -b + s;

  var n0 = normalize(ro + rd * t0 - c);
  var n1 = normalize(ro + rd * t1 - c);
  if (inv > 0.5) { n0 = -n0; n1 = -n1; }
  setIv(base, 0, t0, t1, n0, n1, alb);
  return 1;
}

// ---------------- куб (ориентированный: центр + полуразмеры + базис) ----------------

fn boxIntervals(pid : u32, ro : vec3f, rd : vec3f, base : i32) -> i32 {
  let p = prims[pid];
  // грани выключены флагом — у куба тогда нет тела, остаются только рёбра (каркас)
  if (p.e.x < 0.5 || !facesOn()) { return 0; }
  let c = p.a.xyz;
  let h = p.b.xyz;
  let X = p.c.xyz;
  let Y = p.d.xyz;
  let Z = cross(X, Y);
  let inv = p.m.y;
  let alb = vec4f(p.g.rgb, p.m.z);

  let o = ro - c;
  let ol = vec3f(dot(o, X), dot(o, Y), dot(o, Z));
  let dl = vec3f(dot(rd, X), dot(rd, Y), dot(rd, Z));

  let d = vec3f(
    select(1e-8, dl.x, abs(dl.x) > 1e-8),
    select(1e-8, dl.y, abs(dl.y) > 1e-8),
    select(1e-8, dl.z, abs(dl.z) > 1e-8));
  let invd = 1.0 / d;
  let lo = (-h - ol) * invd;
  let hi = (h - ol) * invd;
  let tn = min(lo, hi);
  let tf = max(lo, hi);
  let tmin = max(max(tn.x, tn.y), tn.z);
  let tmax = min(min(tf.x, tf.y), tf.z);
  if (tmax <= tmin) { return 0; }

  var n0l = vec3f(0.0, 0.0, 0.0);
  var n1l = vec3f(0.0, 0.0, 0.0);
  if (tn.x >= tn.y && tn.x >= tn.z) { n0l = vec3f(-sign(dl.x), 0.0, 0.0); }
  else if (tn.y >= tn.z) { n0l = vec3f(0.0, -sign(dl.y), 0.0); }
  else { n0l = vec3f(0.0, 0.0, -sign(dl.z)); }
  if (tf.x <= tf.y && tf.x <= tf.z) { n1l = vec3f(sign(dl.x), 0.0, 0.0); }
  else if (tf.y <= tf.z) { n1l = vec3f(0.0, sign(dl.y), 0.0); }
  else { n1l = vec3f(0.0, 0.0, sign(dl.z)); }

  var n0 = X * n0l.x + Y * n0l.y + Z * n0l.z;
  var n1 = X * n1l.x + Y * n1l.y + Z * n1l.z;
  if (inv > 0.5) { n0 = -n0; n1 = -n1; }
  setIv(base, 0, tmin, tmax, n0, n1, alb);
  return 1;
}

// ---------------- конус / цилиндр, усечённые двумя наклонными плоскостями ----------------

fn coneLatNormal(pt : vec3f, A : vec3f, axis : vec3f, slope : f32) -> vec3f {
  let radial = pt - (A + axis * dot(pt - A, axis));
  let lenR = length(radial);
  var radialDir = vec3f(0.0, 1.0, 0.0);
  if (lenR > 1e-6) { radialDir = radial / lenR; }
  return normalize(radialDir - axis * slope);
}

fn coneIntervals(pid : u32, ro : vec3f, rd : vec3f, base : i32) -> i32 {
  let p = prims[pid];
  if (p.e.x < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  let A = p.a.xyz;
  let rA = p.a.w;
  let B = p.b.xyz;
  let rB = p.b.w;
  let n1 = p.c.xyz;
  let d1 = p.c.w;
  let n2 = p.d.xyz;
  let d2 = p.d.w;
  let inv = p.m.y;
  let alb = vec4f(p.g.rgb, p.m.z);

  let ba = B - A;
  let baba = dot(ba, ba);
  if (baba < 1e-9) { return 0; }
  let L = sqrt(baba);
  let axis = ba / L;
  let slope = (rB - rA) / L;

  var ct : array<f32, 4>;
  var cn : array<vec3f, 4>;
  var cc : i32 = 0;

  // --- боковая поверхность: |radial| = r(t) ---
  let oa = ro - A;
  let bard = dot(ba, rd);
  let baoa = dot(ba, oa);
  let rdoa = dot(rd, oa);
  let oaoa = dot(oa, oa);
  let rdd = dot(rd, rd);
  let invBaba = 1.0 / baba;

  let p0p0 = oaoa - baoa * baoa * invBaba;
  let p0p1 = rdoa - baoa * bard * invBaba;
  let p1p1 = rdd - bard * bard * invBaba;
  let h0 = baoa * invBaba;
  let h1 = bard * invBaba;

  let sH = rB - rA;
  let q0 = rA + sH * h0;
  let q1 = sH * h1;

  let Aq = p1p1 - q1 * q1;
  let Bq = 2.0 * (p0p1 - q0 * q1);
  let Cq = p0p0 - q0 * q0;

  if (abs(Aq) > 1e-8) {
    let disc = Bq * Bq - 4.0 * Aq * Cq;
    if (disc >= 0.0) {
      let sq = sqrt(disc);
      let inv2A = 0.5 / Aq;
      let roots = array<f32, 2>((-Bq - sq) * inv2A, (-Bq + sq) * inv2A);
      for (var k = 0; k < 2; k = k + 1) {
        let t = roots[k];
        let pt = ro + rd * t;
        if (cc < 4 && dot(n1, pt) + d1 <= 1e-4 && dot(n2, pt) + d2 <= 1e-4) {
          ct[cc] = t;
          cn[cc] = coneLatNormal(pt, A, axis, slope);
          cc = cc + 1;
        }
      }
    }
  } else if (abs(Bq) > 1e-8) {
    let t = -Cq / Bq;
    let pt = ro + rd * t;
    if (cc < 4 && dot(n1, pt) + d1 <= 1e-4 && dot(n2, pt) + d2 <= 1e-4) {
      ct[cc] = t;
      cn[cc] = coneLatNormal(pt, A, axis, slope);
      cc = cc + 1;
    }
  }

  // --- крышки: пересечение луча с каждой наклонной плоскостью, в пределах радиуса ---
  let den1 = dot(rd, n1);
  if (abs(den1) > 1e-7 && cc < 4) {
    let t = -(dot(n1, ro) + d1) / den1;
    let pt = ro + rd * t;
    let along = dot(pt - A, axis);
    let radial = pt - (A + axis * along);
    let rr = rA + (rB - rA) * (along / L);
    if (dot(radial, radial) <= rr * rr + 1e-4 && dot(n2, pt) + d2 <= 1e-4) {
      ct[cc] = t;
      cn[cc] = n1;
      cc = cc + 1;
    }
  }
  let den2 = dot(rd, n2);
  if (abs(den2) > 1e-7 && cc < 4) {
    let t = -(dot(n2, ro) + d2) / den2;
    let pt = ro + rd * t;
    let along = dot(pt - A, axis);
    let radial = pt - (A + axis * along);
    let rr = rA + (rB - rA) * (along / L);
    if (dot(radial, radial) <= rr * rr + 1e-4 && dot(n1, pt) + d1 <= 1e-4) {
      ct[cc] = t;
      cn[cc] = n2;
      cc = cc + 1;
    }
  }

  if (cc < 2) { return 0; }
  var tmin = ct[0];
  var nmin = cn[0];
  var tmax = ct[0];
  var nmax = cn[0];
  for (var k = 1; k < cc; k = k + 1) {
    if (ct[k] < tmin) { tmin = ct[k]; nmin = cn[k]; }
    if (ct[k] > tmax) { tmax = ct[k]; nmax = cn[k]; }
  }
  if (inv > 0.5) { nmin = -nmin; nmax = -nmax; }
  setIv(base, 0, tmin, tmax, nmin, nmax, alb);
  return 1;
}

// ---------------- поверхности ----------------

fn planeInterval(pid : u32, ro : vec3f, rd : vec3f, base : i32) -> i32 {
  let p = prims[pid];
  if (!facesOn()) { return 0; }
  let p0 = p.a.xyz;
  let n = p.b.xyz;
  let inv = p.m.y;
  let alb = vec4f(p.g.rgb, p.m.z);
  let den = dot(rd, n);
  if (abs(den) < 1e-7) { return 0; }
  let t = dot(p0 - ro, n) / den;
  if (t <= 0.0) { return 0; }

  // e.x — ограничение радиуса: 0 значит бесконечная плоскость, иначе — круг
  // заданного радиуса вокруг точки p0. Бесконечная плоскость над камерой
  // закрывает собой всё небо, поэтому в витрине она ограничена.
  let rad = p.e.x;
  if (rad > 0.0) {
    let q = ro + rd * t - p0;
    if (dot(q, q) > rad * rad) { return 0; }
  }

  var nn = n;
  if (inv > 0.5) { nn = -nn; }
  setIv(base, 0, t, t, nn, nn, alb);
  return 1;
}

fn rectInterval(pid : u32, ro : vec3f, rd : vec3f, base : i32) -> i32 {
  let p = prims[pid];
  if (p.g.w < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  let c = p.a.xyz;
  let U = p.b.xyz;
  let V = p.c.xyz;
  let hw = p.d.x;
  let hh = p.d.y;
  let inv = p.m.y;
  let alb = vec4f(p.g.rgb, p.m.z);
  let n = cross(U, V);
  let den = dot(rd, n);
  if (abs(den) < 1e-7) { return 0; }
  let t = dot(c - ro, n) / den;
  if (t <= 0.0) { return 0; }
  let pt = ro + rd * t;
  let loc = pt - c;
  let du = dot(loc, U);
  let dv = dot(loc, V);
  if (abs(du) <= hw && abs(dv) <= hh) {
    var nn = n;
    if (inv > 0.5) { nn = -nn; }
    setIv(base, 0, t, t, nn, nn, alb);
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------
// ТРЕУГОЛЬНЫЕ СЕТКИ (полигональные модели)
// Раскладку буфера задаёт js/scene/mesh.js: сначала узлы BVH (8 float на узел),
// затем треугольники (24 float), всё — в пространстве модели.
// Узел: A = (bmin.xyz, left или -(начало треугольников + 1)), B = (bmax.xyz, right или число).
// Луч переводится в пространство модели здесь же: мировые вершины не пересчитываются,
// поэтому поворот и сдвиг модели ничего не стоят, а расстояние t вдоль луча сохраняется.
// ------------------------------------------------------------

struct TriHit {
  t : f32,
  u : f32,
  v : f32,
};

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

// Мёller–Trumbore: расстояние и барицентрические координаты попадания
fn triCoords(ro : vec3f, rd : vec3f, v0 : vec3f, e1 : vec3f, e2 : vec3f, tmax : f32) -> TriHit {
  let miss = TriHit(1e9, 0.0, 0.0);
  let h = cross(rd, e2);
  let a = dot(e1, h);
  if (abs(a) < 1e-12) { return miss; }
  let f = 1.0 / a;
  let s = ro - v0;
  let u = f * dot(s, h);
  if (u < 0.0 || u > 1.0) { return miss; }
  let q = cross(s, e1);
  let v = f * dot(rd, q);
  if (v < 0.0 || u + v > 1.0) { return miss; }
  let t = f * dot(e2, q);
  if (t < 1e-5 || t > tmax) { return miss; }
  return TriHit(t, u, v);
}

// обход дерева: ближайшее попадание (для цвета) или любое (для тени — выход сразу).
// Обход ВСЕГДА начинается с корня модели (узел 0): вход с листа, который записывало
// зеркало дерева, пересечений не давал вовсе — у модели пропадали грани, оставался
// один каркас. Отсев от этого не слабеет: дерево сцены пускает луч только в нужные
// коробки, а лишний спуск по BVH — несколько проверок коробок, а не перебор
// треугольников. Параметр startNode оставлен в раскладке nodeObjs как резерв.
fn meshLeaf(pid : u32, roW : vec3f, rdW : vec3f, base : i32, shadow : bool, startNode : u32) -> i32 {
  let p = prims[pid];
  if (p.g.w < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  let scl = max(p.b.w, 1e-6);
  // мир -> модель: оси поворота лежат в d/e/f как столбцы, а смещение модели
  // (d.w/e.w/f.w) — проекциями на эти же оси (js/scene/pack.js). Значит вычитать его
  // надо ПОСЛЕ проекции: dot(ось, мир − сдвиг) = dot(ось, мир) − dot(ось, сдвиг).
  // Вычесть его из мировых чисел раньше — всё равно что убрать оси: модель уезжает
  // от своей коробки (на нулевом повороте сходится, потому что оси совпадают с миром).
  let ro = vec3f(dot(p.d.xyz, roW) - p.d.w,
                 dot(p.e.xyz, roW) - p.e.w,
                 dot(p.f.xyz, roW) - p.f.w) / scl;
  let rd = vec3f(dot(p.d.xyz, rdW), dot(p.e.xyz, rdW), dot(p.f.xyz, rdW)) / scl;

  let rootBox = boxEnter(ro, rd, p.b.xyz, p.c.xyz);
  if (rootBox.y < max(rootBox.x, 0.0)) { return 0; }

  // смещения в примитиве — в float'ах, а meshBuf индексируется vec4 (4 float)
  let nodeBase = i32(p.a.z) / 4;
  let triBase = i32(p.a.x) / 4;

  var bestT = T_MISS;
  var bestU = 0.0;
  var bestV = 0.0;
  var bestTri = -1;
  var stack : array<i32, 32>;
  stack[0] = 0;   // корень BVH модели (см. комментарий функции)
  var sp = 1;

  loop {
    if (sp == 0) { break; }
    sp = sp - 1;
    let ni = stack[sp];
    let na = meshBuf[u32(nodeBase + ni * 2)];
    let nb = meshBuf[u32(nodeBase + ni * 2 + 1)];

    if (na.w < 0.0) {
      // лист: треугольники идут подряд, начало — в na.w
      let start = i32(-na.w - 1.0);
      let cnt = i32(nb.w);
      var k = 0;
      loop {
        if (k >= cnt) { break; }
        let o = u32(triBase + (start + k) * 6);
        let v0 = meshBuf[o].xyz;
        let e1 = meshBuf[o + 1u].xyz;
        let e2 = meshBuf[o + 2u].xyz;
        let h = triCoords(ro, rd, v0, e1, e2, bestT);
        if (h.t < bestT) { bestT = h.t; bestU = h.u; bestV = h.v; bestTri = start + k; }
        k = k + 1;
      }
    } else {
      // ветвь: дальняя половина в стек первой, поэтому ближняя проверяется следующей
      let left = i32(na.w);
      let right = i32(nb.w);
      let lb = boxEnter(ro, rd,
        meshBuf[u32(nodeBase + left * 2)].xyz, meshBuf[u32(nodeBase + left * 2 + 1)].xyz);
      let rb = boxEnter(ro, rd,
        meshBuf[u32(nodeBase + right * 2)].xyz, meshBuf[u32(nodeBase + right * 2 + 1)].xyz);
      let okL = lb.y >= max(lb.x, 0.0) && lb.x < bestT;
      let okR = rb.y >= max(rb.x, 0.0) && rb.x < bestT;
      if (okL && okR) {
        if (sp < 30) {
          if (lb.x <= rb.x) {
            stack[sp] = right; sp = sp + 1;
            stack[sp] = left; sp = sp + 1;
          } else {
            stack[sp] = left; sp = sp + 1;
            stack[sp] = right; sp = sp + 1;
          }
        }
      } else if (okL) {
        if (sp < 31) { stack[sp] = left; sp = sp + 1; }
      } else if (okR) {
        if (sp < 31) { stack[sp] = right; sp = sp + 1; }
      }
    }

    // тени хватает одного попадания
    if (shadow && bestTri >= 0) { break; }
  }

  if (bestTri < 0) { return 0; }

  // нормаль по нормалям вершин треугольника (гладкое затенение)
  let o = u32(triBase + bestTri * 6);
  let w0 = 1.0 - bestU - bestV;
  var nl = meshBuf[o + 3u].xyz * w0 + meshBuf[o + 4u].xyz * bestU + meshBuf[o + 5u].xyz * bestV;
  if (dot(nl, nl) < 1e-12) { nl = cross(meshBuf[o + 1u].xyz, meshBuf[o + 2u].xyz); }
  nl = normalize(nl);

  var nw = normalize(p.d.xyz * nl.x + p.e.xyz * nl.y + p.f.xyz * nl.z);
  if (p.m.y > 0.5) { nw = -nw; }
  // открытая модель: нормаль развёрнута к лучу, иначе свет пропадает на изнанке
  if (p.m.z > 0.5 && dot(nw, rdW) > 0.0) { nw = -nw; }

  setIv(base, 0, bestT, bestT, nw, nw, vec4f(p.g.rgb, p.m.z));
  return 1;
}

// ------------------------------------------------------------
// ОТЛАДОЧНЫЙ КАРКАС: ЛИНИИ РЁБЕР
// Линия — это отрезок в мире, но на экране у неё всегда одна толщина в пикселях:
// на расстоянии t пиксель — это k·t метров (k = 2·tan(угол/2) / высота кадра), поэтому
// и порог расстояния растёт вместе с t. Пиксель попадает в линию, если его центр ближе
// к отрезку, чем половина толщины; у края покрытие частичное — так выходит сглаживание
// без MSAA. Свет, нормали и тени к линиям не относятся: это отладочная раскраска,
// она ложится поверх уже готового цвета кадра.
// ------------------------------------------------------------

struct SegNear {
  t : f32,   // расстояние вдоль луча до ближайшей точки
  d : f32,   // расстояние от луча до отрезка
};

// ближайшая точка между лучом (ro + t·rd, rd единичный) и отрезком A—B
fn segNear(ro : vec3f, rd : vec3f, A : vec3f, B : vec3f) -> SegNear {
  let ab = B - A;
  let ao = ro - A;
  let c = dot(ab, ab);
  let b = dot(rd, ab);
  let d = dot(rd, ao);
  let e = dot(ab, ao);
  var s = 0.0;
  if (c > 1e-9) {
    s = clamp((e - b * d) / max(c - b * b, 1e-9), 0.0, 1.0);
  }
  let q = A + ab * s;
  let t = dot(q - ro, rd);
  return SegNear(t, length(ro + rd * t - q));
}

// покрытие пикселя линией: x — 0…1 (край мягкий), y — расстояние до неё
fn lineCover(ro : vec3f, rd : vec3f, A : vec3f, B : vec3f, halfPx : f32, k : f32) -> vec2f {
  let h = segNear(ro, rd, A, B);
  if (h.t <= 0.0) { return vec2f(0.0, h.t); }
  let px = max(h.t * k, 1e-6);            // мир на один пиксель на этой глубине
  return vec2f(clamp(halfPx + 0.5 - h.d / px, 0.0, 1.0), h.t);
}

// Всё, что относится к каркасам, собирается только в варианте с каркасами
// (см. js/gfx/shaders.js → "//#if" и js/gfx/renderer.js → сцена с каркасами).
// В обычном кадре этого кода в программе нет вовсе: линии выключены галочкой,
// но их присутствие всё равно занимало регистры и приватную память на пиксель.

//#if WIRES

// ---------------- окружности (каркас сферы, цилиндра, конуса) ----------------

// Расстояние от луча до окружности — минимум по t функции (ρ(t) − R)² + z²,
// где ρ и z — координаты точки луча вдоль двух осей кольца и вдоль его нормали.
// Шаги Ньютона с шагом не больше двух радиусов; на каждом шаге запоминается
// лучшее значение — без этого на касательных лучах Ньютон улетал и не успевал
// вернуться, и дуга получалась пунктиром (проверено на 2160 лучах:
// ошибка упала с 2.3 px до 0.02 px, промахов ноль).
fn ringNear(ro : vec3f, rd : vec3f, c : vec3f, u : vec3f, v : vec3f, n : vec3f,
            R : f32, t0 : f32) -> vec2f {
  let dx = dot(rd, u);
  let dy = dot(rd, v);
  let dz = dot(rd, n);
  let jump = 2.0 * R;
  var t = max(t0, 0.0);
  var bestF = 1e30;
  var bestT = t;
  for (var i = 0; i < 8; i = i + 1) {
    let o = ro + rd * t - c;
    let x = dot(o, u);
    let y = dot(o, v);
    let z = dot(o, n);
    let rho = sqrt(max(x * x + y * y, 1e-12));
    let f = (rho - R) * (rho - R) + z * z;
    if (f < bestF) { bestF = f; bestT = t; }
    let fp = 2.0 * (rho - R) * (x * dx + y * dy) / rho + 2.0 * z * dz;
    if (abs(fp) < 1e-9) { break; }
    t = max(t - clamp(f / fp, -jump, jump), 0.0);
  }
  return vec2f(bestF, bestT);
}

// Покрытие пикселя окружностью. Три старта Ньютона: к центру кольца, через его
// плоскость и через цилиндр радиуса R — последний и есть случай кольца «в профиль».
// Одного старта мало: на косых лучах точка минимума уходит от центра, и линия рвётся.
fn ringCover(ro : vec3f, rd : vec3f, c : vec3f, u : vec3f, v : vec3f, n : vec3f, R : f32,
             halfPx : f32, k : f32) -> vec2f {
  let tc = dot(c - ro, rd);
  var bestD2 = 1e30;
  var bestT = tc;
  let a = ringNear(ro, rd, c, u, v, n, R, tc);
  if (a.x < bestD2) { bestD2 = a.x; bestT = a.y; }
  let dn = dot(rd, n);
  if (abs(dn) > 1e-6) {
    let tp = dot(c - ro, n) / dn;
    if (tp > 0.0) {
      let b = ringNear(ro, rd, c, u, v, n, R, tp);
      if (b.x < bestD2) { bestD2 = b.x; bestT = b.y; }
    }
  }
  // пересечение с цилиндром радиуса R вокруг оси кольца: |q(t)|² = R² в плоскости
  let oc = ro - c;
  let ox = dot(oc, u);
  let oy = dot(oc, v);
  let dx = dot(rd, u);
  let dy = dot(rd, v);
  let A2 = dx * dx + dy * dy;
  let B2 = ox * dx + oy * dy;
  let C2 = ox * ox + oy * oy - R * R;
  let disc = B2 * B2 - A2 * C2;
  if (A2 > 1e-9 && disc > 0.0) {
    let root = sqrt(disc);
    let tq = (-B2 + root) / A2;
    if (tq > 0.0) {
      let c1 = ringNear(ro, rd, c, u, v, n, R, tq);
      if (c1.x < bestD2) { bestD2 = c1.x; bestT = c1.y; }
    }
    let tr = (-B2 - root) / A2;
    if (tr > 0.0) {
      let c2 = ringNear(ro, rd, c, u, v, n, R, tr);
      if (c2.x < bestD2) { bestD2 = c2.x; bestT = c2.y; }
    }
  }
  if (bestT <= 0.0) { return vec2f(0.0, bestT); }
  let px = max(bestT * k, 1e-6);
  return vec2f(clamp(halfPx + 0.5 - sqrt(bestD2) / px, 0.0, 1.0), bestT);
}

// ---------------- обводка: силуэт тела, каким его видит глаз -------------
// Кольца каркаса — это не то, что глаз считает краем тела. Край (обводка) — это
// силуэт: множество точек поверхности, где луч зрения её касается. Силуэт зависит
// только от положения глаза (для всех пикселей кадра оно одно), поэтому его можно
// посчитать один раз на пиксель аналитически — без поворота тела и без LOD.

// Сфера: точки касания лежат на окружности с центром c − v·R²/|v|² (v = c − глаз)
// и радиусом R·√(1 − R²/|v|²). Это ровно та самая «обводка» — большой круг,
// наклонённый к глазу ровно настолько, чтобы касаться лучей.
fn sphereSilhouette(ro : vec3f, rd : vec3f, c : vec3f, R : f32, halfPx : f32, k : f32) -> vec2f {
  let v = c - ro;
  let d2 = dot(v, v);
  if (d2 <= R * R) { return vec2f(0.0, 0.0); }   // глаз внутри сферы — края нет
  let q = R * R / d2;
  let cs = c - v * q;                            // центр силуэтного круга (ближе к глазу)
  let rs = R * sqrt(max(1.0 - q, 0.0));          // его радиус
  let n = normalize(v);
  // базис в плоскости круга: любой вектор, не параллельный нормали
  var helper = vec3f(1.0, 0.0, 0.0);
  if (abs(n.x) > 0.9) { helper = vec3f(0.0, 0.0, 1.0); }
  let uu = normalize(cross(n, helper));
  let vv = cross(n, uu);
  return ringCover(ro, rd, cs, uu, vv, n, rs, halfPx, k);
}

// Обводка сферы считается в том же проходе, что и сама сфера (sphereIntervals),
// а не в цикле буфера каркасов: поэтому лимит буфера (WIRE_MAX) к сферам
// не относится — в «кубе сфер» обводка есть у всех тел, сколько бы их ни было.
// Цена при этом растёт от числа тел, как и сам счёт сфер, а не от размера буфера.
// Готовое покрытие кладётся в эти переменные вызова, wireOverlay ложит его на кадр.
var<private> wireCol : vec3f = vec3f(0.0);
var<private> wireCov : f32 = 0.0;
var<private> wireT : f32 = 0.0;

// Кольца каркаса сферы — три больших круга в мировых плоскостях. Считаются здесь же,
// где и сама сфера, а НЕ в цикле буфера каркасов: поэтому каркас сферы один и тот же
// при любом числе тел (одна сфера в витрине и 32768 в «кубе сфер» выглядят одинаково),
// и лимит буфера (WIRE_MAX) к сферам не относится.
// Пиксель внутри диска сферы знает точку попадания в переднюю поверхность p; расстояние
// до круга в плоскости с нормалью n — это |(p − c)·n|: в полосе в пару пикселей рядом
// с кругом оно верно с точностью до величины второго порядка, а дальше покрытия нет.
// Сферу мельче RING_MIN_PX радиусом кольца не размечают — на экране это точки, а не глобус.
const RING_MIN_PX : f32 = 4.0;

fn sphereRings(p : Prim, ro : vec3f, rd : vec3f, c : vec3f, R : f32, b : f32, cc : f32,
               halfPx : f32, k : f32) {
  let disc = b * b - cc;
  if (disc < 0.0) { return; }                   // пиксель мимо диска сферы
  let t0 = -b - sqrt(disc);
  if (t0 <= 0.0) { return; }                    // передняя поверхность за спиной
  let px = t0 * k;                              // мир на пиксель кадра на этой глубине
  if (R < RING_MIN_PX * px) { return; }         // уже меньше восьми пикселей поперёк
  let d = ro + rd * t0 - c;                     // смещение точки от центра сферы
  let lim = (halfPx + 0.5) * px;                // дальше от круга покрытия нет
  var cov = 0.0;
  let ax = abs(d.x);
  if (ax < lim) { cov = halfPx + 0.5 - ax / px; }
  let ay = abs(d.y);
  if (ay < lim) { cov = max(cov, halfPx + 0.5 - ay / px); }
  let az = abs(d.z);
  if (az < lim) { cov = max(cov, halfPx + 0.5 - az / px); }
  if (cov > wireCov) {
    wireCov = cov;
    wireT = t0;
    wireCol = p.f.rgb;
  }
}

// Пиксель у края сферы — это почти касательный луч: дискриминант b² − cc равен
// R² − h² (h — расстояние от центра до луча, cc = |oc|² − R², b = dot(oc, rd)),
// поэтому «у края» значит |b² − cc| меньше чем 2R на толщину линии. Дорогой
// поиск касательной окружности (sphereSilhouette — до трёх шагов Ньютона) запускается
// только там, а сам тест стоит пару умножений.
fn sphereOutline(p : Prim, ro : vec3f, rd : vec3f, c : vec3f, R : f32, b : f32, cc : f32) {
  // рёбра могут быть выключены переключателем в интерфейсе (бит 1 в counts.w)
  if ((P.counts.w & 2u) == 0u) { return; }
  // рубильник «рёбра» общий: внутри него обводку получают все сферы, поэтому
  // поле edges у тела здесь больше ничего не решает (см. shaders/scene.wgsl)
  if (cc > 0.0 && b > 0.0) { return; }          // сфера целиком за спиной
  let tc = max(-b, 0.0);
  let px = max(p.e.z * P.mask.w, 1.0);          // толщина в пикселях кадра, не тоньше одного
  let halfPx = px * 0.5;
  let k = 2.0 * P.frame.x / max(P.resolution.y, 1.0);   // мир на пиксель кадра при t = 1
  // обводка: только у самого края (дешёвая отсечка), кольца — везде на диске
  let band = 2.0 * R * (halfPx + 0.5) * k * tc * 2.0 + 1e-4;
  if (abs(b * b - cc) <= band) {
    let q = sphereSilhouette(ro, rd, c, R, halfPx, k);
    if (q.x > wireCov) {
      wireCov = q.x;
      wireT = q.y;
      wireCol = p.f.rgb;
    }
  }
  sphereRings(p, ro, rd, c, R, b, cc, halfPx, k);
}

// Тело вращения (цилиндр, конус): касание в точке P требует (глаз − P)·N = 0.
// Нормаль поверхности N = −w + slope·u (w — радиальное направление, u — ось,
// slope = (rB − rA)/(2h)). Подставив P = c + u·s + r(s)·w, получаем
// p·w = rm + slope·eax, где p — поперечная (⊥ оси) часть вектора «глаз − центр»,
// eax — его осевая часть, rm = (rA + rB)/2. От s это не зависит, значит силуэт
// тела вращения — прямая от кольца A к кольцу B, а не кривая.
// side = ±1 — две ветви (по обе стороны оси).
fn tubeSilhouette(ro : vec3f, rd : vec3f, cA : vec3f, cB : vec3f, rA : f32, rB : f32,
                  Zax : vec3f, hz : f32, halfPx : f32, k : f32, side : f32) -> vec2f {
  let e = ro - (cA + cB) * 0.5;
  let eax = dot(e, Zax);
  let p = e - Zax * eax;                         // поперечная часть
  let rho = length(p);
  if (rho < 1e-5) { return vec2f(0.0, 0.0); }    // глаз на оси: силуэт = кольца
  let rm = (rA + rB) * 0.5;
  let slope = (rB - rA) * 0.5 / max(hz, 1e-6);
  let alpha = (rm + slope * eax) / rho;
  if (abs(alpha) >= 1.0) { return vec2f(0.0, 0.0); }   // глаз внутри конуса — края нет
  let pn = p / rho;
  let sv = cross(Zax, pn);                       // единичный: ось ⊥ pn
  let w = pn * alpha + sv * (sqrt(max(1.0 - alpha * alpha, 0.0)) * side);
  return lineCover(ro, rd, cA + w * rA, cB + w * rB, halfPx, k);
}

// Каркас сетки: рёбра треугольников. Луч переводится в пространство модели, как
// в meshLeaf (поворот и сдвиг модели ничего не стоят), но направление остаётся единичным:
// тогда параметр t — расстояние в модельных единицах, а «мир на пиксель» k — тот же,
// поэтому глубина наружу отдаётся умноженной на масштаб модели.
// Обход дерева с отсевом по коробкам, расширенным на толщину линии: пиксель, который
// не проходит рядом с коробкой, не может задеть ни одного ребра внутри неё.
fn meshWire(pid : u32, roW : vec3f, rdW : vec3f, halfPx : f32, k : f32, limit : f32) -> vec2f {
  let p = prims[pid];
  let scl = max(p.b.w, 1e-6);
  // смещение модели — проекциями на оси поворота, поэтому после проекции (см. meshLeaf)
  let ro = vec3f(dot(p.d.xyz, roW) - p.d.w,
                 dot(p.e.xyz, roW) - p.e.w,
                 dot(p.f.xyz, roW) - p.f.w) / scl;
  let rd = normalize(vec3f(dot(p.d.xyz, rdW), dot(p.e.xyz, rdW), dot(p.f.xyz, rdW)));
  let limitM = limit / scl;

  let radBox = length(p.c.xyz - p.b.xyz) * 0.5;
  let tc = max(dot(-ro, rd), 0.0);
  let grow = halfPx * k * (tc + radBox) * 2.0 + 1e-4;
  let rootBox = boxEnter(ro, rd, p.b.xyz - grow, p.c.xyz + grow);
  if (rootBox.y < max(rootBox.x, 0.0) || rootBox.x > limitM) { return vec2f(0.0, 0.0); }

  let nodeBase = i32(p.a.z) / 4;
  let triBase = i32(p.a.x) / 4;
  var bestA = 0.0;
  var bestT = 1e9;
  var stack : array<i32, 32>;
  stack[0] = 0;
  var sp = 1;

  loop {
    if (sp == 0) { break; }
    sp = sp - 1;
    let ni = stack[sp];
    let na = meshBuf[u32(nodeBase + ni * 2)];
    let nb = meshBuf[u32(nodeBase + ni * 2 + 1)];

    if (na.w < 0.0) {
      // лист: четыре треугольника по три ребра
      let start = i32(-na.w - 1.0);
      let cnt = i32(nb.w);
      for (var j = 0; j < cnt; j = j + 1) {
        let o = u32(triBase + (start + j) * 6);
        let A = meshBuf[o].xyz;
        let B = A + meshBuf[o + 1u].xyz;
        let C = A + meshBuf[o + 2u].xyz;
        let ab = lineCover(ro, rd, A, B, halfPx, k);
        if (ab.x > bestA && ab.y < limitM) { bestA = ab.x; bestT = ab.y; }
        let bc = lineCover(ro, rd, B, C, halfPx, k);
        if (bc.x > bestA && bc.y < limitM) { bestA = bc.x; bestT = bc.y; }
        let ca = lineCover(ro, rd, C, A, halfPx, k);
        if (ca.x > bestA && ca.y < limitM) { bestA = ca.x; bestT = ca.y; }
      }
    } else {
      let left = i32(na.w);
      let right = i32(nb.w);
      let lb = boxEnter(ro, rd,
        meshBuf[u32(nodeBase + left * 2)].xyz - grow,
        meshBuf[u32(nodeBase + left * 2 + 1)].xyz + grow);
      let rb = boxEnter(ro, rd,
        meshBuf[u32(nodeBase + right * 2)].xyz - grow,
        meshBuf[u32(nodeBase + right * 2 + 1)].xyz + grow);
      let okL = lb.y >= max(lb.x, 0.0) && lb.x < limitM;
      let okR = rb.y >= max(rb.x, 0.0) && rb.x < limitM;
      if (okL && sp < 31) { stack[sp] = left; sp = sp + 1; }
      if (okR && sp < 31) { stack[sp] = right; sp = sp + 1; }
    }
  }

  if (bestA <= 0.0) { return vec2f(0.0, 0.0); }
  return vec2f(bestA, bestT * scl);
}

// ЗАПИСЬ КАРКАСА: 6 vec4 (24 float), раскладка — js/gfx/renderer.js → addWire
//   w0 = (вид: 1 куб, 3 цилиндр/конус, 4 прямоугольник, 5 сетка,
//          толщина в пикселях экрана, 0 — резерв, попросило ли тело рёбра 0/1)
//   w1 = (центр.xyz, радиус) | у сетки: (номер примитива, 0, 0, 0)
//   w2 = (ось X.xyz, полуразмер по X)      у прямоугольника — (u.xyz, полуширина)
//   w3 = (ось Y.xyz, полуразмер по Y)      у прямоугольника — (v.xyz, полувысота)
//   w4 = (ось Z.xyz, полуразмер по Z)
//   w5 = (цвет.rgb, верхний радиус — у конуса 0)
const WIRE_BOX : f32 = 1.0;
const WIRE_TUBE : f32 = 3.0;
const WIRE_RECT : f32 = 4.0;
const WIRE_MESH : f32 = 5.0;

fn wireOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32, count : u32,
                showAll : bool) -> vec4f {
  // Допуск в полтора пикселя: ребро куба с гранями лежит ровно на его поверхности,
  // и строгий тест глубины отбросил бы все рёбра. Дальние рёбра отсекаются сами.
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);

  // углы нумеруются битами знаков (x — 1, y — 2, z — 4), рёбра — пары углов
  var edge : array<vec2i, 12> = array<vec2i, 12>(
    vec2i(0, 1), vec2i(2, 3), vec2i(4, 5), vec2i(6, 7),
    vec2i(0, 2), vec2i(1, 3), vec2i(4, 6), vec2i(5, 7),
    vec2i(0, 4), vec2i(1, 5), vec2i(2, 6), vec2i(3, 7));

  for (var i = 0u; i < count; i = i + 1u) {
    let rec = i * 6u;
    let w0 = wires[rec + 0u];
    let w1 = wires[rec + 1u];
    let ax = wires[rec + 2u];
    let ay = wires[rec + 3u];
    let az = wires[rec + 4u];
    let cw = wires[rec + 5u];

    let c = w1.xyz;
    let kind = w0.x;
    // Каркас рисуется, если тело его попросило. В режиме «только линии» (грани
    // спрятаны) — у всех тел сразу, иначе от тела без рёбер не осталось бы ничего.
    if (w0.w < 0.5 && !showAll) { continue; }
    // толщина в пикселях кадра: задана в экранных, но не тоньше одного пикселя кадра
    let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
    let tc = max(dot(c - ro, rd), 0.0);

    if (kind < 1.5) {
      // ---------------- куб: 12 рёбер ----------------
      let X = ax.xyz;
      let Y = ay.xyz;
      let Z = cross(X, Y);
      let h = vec3f(ax.w, ay.w, az.w);

      // быстрая отсечка по коробке: луч мимо — рёбер не может быть видно.
      // Коробка расширена на толщину линии: на силуэте линия выходит за грань на полпикселя,
      // и строгая коробка отрезала бы именно эти пиксели — рёбра получались пунктиром.
      let oc = ro - c;
      let o = vec3f(dot(oc, X), dot(oc, Y), dot(oc, Z));
      let dl = vec3f(dot(rd, X), dot(rd, Y), dot(rd, Z));
      let grow = vec3f(halfPx * k * tc * 2.0 + 1e-4);
      let bb = boxEnter(o, dl, -h - grow, h + grow);
      if (bb.y < max(bb.x, 0.0) || bb.x > limit) { continue; }

      var cor : array<vec3f, 8>;
      for (var j = 0; j < 8; j = j + 1) {
        let sx = f32(j & 1) * 2.0 - 1.0;
        let sy = f32((j >> 1) & 1) * 2.0 - 1.0;
        let sz = f32((j >> 2) & 1) * 2.0 - 1.0;
        cor[j] = c + X * (h.x * sx) + Y * (h.y * sy) + Z * (h.z * sz);
      }

      for (var e = 0; e < 12; e = e + 1) {
        let A = cor[edge[e].x];
        let B = cor[edge[e].y];
        let cov = lineCover(ro, rd, A, B, halfPx, k);
        // Побеждает ребро с лучшим покрытием, а не ближайшее: два ребра куба на малом
        // кадре расходятся всего на пиксель, и правило «ближайшее» давало то яркий,
        // то тусклый пиксель — линия выглядела пунктиром.
        if (cov.x > bestA && cov.y < limit) {
          bestA = cov.x;
          bestC = cw.rgb;
        }
      }
    } else if (kind < 3.5) {
      // ---------------- цилиндр / конус: два кольца и четыре образующие ----------------
      let Zax = az.xyz;
      let hz = az.w;
      let X = ax.xyz;
      let Y = ay.xyz;
      let rA = w1.w;
      let rB = cw.w;
      let Rmax = max(rA, rB);
      let far = sqrt(hz * hz + Rmax * Rmax) + halfPx * k * tc * 2.0 + 1e-4;
      let oc = ro - c;
      let b = dot(oc, rd);
      let cc = dot(oc, oc) - far * far;
      if (b * b - cc < 0.0 || (cc > 0.0 && b > 0.0)) { continue; }

      let cA = c - Zax * hz;
      let cB = c + Zax * hz;
      var cov = 0.0;
      var tt = 1e9;
      if (rA > 1e-4) {
        let q = ringCover(ro, rd, cA, X, Y, Zax, rA, halfPx, k);
        cov = q.x;
        tt = q.y;
      }
      if (rB > 1e-4) {
        let q = ringCover(ro, rd, cB, X, Y, Zax, rB, halfPx, k);
        if (q.x > cov) { cov = q.x; tt = q.y; }
      }
      // образующие: четыре стороны (у конуса вверху rB = 0 — сходятся в точку)
      let p1 = lineCover(ro, rd, cA + X * rA, cB + X * rB, halfPx, k);
      if (p1.x > cov) { cov = p1.x; tt = p1.y; }
      let p2 = lineCover(ro, rd, cA - X * rA, cB - X * rB, halfPx, k);
      if (p2.x > cov) { cov = p2.x; tt = p2.y; }
      let p3 = lineCover(ro, rd, cA + Y * rA, cB + Y * rB, halfPx, k);
      if (p3.x > cov) { cov = p3.x; tt = p3.y; }
      let p4 = lineCover(ro, rd, cA - Y * rA, cB - Y * rB, halfPx, k);
      if (p4.x > cov) { cov = p4.x; tt = p4.y; }

      // обводка: две силуэтные образующие — там поверхность касается луча зрения.
      // Четыре линии выше — разметка каркаса (они всегда внутри силуэта), а эти
      // две и есть видимый край тела.
      let s1 = tubeSilhouette(ro, rd, cA, cB, rA, rB, Zax, hz, halfPx, k, 1.0);
      if (s1.x > cov) { cov = s1.x; tt = s1.y; }
      let s2 = tubeSilhouette(ro, rd, cA, cB, rA, rB, Zax, hz, halfPx, k, -1.0);
      if (s2.x > cov) { cov = s2.x; tt = s2.y; }

      if (cov > bestA && tt < limit) {
        bestA = cov;
        bestC = cw.rgb;
      }
    } else if (kind < 4.5) {
      // ---------------- прямоугольник: четыре ребра ----------------
      // Плоское тело: его край и есть эти четыре отрезка, отдельной обводки не нужно.
      let U = ax.xyz;
      let V = ay.xyz;
      let Rg = length(U * ax.w + V * ay.w) + halfPx * k * tc * 2.0 + 1e-4;
      let oc = ro - c;
      let b = dot(oc, rd);
      let cc = dot(oc, oc) - Rg * Rg;
      if (b * b - cc < 0.0 || (cc > 0.0 && b > 0.0)) { continue; }
      if (tc - Rg > limit) { continue; }

      let p0 = c + U * ax.w + V * ay.w;
      let p1 = c + U * ax.w - V * ay.w;
      let p2 = c - U * ax.w - V * ay.w;
      let p3 = c - U * ax.w + V * ay.w;
      var cov = 0.0;
      var tt = 1e9;
      let q1 = lineCover(ro, rd, p0, p1, halfPx, k);
      if (q1.x > cov) { cov = q1.x; tt = q1.y; }
      let q2 = lineCover(ro, rd, p1, p2, halfPx, k);
      if (q2.x > cov) { cov = q2.x; tt = q2.y; }
      let q3 = lineCover(ro, rd, p2, p3, halfPx, k);
      if (q3.x > cov) { cov = q3.x; tt = q3.y; }
      let q4 = lineCover(ro, rd, p3, p0, halfPx, k);
      if (q4.x > cov) { cov = q4.x; tt = q4.y; }

      if (cov > bestA && tt < limit) {
        bestA = cov;
        bestC = cw.rgb;
      }
    } else {
      // ---------------- сетка: рёбра треугольников ----------------
      // луч переводится в систему узла, в которой записаны смещения модели
      let rol = ro - vec3f(w1.y, w1.z, w1.w);
      let mw = meshWire(u32(w1.x), rol, rd, halfPx, k, limit);
      if (mw.x > bestA && mw.y < limit) {
        bestA = mw.x;
        bestC = cw.rgb;
      }
    }
  }
  // обводка сфер накоплена в том же проходе, что и сами сферы (sphereIntervals →
  // sphereOutline): тут только тест глубины и перенос на кадр
  if (wireCov > bestA && wireT < limit) {
    bestA = wireCov;
    bestC = wireCol;
  }
  return vec4f(bestC, bestA);
}

//#endif

// ------------------------------------------------------------
// РЁБРА КОРОБОК ДЕРЕВА (отладочный флаг, counts.w бит 2)
// Рисуются так же, как рёбра тел: линии постоянной толщины в пикселях поверх
// готового цвета кадра, со сравнением по глубине (hit.t). Вид узла — по цвету:
//   корень (вся сцена) — тёплый и толще, коробка в коробках — голубая,
//   коробка с примитивами — зелёная, смешанная — сиреневая.
// Луч мимо коробки — рёбер не видно, и они не считаются вовсе.
// Рисуются только верхние уровни (глубина до BOX_EDGE_DEPTH_MAX) и не больше
// BOX_EDGE_DRAW_MAX коробок: при тысячах узлов все разом и не различить.
// ------------------------------------------------------------

//#if BOXES

const BOX_EDGE_DRAW_MAX : u32 = 512u;
const BOX_EDGE_DEPTH_MAX : f32 = 6.0;

fn nodeEdgesOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32,
                    count : u32) -> vec4f {
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);

  // углы нумеруются битами знаков (x — 1, y — 2, z — 4), рёбра — пары углов
  var edge : array<vec2i, 12> = array<vec2i, 12>(
    vec2i(0, 1), vec2i(2, 3), vec2i(4, 5), vec2i(6, 7),
    vec2i(0, 2), vec2i(1, 3), vec2i(4, 6), vec2i(5, 7),
    vec2i(0, 4), vec2i(1, 5), vec2i(2, 6), vec2i(3, 7));

  let n = min(count, BOX_EDGE_DRAW_MAX);
  for (var i = 0u; i < n; i = i + 1u) {
    let kind = nodeType(i);
    if (kind == 0u) { continue; }                        // пустая коробка — нечего рисовать
    let isRoot = i == 0u;
    if (!isRoot && nodeDepth(i) > BOX_EDGE_DEPTH_MAX) { continue; }
    let lo = nodeMin(i);
    let hi = nodeMax(i);
    let rol = ro - nodeOrigin(i);          // рёбра тоже живут в системе узла
    let c = (lo + hi) * 0.5;
    let h = (hi - lo) * 0.5;
    // корень толще: его рёбра — рамка всей сцены
    let halfPx = max(select(1.2, 2.0, isRoot) * pxScale, 1.0) * 0.5;

    // отсечка: луч мимо коробки (с запасом на толщину линии) — рёбер не видно
    let grow = vec3f(halfPx * k * max(dot(c - rol, rd), 0.0) * 2.0 + 1e-4);
    let bb = boxEnter(rol, rd, lo - grow, hi + grow);
    if (bb.y < max(bb.x, 0.0) || bb.x > limit) { continue; }

    var cor : array<vec3f, 8>;
    for (var j = 0; j < 8; j = j + 1) {
      let sx = f32(j & 1) * 2.0 - 1.0;
      let sy = f32((j >> 1) & 1) * 2.0 - 1.0;
      let sz = f32((j >> 2) & 1) * 2.0 - 1.0;
      cor[j] = c + vec3f(h.x * sx, h.y * sy, h.z * sz);
    }

    var col = vec3f(0.30, 0.85, 1.00);                   // в коробке — коробки
    if (kind == 2u) { col = vec3f(0.40, 1.00, 0.55); } // в коробке — примитивы
    if (kind == 3u) { col = vec3f(0.72, 0.60, 1.00); } // и то, и другое
    if (isRoot) { col = vec3f(1.00, 0.78, 0.25); }
    for (var e = 0; e < 12; e = e + 1) {
      let cov = lineCover(rol, rd, cor[edge[e].x], cor[edge[e].y], halfPx, k);
      if (cov.x > bestA && cov.y < limit) {
        bestA = cov.x;
        bestC = col;
      }
    }
  }
  return vec4f(bestC, bestA);
}

//#endif

// ------------------------------------------------------------
// CSG-ИНТЕРПРЕТАТОР
// Программа — постфиксная запись дерева: LEAF i (положить лист), бинарные операции
// (снять два, положить результат), ROOT (снять результат и внести в ответ).
// ------------------------------------------------------------

fn csgReset() {
  s_top = 0;
  for (var i = 0; i < STACK_MAX; i = i + 1) { s_cnt[i] = 0; }
}

fn csgPushLeaf(pid : u32, ro : vec3f, rd : vec3f, shadow : bool, startNode : u32) {
  let base = s_top * INT_MAX;
  let kind = u32(prims[pid].m.x);
  var n : i32 = 0;
  if (kind == 1u) { n = sphereIntervals(pid, ro, rd, base, shadow); }
  else if (kind == 2u) { n = boxIntervals(pid, ro, rd, base); }
  else if (kind == 3u || kind == 4u) { n = coneIntervals(pid, ro, rd, base); }
  else if (kind == 5u) { n = planeInterval(pid, ro, rd, base); }
  else if (kind == 6u) { n = rectInterval(pid, ro, rd, base); }
  else if (kind == 7u) { n = meshLeaf(pid, ro, rd, base, shadow, startNode); }
  s_cnt[s_top] = n;
  s_top = s_top + 1;
}

fn csgCombine(op : u32) {
  let sB = s_top - 1;
  let sA = s_top - 2;
  let baseA = sA * INT_MAX;
  let baseB = sB * INT_MAX;
  let cntA = s_cnt[sA];
  let cntB = s_cnt[sB];

  var aT0 : array<f32, INT_MAX>;
  var aT1 : array<f32, INT_MAX>;
  var aN0 : array<vec3f, INT_MAX>;
  var aN1 : array<vec3f, INT_MAX>;
  var aAl : array<vec4f, INT_MAX>;
  var bT0 : array<f32, INT_MAX>;
  var bT1 : array<f32, INT_MAX>;
  var bN0 : array<vec3f, INT_MAX>;
  var bN1 : array<vec3f, INT_MAX>;
  var bAl : array<vec4f, INT_MAX>;
  var rT0 : array<f32, INT_MAX>;
  var rT1 : array<f32, INT_MAX>;
  var rN0 : array<vec3f, INT_MAX>;
  var rN1 : array<vec3f, INT_MAX>;
  var rAl : array<vec4f, INT_MAX>;
  var rn : i32 = 0;

  var k : i32;
  for (k = 0; k < cntA; k = k + 1) {
    let i = baseA + k;
    aT0[k] = s_t0[i]; aT1[k] = s_t1[i];
    aN0[k] = s_n0[i]; aN1[k] = s_n1[i]; aAl[k] = s_al[i];
  }
  for (k = 0; k < cntB; k = k + 1) {
    let i = baseB + k;
    bT0[k] = s_t0[i]; bT1[k] = s_t1[i];
    bN0[k] = s_n0[i]; bN1[k] = s_n1[i]; bAl[k] = s_al[i];
  }

  if (op == OP_UNION) {
    // слияние отсортированных списков с объединением перекрытий
    var gT0 : array<f32, 8>;
    var gT1 : array<f32, 8>;
    var gN0 : array<vec3f, 8>;
    var gN1 : array<vec3f, 8>;
    var gAl : array<vec4f, 8>;
    var gn : i32 = 0;
    var i = 0;
    var j = 0;
    while (i < cntA || j < cntB) {
      if (j >= cntB || (i < cntA && aT0[i] <= bT0[j])) {
        gT0[gn] = aT0[i]; gT1[gn] = aT1[i];
        gN0[gn] = aN0[i]; gN1[gn] = aN1[i]; gAl[gn] = aAl[i];
        i = i + 1;
      } else {
        gT0[gn] = bT0[j]; gT1[gn] = bT1[j];
        gN0[gn] = bN0[j]; gN1[gn] = bN1[j]; gAl[gn] = bAl[j];
        j = j + 1;
      }
      gn = gn + 1;
    }
    var k2 = 0;
    while (k2 < gn && rn < INT_MAX) {
      let t0 = gT0[k2];
      var t1 = gT1[k2];
      let n0 = gN0[k2];
      var n1 = gN1[k2];
      let al = gAl[k2];
      var kk = k2 + 1;
      while (kk < gn && gT0[kk] <= t1 + 1e-6) {
        if (gT1[kk] > t1) { t1 = gT1[kk]; n1 = gN1[kk]; }
        kk = kk + 1;
      }
      rT0[rn] = t0; rT1[rn] = t1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al;
      rn = rn + 1;
      k2 = kk;
    }
  } else if (op == OP_INTER) {
    for (var i = 0; i < cntA && rn < INT_MAX; i = i + 1) {
      for (var j = 0; j < cntB && rn < INT_MAX; j = j + 1) {
        let t0 = max(aT0[i], bT0[j]);
        let t1 = min(aT1[i], bT1[j]);
        if (t0 < t1 - 1e-6) {
          var n0 = bN0[j];
          var al = bAl[j];
          if (aT0[i] >= bT0[j]) { n0 = aN0[i]; al = aAl[i]; }
          var n1 = bN1[j];
          if (aT1[i] <= bT1[j]) { n1 = aN1[i]; }
          rT0[rn] = t0; rT1[rn] = t1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al;
          rn = rn + 1;
        }
      }
    }
  } else {
    // вычитание A − B
    for (var i = 0; i < cntA && rn < INT_MAX; i = i + 1) {
      var seg0 = aT0[i];
      let seg1 = aT1[i];
      var n0 = aN0[i];
      let n1 = aN1[i];
      var al = aAl[i];
      for (var j = 0; j < cntB; j = j + 1) {
        let b0 = bT0[j];
        let b1 = bT1[j];
        if (b1 <= seg0 + 1e-6) { continue; }
        if (b0 >= seg1 - 1e-6) { break; }
        if (b0 > seg0 + 1e-6) {
          if (rn < INT_MAX) {
            rT0[rn] = seg0; rT1[rn] = b0; rN0[rn] = n0; rN1[rn] = -bN0[j]; rAl[rn] = al;
            rn = rn + 1;
          }
        }
        if (b1 < seg1 - 1e-6) {
          seg0 = b1;
          n0 = -bN1[j];
          al = bAl[j];
        } else {
          seg0 = seg1;
          break;
        }
      }
      if (seg1 > seg0 + 1e-6 && rn < INT_MAX) {
        rT0[rn] = seg0; rT1[rn] = seg1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al;
        rn = rn + 1;
      }
    }
  }

  for (k = 0; k < rn; k = k + 1) {
    let i = baseA + k;
    s_t0[i] = rT0[k]; s_t1[i] = rT1[k];
    s_n0[i] = rN0[k]; s_n1[i] = rN1[k]; s_al[i] = rAl[k];
  }
  s_cnt[sA] = rn;
  s_top = sA + 1;
}

// ближайшая видимая грань среди интервалов верхнего списка (для цвета)
fn csgFoldHit(best : Hit, ro : vec3f, rd : vec3f) -> Hit {
  var b = best;
  let s = s_top - 1;
  if (s >= 0) {
    let base = s * INT_MAX;
    let cnt = s_cnt[s];
    for (var k = 0; k < cnt; k = k + 1) {
      let i = base + k;
      let al = s_al[i];
      let ds = al.w;
      let t0 = s_t0[i];
      if (t0 > T_EPS && t0 < b.t && (ds > 0.5 || dot(s_n0[i], rd) < -1e-4)) {
        b = Hit(t0, s_n0[i], al.rgb);
      }
      let t1 = s_t1[i];
      if (t1 > T_EPS && t1 < b.t && (ds > 0.5 || dot(s_n1[i], rd) < -1e-4)) {
        b = Hit(t1, s_n1[i], al.rgb);
      }
    }
  }
  s_top = s_top - 1;
  return b;
}

// есть ли тело на пути к солнцу (для тени)
fn csgBlocked(rd : vec3f) -> bool {
  var blocked = false;
  let s = s_top - 1;
  if (s >= 0) {
    let base = s * INT_MAX;
    let cnt = s_cnt[s];
    for (var k = 0; k < cnt; k = k + 1) {
      let i = base + k;
      let t0 = s_t0[i];
      let t1 = s_t1[i];
      let thick = t1 - t0;
      // Тень от «толстого» тела. Совсем тонкие отрезки — это либо лист
      // (плоскость/прямоугольник), либо касание на силуэте: касание
      // тени не даёт, но из-за ошибки округления такие пиксели то попадали в тень,
      // то нет — тень на силуэте получалась пунктирной. Поэтому тело должно быть толще 5 мм.
      if (thick > 5e-3) {
        if (t1 > T_EPS) { blocked = true; }
      } else if (thick <= 0.0) {
        if (t0 > T_EPS && (s_al[i].w > 0.5 || dot(s_n0[i], rd) < -1e-4)) {
          blocked = true;
        }
      }
    }
  }
  s_top = s_top - 1;
  return blocked;
}

// ------------------------------------------------------------
// ТРАССИРОВКА СЦЕНЫ: обход дерева коробок
// Узел проверяется по коробке один раз; дети ставятся в стек только если луч попал.
// В узле считаются его объекты (программа булевых операций + прямые сетки),
// а если коробка мельче регулятора на экране — вместо содержимого отдаётся сама
// коробка (тот же цвет, та же глубина): издалека это тот же пиксель за меньшую цену.
//
// Пол в дереве не лежит: плита 200×200 м раздула бы корневую коробку на весь горизонт
// (и вместе с ней — начало координат сцены и отладочные коробки). Он всегда последний
// примитив в буфере, и каждый луч проверяет его сам — это одна проверка коробки.
// ------------------------------------------------------------

// Глубина стека обхода — уровень дерева, а не число детей (стек кадров (next, end),
// см. traceScene). Дерево само по себе не глубже MAX_DEPTH = 8 (+ вложенные узлы сетки).
const TREE_STACK_MAX : u32 = 24u;

// объекты узла: программа CSG (листья и булевы операции, ROOT — слияние в best)
fn runProgram(base : u32, count : u32, ro : vec3f, rd : vec3f, bestIn : Hit) -> Hit {
  var best = bestIn;
  csgReset();
  for (var ip = 0u; ip < count; ip = ip + 1u) {
    let at = (base + ip) * 2u;
    let op = csg[at];
    if (op == OP_LEAF) { csgPushLeaf(csg[at + 1u], ro, rd, false, 0u); }
    else if (op == OP_ROOT) { best = csgFoldHit(best, ro, rd); }
    else { csgCombine(op); }
  }
  return best;
}

// объекты узла для тени: та же программа, но выход на первом препятствии
fn runProgramShadow(base : u32, count : u32, ro : vec3f, rd : vec3f) -> bool {
  csgReset();
  for (var ip = 0u; ip < count; ip = ip + 1u) {
    let at = (base + ip) * 2u;
    let op = csg[at];
    if (op == OP_LEAF) { csgPushLeaf(csg[at + 1u], ro, rd, true, 0u); }
    else if (op == OP_ROOT) { if (csgBlocked(rd)) { return true; } }
    else { csgCombine(op); }
  }
  return false;
}

// прямые сетки узла: сетка + узел BVH, с которого начинать обход.
// ro приходит в системе СЦЕНЫ, а геометрия модели — в системе своего узла-начала
// (третье число в паре): поэтому луч переводится в неё отдельно для каждого входа.
fn runDirect(base : u32, count : u32, ro : vec3f, rd : vec3f, bestIn : Hit) -> Hit {
  var best = bestIn;
  for (var k = 0u; k < count; k = k + 1u) {
    let e = nodeObjs[base + k];
    let rol = ro - nodeOrigin(e.z);
    csgReset();
    csgPushLeaf(e.x, rol, rd, false, e.y);
    best = csgFoldHit(best, rol, rd);
  }
  return best;
}

fn runDirectShadow(base : u32, count : u32, ro : vec3f, rd : vec3f) -> bool {
  for (var k = 0u; k < count; k = k + 1u) {
    let e = nodeObjs[base + k];
    let rol = ro - nodeOrigin(e.z);
    csgReset();
    csgPushLeaf(e.x, rol, rd, true, e.y);
    if (csgBlocked(rd)) { return true; }
  }
  return false;
}

fn traceScene(ro : vec3f, rd : vec3f, k : f32) -> Hit {
  var best = miss();
  if (P.counts.x == 0u) { return best; }      // сцена пуста — тел нет
  // Стек — не узлы, а КАДРЫ «где мы среди детей»: (следующий, конец). Один кадр на
  // уровень дерева, а не по записи на каждого ребёнка, поэтому хватает 24 мест вместо 128
  // и переполнение больше ничего не теряет: дети узла лежат подряд, и обход идёт по
  // диапазону. Приватная память кадра — главное, что платит каждый пиксель на телефоне.
  var sNext : array<u32, TREE_STACK_MAX>;
  var sEnd : array<u32, TREE_STACK_MAX>;
  var sp = 0u;
  sNext[0] = 0u; sEnd[0] = 1u; sp = 1u;     // первый кадр — сам корень (узел 0)
  loop {
    if (sp == 0u) { break; }
    let top = sp - 1u;
    if (sNext[top] >= sEnd[top]) { sp = top; continue; }   // этот уровень кончился
    let ni = sNext[top];
    sNext[top] = ni + 1u;
    // луч в системе узла: коробка проверяется от начала координат этой коробки
    let rol = ro - nodeOrigin(ni);
    let bb = boxEnter(rol, rd, vec3f(0.0, 0.0, 0.0), nodeSize(ni));
    if (!boxPass(bb)) { continue; }
    if (bb.x > best.t) { continue; }            // за ближайшим попаданием смотреть не надо
    // упрощение на расстоянии: коробка мельче регулятора — дальше не ищем.
    // Корень не упрощается никогда: это не тело, а вся сцена.
    if (ni != 0u && nodePixels(ni, bb.x, k) <= P.lod.x) {
      let t = max(bb.x, 0.0);
      if (t < best.t) {
        best = Hit(t, boxFaceNormal(rol + rd * t, nodeMin(ni), nodeMax(ni)), nodeColor(ni));
      }
      continue;
    }
    let aux = nodeAux[ni * 2u];
    if (aux.w > 0u) { best = runProgram(aux.z, aux.w, rol, rd, best); }
    let aux2 = nodeAux[ni * 2u + 1u];
    if (aux2.y > 0u) { best = runDirect(aux2.x, aux2.y, ro, rd, best); }
    let cc = aux.y;
    if (cc > 0u && sp < TREE_STACK_MAX) {
      sNext[sp] = aux.x;
      sEnd[sp] = aux.x + cc;
      sp = sp + 1u;
    }
  }
  // пол — фон сцены: в дереве его нет (см. шапку раздела), проверяется всегда
  if (P.counts.x > 0u) {
    csgReset();
    csgPushLeaf(P.counts.x - 1u, ro, rd, false, 0u);
    best = csgFoldHit(best, ro, rd);
  }
  return best;
}

// жёсткая тень: 0 — между точкой и солнцем есть тело, 1 — свет проходит.
// Идём тем же деревом: мелкая коробка на пути считается препятствием целиком.
fn shadowScene(ro : vec3f, rd : vec3f, k : f32) -> f32 {
  let o = ro + rd * 1e-3;   // чуть отодвинулись от своей же поверхности
  if (P.counts.x == 0u) { return 1.0; }
  // тот же обход кадрами, что и у видимого луча (см. traceScene)
  var sNext : array<u32, TREE_STACK_MAX>;
  var sEnd : array<u32, TREE_STACK_MAX>;
  var sp = 0u;
  sNext[0] = 0u; sEnd[0] = 1u; sp = 1u;
  loop {
    if (sp == 0u) { break; }
    let top = sp - 1u;
    if (sNext[top] >= sEnd[top]) { sp = top; continue; }
    let ni = sNext[top];
    sNext[top] = ni + 1u;
    let rol = o - nodeOrigin(ni);
    let bb = boxEnter(rol, rd, vec3f(0.0, 0.0, 0.0), nodeSize(ni));
    if (!boxPass(bb)) { continue; }
    if (ni != 0u && nodePixels(ni, bb.x, k) <= P.lod.y) {
      if (bb.y > 1e-3) { return 0.0; }
      continue;
    }
    let aux = nodeAux[ni * 2u];
    if (aux.w > 0u && runProgramShadow(aux.z, aux.w, rol, rd)) { return 0.0; }
    let aux2 = nodeAux[ni * 2u + 1u];
    if (aux2.y > 0u && runDirectShadow(aux2.x, aux2.y, o, rd)) { return 0.0; }
    let cc = aux.y;
    if (cc > 0u && sp < TREE_STACK_MAX) {
      sNext[sp] = aux.x;
      sEnd[sp] = aux.x + cc;
      sp = sp + 1u;
    }
  }
  // пол тоже даёт тень (в дереве его нет — см. шапку раздела)
  if (P.counts.x > 0u) {
    csgReset();
    csgPushLeaf(P.counts.x - 1u, o, rd, true, 0u);
    if (csgBlocked(rd)) { return 0.0; }
  }
  return 1.0;
}
