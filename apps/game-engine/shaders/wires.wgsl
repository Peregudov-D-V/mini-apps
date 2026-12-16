// wires.wgsl — ОТЛАДОЧНЫЕ ЛИНИИ: рёбра тел и коробок дерева.
//
// Здесь только геометрия линий: «какое покрытие даёт эта линия в этом пикселе».
// Рисует их отдельный проход — shaders/wire.wgsl (свой пайплайн, свой буфер глубины
// из прохода граней). Считает каркас сферы по-прежнему проход граней: сфера уже
// проверена там, и её кольца достаются бесплатно (см. sphereOutline).
//
// Подключается ПОСЛЕ params.wgsl (нужен P) и data.wgsl (Prim, буферы, дерево).
//
// Линия — это отрезок в мире, но на экране у неё всегда одна толщина в пикселях:
// на расстоянии t пиксель — это k·t метров (k = 2·tan(угол/2) / высота кадра), поэтому
// и порог расстояния растёт вместе с t. Пиксель попадает в линию, если его центр ближе
// к отрезку, чем половина толщины; у края покрытие частичное — так выходит сглаживание
// без MSAA. Свет, нормали и тени к линиям не относятся.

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

// ---------------- окружности (каркас сферы, цилиндра, конуса) ----------------

// Расстояние от луча до окружности — минимум по t функции (ρ(t) − R)² + z²,
// где ρ и z — координаты точки луча вдоль двух осей кольца и вдоль его нормали.
// Шаги Ньютона с шагом не больше двух радиусов; на каждом шаге запоминается
// лучшее значение — без этого на касательных лучах Ньютон улетал и не успевал
// вернуться, и дуга получалась пунктиром (проверено на 2160 лучах:
// ошибка упала с 2.3 px до 0.02 px, промахов ноль).
fn ringNear(ro : vec3f, rd : vec3f, c : vec3f, u : vec3f, v : vec3f, n : vec3f,
            R : f32, t0 : f32, steps : i32) -> vec2f {
  let dx = dot(rd, u);
  let dy = dot(rd, v);
  let dz = dot(rd, n);
  let jump = 2.0 * R;
  var t = max(t0, 0.0);
  var bestF = 1e30;
  var bestT = t;
  for (var i = 0; i < steps; i = i + 1) {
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
// steps — сколько шагов разрешено: у мелкого тела хватает двух-трёх.
fn ringCover(ro : vec3f, rd : vec3f, c : vec3f, u : vec3f, v : vec3f, n : vec3f, R : f32,
             halfPx : f32, k : f32, steps : i32) -> vec2f {
  let tc = dot(c - ro, rd);
  var bestD2 = 1e30;
  var bestT = tc;
  let a = ringNear(ro, rd, c, u, v, n, R, tc, steps);
  if (a.x < bestD2) { bestD2 = a.x; bestT = a.y; }
  let dn = dot(rd, n);
  if (abs(dn) > 1e-6) {
    let tp = dot(c - ro, n) / dn;
    if (tp > 0.0) {
      let b = ringNear(ro, rd, c, u, v, n, R, tp, steps);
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
      let c1 = ringNear(ro, rd, c, u, v, n, R, tq, steps);
      if (c1.x < bestD2) { bestD2 = c1.x; bestT = c1.y; }
    }
    let tr = (-B2 - root) / A2;
    if (tr > 0.0) {
      let c2 = ringNear(ro, rd, c, u, v, n, R, tr, steps);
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

// Сфера: точки касания лежат на окружности с центром c − v·R²/|v|² (v = c − глаз)
// и радиусом R·√(1 − R²/|v|²). Это ровно та самая «обводка» — большой круг,
// наклонённый к глазу ровно настолько, чтобы касаться лучей.
fn sphereSilhouette(ro : vec3f, rd : vec3f, c : vec3f, R : f32, halfPx : f32, k : f32,
                    steps : i32) -> vec2f {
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
  return ringCover(ro, rd, cs, uu, vv, n, rs, halfPx, k, steps);
}

// Обводка сферы считается в том же проходе, что и сама сфера (sphereIntervals),
// а не в цикле буфера каркасов: поэтому лимит буфера (WIRE_MAX) к сферам
// не относится — в «кубе сфер» обводка есть у всех тел, сколько бы их ни было.
// Цена при этом растёт от числа тел, как и сам счёт сфер, а не от размера буфера.
// Готовое покрытие кладётся в эти переменные вызова, проход граней ложит его на кадр.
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
// поиск касательной окружности (sphereSilhouette — несколько шагов Ньютона)
// запускается только там, а сам тест стоит пару умножений.
fn sphereOutline(p : Prim, ro : vec3f, rd : vec3f, c : vec3f, R : f32, b : f32, cc : f32) {
  // рёбра могут быть выключены переключателем в интерфейсе (бит 1 в counts.w)
  if ((P.counts.w & 2u) == 0u) { return; }
  if (cc > 0.0 && b > 0.0) { return; }          // сфера целиком за спиной
  let tc = max(-b, 0.0);
  let px = max(p.e.z * P.mask.w, 1.0);          // толщина в пикселях кадра, не тоньше одного
  let halfPx = px * 0.5;
  let k = 2.0 * P.frame.x / max(P.resolution.y, 1.0);   // мир на пиксель кадра при t = 1
  // обводка: только у самого края (дешёвая отсечка), кольца — везде на диске
  let band = 2.0 * R * (halfPx + 0.5) * k * tc * 2.0 + 1e-4;
  if (abs(b * b - cc) <= band) {
    let q = sphereSilhouette(ro, rd, c, R, halfPx, k, 6);
    if (q.x > wireCov) {
      wireCov = q.x;
      wireT = q.y;
      wireCol = p.f.rgb;
    }
  }
  sphereRings(p, ro, rd, c, R, b, cc, halfPx, k);
}

// Рёбра модели (тип 2 — «объект с моделью внутри»): треугольники читаются из
// общего буфера моделей по индексам вершин, луч переводится в систему модели, как
// в primitives.wgsl → modelLeaf. Направление в модели нормируется, поэтому параметр t —
// в модельных единицах, а «мир на пиксель» k тот же: глубина наружу отдаётся
// умноженной на масштаб экземпляра (t * scl). Обход дерева с отсевом по коробкам,
// расширенным на толщину линии: пиксель мимо коробки не может задеть рёбер внутри неё.
fn modelWire(pid : u32, roG : vec3f, rdG : vec3f, halfPx : f32, k : f32, limit : f32,
             minPx : f32) -> vec2f {
  let p = prims[pid];
  let mid = primModel(p);
  if (mid == NO_MODEL) { return vec2f(0.0, 0.0); }
  if (modelTris(mid) == 0u) { return vec2f(0.0, 0.0); }
  let vBase = modelVBase(mid);
  let triBase = modelTriBase(mid);
  let nodeBase = modelNodeBase(mid);

  let scl = max(p.a.w, 1e-6);
  let rel = roG - p.a.xyz;
  let ro = vec3f(dot(p.b.xyz, rel), dot(p.c.xyz, rel), dot(p.d.xyz, rel)) / scl;
  var rd = vec3f(dot(p.b.xyz, rdG), dot(p.c.xyz, rdG), dot(p.d.xyz, rdG));
  let rl = length(rd);
  if (rl < 1e-12) { return vec2f(0.0, 0.0); }
  rd = rd / rl;
  let limitM = limit / scl;

  let n0 = modelNodeLo(nodeBase, 0u);
  let n1 = modelNodeHi(nodeBase, 0u);
  let bmin = bitcast<vec3f>(n0.xyz);
  let bmax = bitcast<vec3f>(n1.xyz);
  let radBox = length(bmax - bmin) * 0.5;
  let tc = max(dot(-ro, rd), 0.0);
  // отсев по экранному размеру: модель мельче minPx пикселей — рёбер не различить
  // (размер в пикселях = 2·radBox / (t_local·k), масштаб сокращается)
  if (minPx > 0.0 && 2.0 * radBox < minPx * k * tc) { return vec2f(0.0, 0.0); }
  let grow = halfPx * k * (tc + radBox) * 2.0 + 1e-4;
  let rootBox = boxEnter(ro, rd, bmin - grow, bmax + grow);
  if (rootBox.y < max(rootBox.x, 0.0) || rootBox.x > limitM) { return vec2f(0.0, 0.0); }

  var bestA = 0.0;
  var bestT = 1e9;
  var stack : array<u32, 32>;
  stack[0] = 0u;
  var sp = 1;

  loop {
    if (sp == 0) { break; }
    sp = sp - 1;
    let ni = stack[sp];
    let lo = modelNodeLo(nodeBase, ni);
    let hi = modelNodeHi(nodeBase, ni);
    if (modelLeafNode(lo)) {
      // лист: треугольники подряд, три ребра на каждый
      let start = lo.w & 0x7fffffffu;
      let cnt = hi.w;
      for (var j = 0u; j < cnt; j = j + 1u) {
        let ti = modelTri(triBase, start + j);
        let A = modelVertPos(vBase, ti.x);
        let B = modelVertPos(vBase, ti.y);
        let C = modelVertPos(vBase, ti.z);
        let ab = lineCover(ro, rd, A, B, halfPx, k);
        if (ab.x > bestA && ab.y < limitM) { bestA = ab.x; bestT = ab.y; }
        let bc = lineCover(ro, rd, B, C, halfPx, k);
        if (bc.x > bestA && bc.y < limitM) { bestA = bc.x; bestT = bc.y; }
        let ca = lineCover(ro, rd, C, A, halfPx, k);
        if (ca.x > bestA && ca.y < limitM) { bestA = ca.x; bestT = ca.y; }
      }
    } else {
      let left = lo.w;
      let right = hi.w;
      let l0 = modelNodeLo(nodeBase, left);
      let l1 = modelNodeHi(nodeBase, left);
      let r0 = modelNodeLo(nodeBase, right);
      let r1 = modelNodeHi(nodeBase, right);
      let lb = boxEnter(ro, rd, bitcast<vec3f>(l0.xyz) - grow, bitcast<vec3f>(l1.xyz) + grow);
      let rb = boxEnter(ro, rd, bitcast<vec3f>(r0.xyz) - grow, bitcast<vec3f>(r1.xyz) + grow);
      let okL = lb.y >= max(lb.x, 0.0) && lb.x < limitM;
      let okR = rb.y >= max(rb.x, 0.0) && rb.x < limitM;
      if (okL && sp < 31) { stack[sp] = left; sp = sp + 1; }
      if (okR && sp < 31) { stack[sp] = right; sp = sp + 1; }
    }
  }

  if (bestA <= 0.0) { return vec2f(0.0, 0.0); }
  return vec2f(bestA, bestT * scl);
}

// Итог отладочной сетки BVH модели: покрытие, глубина (в мире) и цвет линии.
struct BvhLine {
  cov : f32,
  t : f32,
  col : vec3f,
}

// Отдельный режим отладки «BVH модели» (counts.w бит 4): коробки собственного
// дерева модели в системе мира — через её поворот и масштаб. Корень дерева — это и
// есть куб объекта. У больших моделей узлов десятки тысяч, поэтому показывается
// выборка: каждый step-й узел, не больше maxBox штук (ползунок «коробок дерева»).
// Цвет: корень тёплый, остальные — голубые; цвет линий постоянный, не от тела.
fn modelBvhLines(pid : u32, roG : vec3f, rdG : vec3f, halfPx : f32, k : f32, limit : f32,
                 maxBox : u32, minPx : f32) -> BvhLine {
  var out = BvhLine(0.0, -1.0, vec3f(0.0));
  let p = prims[pid];
  let mid = primModel(p);
  if (mid == NO_MODEL) { return out; }
  let nCount = modelNodes(mid);
  if (nCount == 0u) { return out; }
  let nodeBase = modelNodeBase(mid);

  let scl = max(p.a.w, 1e-6);
  let rel = roG - p.a.xyz;
  let ro = vec3f(dot(p.b.xyz, rel), dot(p.c.xyz, rel), dot(p.d.xyz, rel)) / scl;
  var rd = vec3f(dot(p.b.xyz, rdG), dot(p.c.xyz, rdG), dot(p.d.xyz, rdG));
  let rl = length(rd);
  if (rl < 1e-12) { return out; }
  rd = rd / rl;
  let limitM = limit / scl;

  var edge : array<vec2i, 12> = array<vec2i, 12>(
    vec2i(0, 1), vec2i(2, 3), vec2i(4, 5), vec2i(6, 7),
    vec2i(0, 2), vec2i(1, 3), vec2i(4, 6), vec2i(5, 7),
    vec2i(0, 4), vec2i(1, 5), vec2i(2, 6), vec2i(3, 7));

  let want = max(maxBox, 1u);
  let step = max(1u, nCount / want);
  for (var i = 0u; i < nCount; i = i + step) {
    let lo = modelNodeLo(nodeBase, i);
    let hi = modelNodeHi(nodeBase, i);
    let mn = bitcast<vec3f>(lo.xyz);
    let mx = bitcast<vec3f>(hi.xyz);
    let c = (mn + mx) * 0.5;
    let h = (mx - mn) * 0.5;
    let tc = max(dot(c - ro, rd), 0.0);
    let grow = vec3f(halfPx * k * tc * 2.0 + 1e-4);
    let bb = boxEnter(ro, rd, mn - grow, mx + grow);
    if (bb.y < max(bb.x, 0.0) || bb.x > limitM) { continue; }
    if (minPx > 0.0 && i != 0u && 2.0 * length(h) < minPx * k * tc) { continue; }

    var cor : array<vec3f, 8>;
    for (var j = 0; j < 8; j = j + 1) {
      let sx = f32(j & 1) * 2.0 - 1.0;
      let sy = f32((j >> 1) & 1) * 2.0 - 1.0;
      let sz = f32((j >> 2) & 1) * 2.0 - 1.0;
      cor[j] = c + vec3f(h.x * sx, h.y * sy, h.z * sz);
    }
    let col = select(vec3f(0.35, 0.80, 1.00), vec3f(1.00, 0.78, 0.25), i == 0u);
    for (var e = 0; e < 12; e = e + 1) {
      let cov = lineCover(ro, rd, cor[edge[e].x], cor[edge[e].y], halfPx, k);
      if (cov.x > out.cov && cov.y < limitM) {
        out = BvhLine(cov.x, cov.y, col);
      }
    }
  }
  if (out.cov > 0.0) { out.t = out.t * scl; }
  return out;
}

// ЗАПИСЬ КАРКАСА: 6 vec4 (24 float), раскладка — js/gfx/renderer.js → addWire
//   w0 = (вид: 1 куб, 3 цилиндр/конус, 4 прямоугольник, 5 модель (рёбра и BVH),
//          толщина в пикселях экрана, 0 — резерв, попросило ли тело рёбра 0/1)
//   w1 = (центр.xyz, радиус) | у модели: (номер примитива, начало узла в мире)
//   w2 = (ось X.xyz, полуразмер по X)      у прямоугольника — (u.xyz, полуширина)
//   w3 = (ось Y.xyz, полуразмер по Y)      у прямоугольника — (v.xyz, полувысота)
//   w4 = (ось Z.xyz, полуразмер по Z)
//   w5 = (цвет.rgb, верхний радиус — у конуса 0)
const WIRE_BOX : f32 = 1.0;
const WIRE_TUBE : f32 = 3.0;
const WIRE_RECT : f32 = 4.0;
const WIRE_MODEL : f32 = 5.0;

// Разбор рубильников линий (counts.w): бит 1 — каркас примитивов, бит 3 — рёбра модели,
// бит 4 — отладочная сетка BVH модели, бит 5 — не отсекать по экранному размеру,
// бит 6 — не тестировать глубину.
fn wirePrimsOn() -> bool { return (P.counts.w & 2u) != 0u; }
fn wireMeshOn() -> bool { return (P.counts.w & 8u) != 0u; }
fn wireModelOn() -> bool { return (P.counts.w & 16u) != 0u; }
fn wireBoxesOn() -> bool { return (P.counts.w & 4u) != 0u; }
fn wireCullOff() -> bool { return (P.counts.w & 32u) != 0u; }

// Итог прохода линий в пикселе: цвет, покрытие и расстояние до линии (t луча).
// Расстояние нужно для собственного z-буфера прохода рёбер: по нему сборка
// решает, лежит ли линия перед гранью или тело её закрывает (shaders/blit.wgsl).
struct WireLine {
  col : vec3f,
  cov : f32,
  t   : f32,       // −1 — линии нет
}

// Покрытие пикселя всеми каркасами тел из буфера (counts.z записей).
// limit — до какой глубины линию ещё видно: за найденной поверностью её не считают.
fn wireOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32, count : u32) -> WireLine {
  // Допуск в полтора пикселя: ребро куба с гранями лежит ровно на его поверхности,
  // и строгий тест глубины отбросил бы все рёбра. Дальние рёбра отсекаются сами.
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);
  var bestT = -1.0;
  let cull = !wireCullOff();
  let minPx = max(P.lod.z, 0.0);          // «мельче этого — не рисуем», пиксели экрана
  let wantPrims = wirePrimsOn();
  let wantMesh = wireMeshOn();
  let wantModel = wireModelOn();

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
    // каждая группа рубильников отвечает за свои виды тел
    if (kind < 4.5) { if (!wantPrims) { continue; } }
    else { if (!wantMesh && !wantModel) { continue; } }   // 5 — модель (рёбра и BVH)
    // толщина в пикселях кадра: задана в экранных, но не тоньше одного пикселя кадра
    let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
    let tc = max(dot(c - ro, rd), 0.0);

    if (kind < 1.5) {
      // ---------------- куб: 12 рёбер ----------------
      let X = ax.xyz;
      let Y = ay.xyz;
      let Z = cross(X, Y);
      let h = vec3f(ax.w, ay.w, az.w);
      // отсев по экранному размеру: тело мельче minPx пикселей поперёк — рёбер не видно
      if (cull && 2.0 * max(h.x, max(h.y, h.z)) < minPx * k * tc) { continue; }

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
          bestT = cov.y;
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
      if (cull && 2.0 * max(Rmax, hz) < minPx * k * tc) { continue; }
      let far = sqrt(hz * hz + Rmax * Rmax) + halfPx * k * tc * 2.0 + 1e-4;
      let oc = ro - c;
      let b = dot(oc, rd);
      let cc = dot(oc, oc) - far * far;
      if (b * b - cc < 0.0 || (cc > 0.0 && b > 0.0)) { continue; }

      // шагов Ньютона тем меньше, чем мельче кольцо: на экране в десяток пикселей
      // кольцу хватает трёх шагов, и это втрое дешевле (половина цены каркаса конуса)
      let radPx = Rmax / max(k * tc, 1e-6);
      var steps = 8;
      if (radPx < 8.0) { steps = 3; } else if (radPx < 40.0) { steps = 5; }
      let cA = c - Zax * hz;
      let cB = c + Zax * hz;
      var cov = 0.0;
      var tt = 1e9;
      if (rA > 1e-4) {
        let q = ringCover(ro, rd, cA, X, Y, Zax, rA, halfPx, k, steps);
        cov = q.x;
        tt = q.y;
      }
      if (rB > 1e-4) {
        let q = ringCover(ro, rd, cB, X, Y, Zax, rB, halfPx, k, steps);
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
        bestT = tt;
      }
    } else if (kind < 4.5) {
      // ---------------- прямоугольник: четыре ребра ----------------
      // Плоское тело: его край и есть эти четыре отрезка, отдельной обводки не нужно.
      let U = ax.xyz;
      let V = ay.xyz;
      let Rg = length(U * ax.w + V * ay.w);
      if (cull && 2.0 * Rg < minPx * k * tc) { continue; }
      let rg = Rg + halfPx * k * tc * 2.0 + 1e-4;
      let oc = ro - c;
      let b = dot(oc, rd);
      let cc = dot(oc, oc) - rg * rg;
      if (b * b - cc < 0.0 || (cc > 0.0 && b > 0.0)) { continue; }
      if (tc - rg > limit) { continue; }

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
        bestT = tt;
      }
    } else {
      // ---------------- модель: рёбра треугольников и/или сетка BVH ----------------
      // луч переводится в систему узла, в которой записано смещение экземпляра
      let rol = ro - vec3f(w1.y, w1.z, w1.w);
      let pid = u32(w1.x);
      if (wantMesh) {
        let mw = modelWire(pid, rol, rd, halfPx, k, limit, select(0.0, minPx, cull));
        if (mw.x > bestA && mw.y < limit) {
          bestA = mw.x;
          bestC = cw.rgb;
          bestT = mw.y;
        }
      }
      if (wantModel) {
        let mb = modelBvhLines(pid, rol, rd, halfPx, k, limit, u32(P.lod.w), select(0.0, minPx, cull));
        if (mb.cov > bestA && mb.t < limit) {
          bestA = mb.cov;
          bestC = mb.col;
          bestT = mb.t;
        }
      }
    }
  }
  return WireLine(bestC, bestA, select(-1.0, bestT, bestA > 0.0));
}

// ------------------------------------------------------------
// РЁБРА КОРОБОК ДЕРЕВА (рубильник «коробки дерева», counts.w бит 2)
// Рисуются так же, как рёбра тел: линии постоянной толщины в пикселях поверх
// готового цвета кадра, со сравнением по глубине. Вид узла — по цвету:
//   корень (вся сцена) — тёплый и толще, коробка в коробках — голубая,
//   коробка с примитивами — зелёная, смешанная — сиреневая.
// Луч мимо коробки — рёбер не видно, и они не считаются вовсе.
// Рисуются только верхние уровни (глубина до BOX_EDGE_DEPTH_MAX) и не больше
// maxBox коробок: при тысячах узлов все разом и не различить. Предел берётся
// из значений кадра (P.lod.w) — его двигает ползунок в отладочном разделе.
// ------------------------------------------------------------

const BOX_EDGE_DEPTH_MAX : f32 = 6.0;

fn nodeEdgesOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32,
                    count : u32, maxBox : u32) -> WireLine {
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);
  var bestT = -1.0;
  let cull = !wireCullOff();
  let minPx = max(P.lod.z, 0.0);

  // углы нумеруются битами знаков (x — 1, y — 2, z — 4), рёбра — пары углов
  var edge : array<vec2i, 12> = array<vec2i, 12>(
    vec2i(0, 1), vec2i(2, 3), vec2i(4, 5), vec2i(6, 7),
    vec2i(0, 2), vec2i(1, 3), vec2i(4, 6), vec2i(5, 7),
    vec2i(0, 4), vec2i(1, 5), vec2i(2, 6), vec2i(3, 7));

  let n = min(count, maxBox);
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
    // отсев по экранному размеру: коробка мельче minPx пикселей — её рёбер не видно
    if (cull && !isRoot && nodePixels(i, max(bb.x, 0.0), k) < minPx) { continue; }

    var cor : array<vec3f, 8>;
    for (var j = 0; j < 8; j = j + 1) {
      let sx = f32(j & 1) * 2.0 - 1.0;
      let sy = f32((j >> 1) & 1) * 2.0 - 1.0;
      let sz = f32((j >> 2) & 1) * 2.0 - 1.0;
      cor[j] = c + vec3f(h.x * sx, h.y * sy, h.z * sz);
    }

    var col = vec3f(0.30, 0.85, 1.00);                   // в коробке — коробки
    if (kind == 2u) { col = vec3f(0.40, 1.00, 0.55); }   // в коробке — примитивы
    if (kind == 3u) { col = vec3f(0.72, 0.60, 1.00); }   // и то, и другое
    if (isRoot) { col = vec3f(1.00, 0.78, 0.25); }
    for (var e = 0; e < 12; e = e + 1) {
      let cov = lineCover(rol, rd, cor[edge[e].x], cor[edge[e].y], halfPx, k);
      if (cov.x > bestA && cov.y < limit) {
        bestA = cov.x;
        bestC = col;
        bestT = cov.y;
      }
    }
  }
  return WireLine(bestC, bestA, select(-1.0, bestT, bestA > 0.0));
}
