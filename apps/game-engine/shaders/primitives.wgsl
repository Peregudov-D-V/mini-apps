// primitives.wgsl — примитивы сцены: раскладка буфера, пересечения, нормали,
// булевы операции (CSG) над твёрдыми телами и поверхности (плоскость,
// прямоугольник) как отдельные листы.
//
// Раскладка буфера (заполняет js/scene/pack.js → GE.packScene): один примитив = 8 vec4 = 32 float = 128 Б.
//   m : vec4f   x = вид (1 сфера, 2 куб, 3 конус, 4 цилиндр, 5 плоскость, 6 прямоугольник;
//                       0 — у типа «с моделью» форма не нужна),
//               y = вывернуть (0/1), z = двусторонний (0/1),
//               w = упакованные байты (биты u32): matId | modelId << 8 | type << 16
//   a..f : vec4f — геометрия вида (см. ниже)
//   g : vec4f   rgb = цвет, a = флаг видимости граней (у прямоугольника и модели)
//
// Типы объектов (байт из m.w, см. shaders/data.wgsl):
//   0 — обычный примитив (цветное тело); 1 — невидимый (проход граней его полностью
//       игнорирует, виден только в режиме рёбер); 2 — объект с моделью внутри (куб + BVH);
//   3..254 — резерв под будущие типы со своим проходом; 255 — нет/неизвестно.
//   Тип решает, чем занят примитив; вид (m.x) нужен только обычному типу.
//
// Геометрия по видам:
//   сфера:    a = (центр.xyz, r)
//   куб:      a = (центр.xyz, 0), b = (полуразмеры.xyz, 0), c = базис X, d = базис Y (Z = X × Y)
//             e = (грани 0/1, рёбра 0/1, толщина линий в пикселях, 0), f = (цвет рёбер.rgb, 0)
//   конус:    a = (A.xyz, rA), b = (B.xyz, rB), c = (n1.xyz, d1), d = (n2.xyz, d2)  — две наклонные режущие плоскости
//   цилиндр:  то же, что конус (rA = rB = r)
//   плоскость:a = (точка.xyz, 0), b = (нормаль.xyz, 0), e.x = радиус (0 — бесконечная)
//   прямоуг.: a = (центр.xyz, 0), b = (базис U.xyz, 0), c = (базис V.xyz, 0), d = (полуW, полуH, 0, 0)
//   модель (тип 2): a = (позиция экземпляра относительно узла, равномерный масштаб),
//             b/c/d = оси поворота X/Y/Z экземпляра; сама модель — в общем буфере моделей
//             под своим id (modelId из m.w): вершины (позиция+нормаль), индексы uint32 и BVH.
//             Луч переводится в систему модели, поэтому поворот и масштаб ничего не
//             перестраивают; t остаётся в мировых метрах (масштаб делит ro и rd разом).
//             Модель — лист, как плоскость: булевы операции над её объёмом не считаются.
//
// Плоскости конуса/цилиндра заданы уравнением dot(n, x) + d <= 0 (внутри тела).
// Правило видимости: грань видна, только если нормаль смотрит на луч (dot(n, rd) < 0);
// глядя изнутри тело прозрачно. Флаг «вывернуть» разворачивает нормали (видим изнутри).
//
// Раскладка буферов, struct Prim, проверка коробки и дерево — в shaders/data.wgsl:
// он подключается ПЕРЕД этим файлом (общий вход проходов граней и линий).
// Отладочные линии (рёбра тел и коробок) живут в shaders/wire_*.wgsl (общее — wires.wgsl).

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
  id     : u32,     // id объекта (номер примитива; 0xFFFFFFFF — нет)
};

fn miss() -> Hit {
  return Hit(T_MISS, vec3f(0.0, 1.0, 0.0), vec3f(0.5, 0.5, 0.55), 0xFFFFFFFFu);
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
var<private> s_id : array<u32, CAP>;    // id объекта (номер примитива) у интервала
var<private> s_cnt : array<i32, STACK_MAX>;
var<private> s_top : i32;

fn setIv(base : i32, k : i32, t0 : f32, t1 : f32, n0 : vec3f, n1 : vec3f, albedo : vec4f, id : u32) {
  let i = base + k;
  s_t0[i] = t0;
  s_t1[i] = t1;
  s_n0[i] = n0;
  s_n1[i] = n1;
  s_al[i] = albedo;
  s_id[i] = id;
}

// заготовка материалов (до 255, id в m.w): материал 0 — просто цвет примитива;
// остальные пока выводят тот же цвет — таблица материалов (цвет, свойства, текстуры)
// появится отдельным буфером и подставится сюда одной функцией.
fn materialColor(m : u32, base : vec3f) -> vec3f { return base; }
fn primAlbedo(p : Prim) -> vec3f {
  let m = primMat(p);
  if (m == 0u) { return p.g.rgb; }
  return materialColor(m, p.g.rgb);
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
  // Без каркасов сфер (//#if SPHERE выключен) её нет и в программе — ни вызова, ни кода.
//#if SPHERE
  if (!shadow && r > 1e-5) { sphereOutline(p, ro, rd, c, r, b, cc); }
//#endif
  if (p.e.x < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  let inv = p.m.y;
  let alb = vec4f(primAlbedo(p), p.m.z);
  if (r <= 1e-5) { return 0; }

  let disc = b * b - cc;
  if (disc < 0.0) { return 0; }
  let s = sqrt(disc);
  let t0 = -b - s;
  let t1 = -b + s;

  var n0 = normalize(ro + rd * t0 - c);
  var n1 = normalize(ro + rd * t1 - c);
  if (inv > 0.5) { n0 = -n0; n1 = -n1; }
  setIv(base, 0, t0, t1, n0, n1, alb, pid);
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
  let alb = vec4f(primAlbedo(p), p.m.z);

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
  setIv(base, 0, tmin, tmax, n0, n1, alb, pid);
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
  let alb = vec4f(primAlbedo(p), p.m.z);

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
  setIv(base, 0, tmin, tmax, nmin, nmax, alb, pid);
  return 1;
}

// ---------------- поверхности ----------------

fn planeInterval(pid : u32, ro : vec3f, rd : vec3f, base : i32) -> i32 {
  let p = prims[pid];
  if (!facesOn()) { return 0; }
  let p0 = p.a.xyz;
  let n = p.b.xyz;
  let inv = p.m.y;
  let alb = vec4f(primAlbedo(p), p.m.z);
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
  setIv(base, 0, t, t, nn, nn, alb, pid);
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
  let alb = vec4f(primAlbedo(p), p.m.z);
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
    setIv(base, 0, t, t, nn, nn, alb, pid);
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------
// ТРЕУГОЛЬНЫЕ МОДЕЛИ (тип 2 — «объект с моделью внутри»)
// Раскладку общего буфера моделей задаёт js/scene/mesh.js: у каждой модели свой
// блок — вершины (позиция + нормаль), индексы треугольников (uint32) и узлы BVH.
// Заголовок по id модели пишет рендерер; helpers — в shaders/data.wgsl.
// Луч переводится в систему модели здесь же: вершины не пересчитываются, поэтому
// поворот и масштаб экземпляра ничего не стоят, а t остаётся в мировых метрах.
// ------------------------------------------------------------

struct TriHit {
  t : f32,
  u : f32,
  v : f32,
};

// ------------------------------------------------------------
// ДЕРЕВО КОРОБОК (AABB)
// Дерево строит процессор (js/scene/tree.js): корень — вся сцена, ниже октанты,
// объекты лежат в узлах. Шейдер только ходит по нему: луч проверяет коробку узла
// и идёт в детей только если попал. Коробки раздуты на процессоре (там же BOX_PAD):
// отсев может ошибиться только в сторону лишней работы, но не в сторону дырки в тени.
// ------------------------------------------------------------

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

// Полигональная модель (тип 2): лист дерева сцены — куб экземпляра; внутри его
// свой BVH модели (строится один раз при загрузке, js/scene/mesh.js). Обход дерева
// модели всегда с корня (узел 0); ближайшее попадание (цвет) или любое (тень).
fn modelLeaf(pid : u32, roG : vec3f, rdG : vec3f, base : i32, shadow : bool) -> i32 {
  let p = prims[pid];
  if (p.g.w < 0.5 || !facesOn()) { return 0; }   // грани выключены — остаётся каркас
  // модель рисует растеризатор (бит 10 counts.w): луч камеры её пропускает,
  // тени (shadow) по-прежнему ищут её листья в BVH
  if (!shadow && (P.counts.w & 1024u) != 0u) { return 0; }
  let mid = primModel(p);
  if (mid == NO_MODEL) { return 0; }
  if (modelTris(mid) == 0u) { return 0; }
  let vBase = modelVBase(mid);
  let triBase = modelTriBase(mid);
  let nodeBase = modelNodeBase(mid);

  // система узла -> система модели: обратный поворот (оси X/Y/Z экземпляра)
  // и деление на масштаб. ro и rd делятся одним и тем же множителем, поэтому
  // параметр t луча остаётся в мировых метрах.
  let rr = modelRay(p, roG, rdG);
  let ro = rr[0];
  let rd = rr[1];

  // корневая коробка модели — быстрая отсечка
  let r0 = modelNodeLo(nodeBase, 0u);
  let r1 = modelNodeHi(nodeBase, 0u);
  let rootBox = boxEnter(ro, rd, bitcast<vec3f>(r0.xyz), bitcast<vec3f>(r1.xyz));
  if (rootBox.y < max(rootBox.x, 0.0)) { return 0; }

  var bestT = T_MISS;
  var bestU = 0.0;
  var bestV = 0.0;
  var bestTri = 0xffffffffu;
  var stack : array<u32, 32>;
  stack[0] = 0u;   // корень BVH модели
  var sp = 1;

  loop {
    if (sp == 0) { break; }
    sp = sp - 1;
    let ni = stack[sp];
    let lo = modelNodeLo(nodeBase, ni);
    let hi = modelNodeHi(nodeBase, ni);

    if (modelLeafNode(lo)) {
      // лист: треугольники идут подряд, начало — в lo.w (без старшего бита)
      let start = lo.w & 0x7fffffffu;
      let cnt = hi.w;
      for (var k = 0u; k < cnt; k = k + 1u) {
        let ti = modelTri(triBase, start + k);
        let v0 = modelVertPos(vBase, ti.x);
        let v1 = modelVertPos(vBase, ti.y);
        let v2 = modelVertPos(vBase, ti.z);
        let h = triCoords(ro, rd, v0, v1 - v0, v2 - v0, bestT);
        if (h.t < bestT) { bestT = h.t; bestU = h.u; bestV = h.v; bestTri = start + k; }
      }
    } else {
      // ветвь: дальняя половина в стек первой, поэтому ближняя проверяется следующей
      let left = lo.w;
      let right = hi.w;
      let llo = modelNodeLo(nodeBase, left);
      let lhi = modelNodeHi(nodeBase, left);
      let rlo = modelNodeLo(nodeBase, right);
      let rhi = modelNodeHi(nodeBase, right);
      let lb = boxEnter(ro, rd, bitcast<vec3f>(llo.xyz), bitcast<vec3f>(lhi.xyz));
      let rb = boxEnter(ro, rd, bitcast<vec3f>(rlo.xyz), bitcast<vec3f>(rhi.xyz));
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
    if (shadow && bestTri != 0xffffffffu) { break; }
  }

  if (bestTri == 0xffffffffu) { return 0; }

  // нормаль по нормалям вершин треугольника (гладкое затенение)
  let ti = modelTri(triBase, bestTri);
  let w0 = 1.0 - bestU - bestV;
  var nl = modelVertNrm(vBase, ti.x) * w0 + modelVertNrm(vBase, ti.y) * bestU + modelVertNrm(vBase, ti.z) * bestV;
  if (dot(nl, nl) < 1e-12) {
    let v0 = modelVertPos(vBase, ti.x);
    nl = cross(modelVertPos(vBase, ti.y) - v0, modelVertPos(vBase, ti.z) - v0);
  }
  nl = normalize(nl);

  // нормаль обратно в систему узла: оси экземпляра и есть строки обратного поворота
  var nw = normalize(p.b.xyz * nl.x + p.c.xyz * nl.y + p.d.xyz * nl.z);
  if (p.m.y > 0.5) { nw = -nw; }
  // открытая модель: нормаль развёрнута к лучу, иначе свет пропадает на изнанке
  if (p.m.z > 0.5 && dot(nw, rdG) > 0.0) { nw = -nw; }

  setIv(base, 0, bestT, bestT, nw, nw, vec4f(primAlbedo(p), p.m.z), pid);
  return 1;
}

// ------------------------------------------------------------
// CSG-ИНТЕРПРЕТАТОР
// Программа — постфиксная запись дерева: LEAF i (положить лист), бинарные операции
// (снять два, положить результат), ROOT (снять результат и внести в ответ).
// ------------------------------------------------------------

fn csgReset() {
  s_top = 0;
  for (var i = 0; i < STACK_MAX; i = i + 1) { s_cnt[i] = 0; }
}

fn csgPushLeaf(pid : u32, ro : vec3f, rd : vec3f, shadow : bool) {
  let base = s_top * INT_MAX;
  let p = prims[pid];
  if (primDead(p)) { s_cnt[s_top] = 0; s_top = s_top + 1; return; }
  let tp = primType(p);
  var n : i32 = 0;
  if (tp == TYPE_MODEL) {
    n = modelLeaf(pid, ro, rd, base, shadow);
  } else if (tp == TYPE_NORMAL) {
    let kind = u32(p.m.x);
    if (kind == 1u) { n = sphereIntervals(pid, ro, rd, base, shadow); }
    else if (kind == 2u) { n = boxIntervals(pid, ro, rd, base); }
    else if (kind == 3u || kind == 4u) { n = coneIntervals(pid, ro, rd, base); }
    else if (kind == 5u) { n = planeInterval(pid, ro, rd, base); }
    else if (kind == 6u) { n = rectInterval(pid, ro, rd, base); }
  }
  // тип 1 (невидимый) и неизвестные типы проходу граней не видны: ни цвета,
  // ни тени, ни участия в булевых операциях — пустой список интервалов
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
  var aI : array<u32, INT_MAX>;
  var bT0 : array<f32, INT_MAX>;
  var bT1 : array<f32, INT_MAX>;
  var bN0 : array<vec3f, INT_MAX>;
  var bN1 : array<vec3f, INT_MAX>;
  var bAl : array<vec4f, INT_MAX>;
  var bI : array<u32, INT_MAX>;
  var rT0 : array<f32, INT_MAX>;
  var rT1 : array<f32, INT_MAX>;
  var rN0 : array<vec3f, INT_MAX>;
  var rN1 : array<vec3f, INT_MAX>;
  var rAl : array<vec4f, INT_MAX>;
  var rI : array<u32, INT_MAX>;
  var rn : i32 = 0;

  var k : i32;
  for (k = 0; k < cntA; k = k + 1) {
    let i = baseA + k;
    aT0[k] = s_t0[i]; aT1[k] = s_t1[i];
    aN0[k] = s_n0[i]; aN1[k] = s_n1[i]; aAl[k] = s_al[i]; aI[k] = s_id[i];
  }
  for (k = 0; k < cntB; k = k + 1) {
    let i = baseB + k;
    bT0[k] = s_t0[i]; bT1[k] = s_t1[i];
    bN0[k] = s_n0[i]; bN1[k] = s_n1[i]; bAl[k] = s_al[i]; bI[k] = s_id[i];
  }

  if (op == OP_UNION) {
    // слияние отсортированных списков с объединением перекрытий
    var gT0 : array<f32, 8>;
    var gT1 : array<f32, 8>;
    var gN0 : array<vec3f, 8>;
    var gN1 : array<vec3f, 8>;
    var gAl : array<vec4f, 8>;
    var gI : array<u32, 8>;
    var gn : i32 = 0;
    var i = 0;
    var j = 0;
    while (i < cntA || j < cntB) {
      if (j >= cntB || (i < cntA && aT0[i] <= bT0[j])) {
        gT0[gn] = aT0[i]; gT1[gn] = aT1[i];
        gN0[gn] = aN0[i]; gN1[gn] = aN1[i]; gAl[gn] = aAl[i]; gI[gn] = aI[i];
        i = i + 1;
      } else {
        gT0[gn] = bT0[j]; gT1[gn] = bT1[j];
        gN0[gn] = bN0[j]; gN1[gn] = bN1[j]; gAl[gn] = bAl[j]; gI[gn] = bI[j];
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
      rT0[rn] = t0; rT1[rn] = t1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al; rI[rn] = gI[k2];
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
          var id0 = bI[j];
          if (aT0[i] >= bT0[j]) { n0 = aN0[i]; al = aAl[i]; id0 = aI[i]; }
          var n1 = bN1[j];
          if (aT1[i] <= bT1[j]) { n1 = aN1[i]; }
          rT0[rn] = t0; rT1[rn] = t1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al; rI[rn] = id0;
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
      var id0 = aI[i];
      for (var j = 0; j < cntB; j = j + 1) {
        let b0 = bT0[j];
        let b1 = bT1[j];
        if (b1 <= seg0 + 1e-6) { continue; }
        if (b0 >= seg1 - 1e-6) { break; }
        if (b0 > seg0 + 1e-6) {
          if (rn < INT_MAX) {
            rT0[rn] = seg0; rT1[rn] = b0; rN0[rn] = n0; rN1[rn] = -bN0[j]; rAl[rn] = al; rI[rn] = id0;
            rn = rn + 1;
          }
        }
        if (b1 < seg1 - 1e-6) {
          seg0 = b1;
          n0 = -bN1[j];
          al = bAl[j];
          id0 = bI[j];
        } else {
          seg0 = seg1;
          break;
        }
      }
      if (seg1 > seg0 + 1e-6 && rn < INT_MAX) {
        rT0[rn] = seg0; rT1[rn] = seg1; rN0[rn] = n0; rN1[rn] = n1; rAl[rn] = al; rI[rn] = id0;
        rn = rn + 1;
      }
    }
  }

  for (k = 0; k < rn; k = k + 1) {
    let i = baseA + k;
    s_t0[i] = rT0[k]; s_t1[i] = rT1[k];
    s_n0[i] = rN0[k]; s_n1[i] = rN1[k]; s_al[i] = rAl[k]; s_id[i] = rI[k];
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
        b = Hit(t0, s_n0[i], al.rgb, s_id[i]);
      }
      let t1 = s_t1[i];
      if (t1 > T_EPS && t1 < b.t && (ds > 0.5 || dot(s_n1[i], rd) < -1e-4)) {
        b = Hit(t1, s_n1[i], al.rgb, s_id[i]);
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
// глубина стека обхода дерева: в v2 — {{TREE_STACK_MAX}} (уровень тира + 1),
// без подстановки — 24, как было при 8-ичном дереве
const TREE_STACK_MAX : u32 = {{TREE_STACK_MAX:24}}u;

// объекты узла: программа CSG (листья и булевы операции, ROOT — слияние в best)
fn runProgram(base : u32, count : u32, ro : vec3f, rd : vec3f, bestIn : Hit) -> Hit {
  var best = bestIn;
  csgReset();
  for (var ip = 0u; ip < count; ip = ip + 1u) {
    let at = (base + ip) * 2u;
    let op = csg[at];
    if (op == OP_LEAF) { csgPushLeaf(csg[at + 1u], ro, rd, false); }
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
    if (op == OP_LEAF) { csgPushLeaf(csg[at + 1u], ro, rd, true); }
    else if (op == OP_ROOT) { if (csgBlocked(rd)) { return true; } }
    else { csgCombine(op); }
  }
  return false;
}

// Прямых моделей в узлах больше нет: модель (тип 2) — обычный лист программы,
// её куб приходит в лист вместе с остальными примитивами.

fn traceScene(ro : vec3f, rd : vec3f, k : f32, tMax : f32) -> Hit {
  // tMax — предел поиска (расстояние до растровой поверхности, иначе T_MISS):
  // всё, что дальше, уже закрыто моделью, и ни лист, ни коробку дерева не проверяем.
  // Старший «лучший» ответ сразу равен пределу — он же и ограничивает CSG-листья.
  var best = Hit(tMax, vec3f(0.0, 1.0, 0.0), vec3f(0.5, 0.5, 0.55), 0xFFFFFFFFu);
  if (P.counts.x == 0u || tMax <= 0.0) { return miss(); }      // сцена пуста — тел нет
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
    if (nodeDead(ni)) { continue; }               // ветвь удалена целиком (1 бит)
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
        best = Hit(t, boxFaceNormal(rol + rd * t, nodeMin(ni), nodeMax(ni)), nodeColor(ni), 0xFFFFFFFEu);
      }
      continue;
    }
    let aux = nodeAux[ni * 2u];
    if (aux.w > 0u) { best = runProgram(aux.z, aux.w, rol, rd, best); }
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
    csgPushLeaf(P.counts.x - 1u, ro, rd, false);
    best = csgFoldHit(best, ro, rd);
  }
  // попадание за пределом (в т.ч. «ничего не найдено») — промах
  if (best.t >= tMax) { return miss(); }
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
    if (nodeDead(ni)) { continue; }
    let rol = o - nodeOrigin(ni);
    let bb = boxEnter(rol, rd, vec3f(0.0, 0.0, 0.0), nodeSize(ni));
    if (!boxPass(bb)) { continue; }
    if (ni != 0u && nodePixels(ni, bb.x, k) <= P.lod.y) {
      if (bb.y > 1e-3) { return 0.0; }
      continue;
    }
    let aux = nodeAux[ni * 2u];
    if (aux.w > 0u && runProgramShadow(aux.z, aux.w, rol, rd)) { return 0.0; }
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
    csgPushLeaf(P.counts.x - 1u, o, rd, true);
    if (csgBlocked(rd)) { return 0.0; }
  }
  return 1.0;
}
