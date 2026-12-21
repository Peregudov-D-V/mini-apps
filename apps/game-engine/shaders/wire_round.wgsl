// wire_round.wgsl — ЗАКРУГЛЁННЫЕ ЛИНИИ: кольца и обводки сфер, тела вращения.
//
// Компонент прохода рёбер (ср. wire_poly.wgsl — полигоны, wire_box.wgsl — коробки,
// wire_merge.wgsl — сборка). Считает только закруглённые линии:
//   • сферы — три больших круга (кольца) и силуэт (обводка) аналитически, по
//     примитивам сцены (в буфере каркасов сфер нет — см. js/gfx/renderer.js → addWire);
//     поэтому каркас сферы один и тот же при любом числе тел;
//   • цилиндры и конусы — два кольца, четыре образующие и две силуэтные образующие
//     (обводка) из буфера каркасов (вид WIRE_TUBE = 3).
//
// Пишет в СВОИ текстуры: цвет × покрытие + маска неба (a = 1 − покрытие) и
// расстояние до линии (r32float, −1 — линии нет). Отсечение по граням — по буферу
// расстояний граней (binding 8); флаг «линии сквозь тела» (бит 6 counts.w) его
// игнорирует, без граней (бит 0 снят) он не читается.
//
// Рубильники: бит 1 — каркас примитивов (этот компонент запускает js/scene/pack.js),
// бит 5 — без отсева по размеру, бит 6 — без теста глубины.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include wires.wgsl

// буфер расстояний из прохода граней (r32float): −1 — здесь небо
@group(0) @binding(8) var distTex : texture_2d<f32>;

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

// Готовое покрытие линии (цвет, покрытие, расстояние) кладётся в эти переменные
// вызова — их читают обводка и кольца сферы.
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
  if (!wirePrimsOn()) { return; }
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

// Покрытие пикселя всеми закруглёнными линиями из буфера каркасов: тела вращения
// (вид WIRE_TUBE = 3) — два кольца, четыре образующие и две силуэтные образующие.
// Порядок разбора тот же, что был в общем шейдере рёбер: записи буфера по порядку,
// побеждает запись с лучшим покрытием.
fn roundOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32, count : u32) -> WireLine {
  // Допуск в полтора пикселя: ребро куба с гранями лежит ровно на его поверхности,
  // и строгий тест глубины отбросил бы все рёбра. Дальние рёбра отсекаются сами.
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);
  var bestT = -1.0;
  if (!wirePrimsOn()) { return WireLine(bestC, bestA, -1.0); }
  let cull = !wireCullOff();
  let minPx = max(P.lod.z, 0.0);          // «мельче этого — не рисуем», пиксели экрана

  for (var i = 0u; i < count; i = i + 1u) {
    let rec = i * 6u;
    let w0 = wires[rec + 0u];
    let kind = w0.x;
    if (!(kind > 1.5 && kind < 3.5)) { continue; }   // только цилиндры и конусы
    let w1 = wires[rec + 1u];
    let ax = wires[rec + 2u];
    let ay = wires[rec + 3u];
    let az = wires[rec + 4u];
    let cw = wires[rec + 5u];

    let c = w1.xyz;
    // толщина в пикселях кадра: задана в экранных, но не тоньше одного пикселя кадра
    let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
    let tc = max(dot(c - ro, rd), 0.0);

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
  }
  return WireLine(bestC, bestA, select(-1.0, bestT, bestA > 0.0));
}

@fragment
fn fs_main(v : VSOut) -> WireOut {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let uv = v.uv;
  let aspect = size.x / size.y;
  let rd = camRay(uv, aspect);
  let kpx = 2.0 * P.frame.x / size.y;

  // луч граней живёт в системе сцены, каркасы тел — в мире (их точки мировые)
  let ro = P.camPos.xyz;
  let roW = ro + P.origin.xyz;

  // предел поиска — до первой поверхности: всё, что дальше, закрыто и не считается.
  // Бит 6 снимает этот предел («линии сквозь тела»); без граней (бит 0 снят)
  // буфер расстояний не писался — тоже без предела.
  let flags = P.counts.w;
  var tMax = 1e8;
  if ((flags & 64u) == 0u && (flags & 1u) != 0u) {
    let d = textureLoad(distTex, vec2i(v.clip.xy), 0).x;
    if (d >= 0.0) { tMax = d; }
  }

  var cov = 0.0;
  var col = vec3f(0.0);
  var t = -1.0;

  // 1) тела вращения из буфера каркасов (кольца, образующие, силуэт)
  if (P.counts.z > 0u) {
    let w = roundOverlay(roW, rd, tMax, kpx, P.mask.w, P.counts.z);
    cov = w.cov; col = w.col; t = w.t;
  }

  // 2) сферы: кольца и обводка считаются аналитически, по примитивам сцены
  //    (в буфере каркасов сфер нет — см. js/gfx/renderer.js → addWire).
  //    Предел по глубине тот же, что у буфера каркасов: с допуском в полтора пикселя.
  if (wirePrimsOn()) {
    var limit = tMax;
    if (tMax < 1e8) { limit = tMax + tMax * kpx * 1.5; }
    let nprim = P.counts.x;
    for (var pid = 0u; pid < nprim; pid = pid + 1u) {
      let p = prims[pid];
      if (u32(p.m.x) != 1u) { continue; }          // только сферы
      let c = p.a.xyz;
      let R = p.a.w;
      if (R <= 1e-5) { continue; }
      let oc = ro - c;
      let b = dot(oc, rd);
      let cc = dot(oc, oc) - R * R;
      if (cc > 0.0 && b > 0.0) { continue; }       // сфера целиком за спиной
      wireCov = 0.0; wireT = 0.0; wireCol = vec3f(0.0);
      sphereOutline(p, ro, rd, c, R, b, cc);
      if (wireCov > cov && wireT < limit) {
        cov = wireCov; col = wireCol; t = wireT;
      }
    }
  }

  let c = clamp(cov, 0.0, 1.0);
  // цвет предумножен на покрытие, a — маска неба слоя рёбер: 1 − покрытие
  return WireOut(vec4f(col * c, 1.0 - c), select(-1.0, t, c > 0.0));
}
