// wire_poly.wgsl — ПОЛИГОНЫ: кубы, прямоугольники и рёбра сеток моделей.
//
// Компонент прохода рёбер (ср. wire_round.wgsl — закруглённые линии, wire_box.wgsl —
// коробки, wire_merge.wgsl — сборка). Считает только полигональные линии:
//   • кубы — 12 рёбер по трём осям с полуразмерами (вид WIRE_BOX = 1);
//   • прямоугольники — четыре ребра в плоскости (вид WIRE_RECT = 4);
//   • модели — рёбра треугольников по дереву BVH модели (вид WIRE_MODEL = 5,
//     рубильник wireMesh, бит 3 counts.w). Отладочная сетка BVH модели — это
//     коробки, её считает wire_box.wgsl.
//
// Пишет в СВОИ текстуры: цвет × покрытие + маска неба (a = 1 − покрытие) и
// расстояние до линии (r32float, −1 — линии нет). Отсечение по граням — по буферу
// расстояний граней (binding 8); флаг «линии сквозь тела» (бит 6 counts.w) его
// игнорирует, без граней (бит 0 снят) он не читается.
//
// Рубильники: бит 1 — каркас примитивов (кубы, прямоугольники), бит 3 — рёбра
// сетки модели, бит 5 — без отсева по размеру, бит 6 — без теста глубины.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include wires.wgsl

// буфер расстояний из прохода граней (r32float): −1 — здесь небо
@group(0) @binding(8) var distTex : texture_2d<f32>;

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
      // отсев по экранному размеру: лист мельче minPx пикселей — его рёбра не различить
      // (тот же порог edgePx, что и у тел целиком; иначе плотная модель в сотни тысяч
      // треугольников на расстоянии гоняет по сотне подпиксельных листьев на пиксель)
      if (minPx > 0.0) {
        let le = bitcast<vec3f>(hi.xyz) - bitcast<vec3f>(lo.xyz);
        let lc = (bitcast<vec3f>(lo.xyz) + bitcast<vec3f>(hi.xyz)) * 0.5;
        let lt = max(dot(lc - ro, rd), 0.0);
        if (max(le.x, max(le.y, le.z)) < minPx * k * lt) { continue; }
      }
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

// Покрытие пикселя всеми полигональными линиями из буфера каркасов: кубы,
// прямоугольники, рёбра сеток моделей. Порядок разбора тот же, что был в общем
// шейдере рёбер: записи буфера по порядку, побеждает запись с лучшим покрытием.
fn polyOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32, count : u32) -> WireLine {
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

  // углы нумеруются битами знаков (x — 1, y — 2, z — 4), рёбра — пары углов
  var edge : array<vec2i, 12> = array<vec2i, 12>(
    vec2i(0, 1), vec2i(2, 3), vec2i(4, 5), vec2i(6, 7),
    vec2i(0, 2), vec2i(1, 3), vec2i(4, 6), vec2i(5, 7),
    vec2i(0, 4), vec2i(1, 5), vec2i(2, 6), vec2i(3, 7));

  for (var i = 0u; i < count; i = i + 1u) {
    let rec = i * 6u;
    let w0 = wires[rec + 0u];
    let kind = w0.x;

    if (kind < 1.5) {
      if (!wantPrims) { continue; }
      // ---------------- куб: 12 рёбер ----------------
      let w1 = wires[rec + 1u];
      let ax = wires[rec + 2u];
      let ay = wires[rec + 3u];
      let az = wires[rec + 4u];
      let cw = wires[rec + 5u];
      let c = w1.xyz;
      // толщина в пикселях кадра: задана в экранных, но не тоньше одного пикселя кадра
      let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
      let tc = max(dot(c - ro, rd), 0.0);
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
    } else if (kind > 3.5 && kind < 4.5) {
      if (!wantPrims) { continue; }
      // ---------------- прямоугольник: четыре ребра ----------------
      // Плоское тело: его край и есть эти четыре отрезка, отдельной обводки не нужно.
      let w1 = wires[rec + 1u];
      let ax = wires[rec + 2u];
      let ay = wires[rec + 3u];
      let cw = wires[rec + 5u];
      let c = w1.xyz;
      let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
      let tc = max(dot(c - ro, rd), 0.0);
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
    } else if (kind > 4.5) {
      if (!wantMesh) { continue; }
      // ---------------- модель: рёбра треугольников ----------------
      // луч переводится в систему узла, в которой записано смещение экземпляра
      let w1 = wires[rec + 1u];
      let cw = wires[rec + 5u];
      let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
      let rol = ro - vec3f(w1.y, w1.z, w1.w);
      let pid = u32(w1.x);
      let mw = modelWire(pid, rol, rd, halfPx, k, limit, select(0.0, minPx, cull));
      if (mw.x > bestA && mw.y < limit) {
        bestA = mw.x;
        bestC = cw.rgb;
        bestT = mw.y;
      }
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

  // каркасы тел — в мире (их точки мировые), луч граней — в системе сцены
  let roW = P.camPos.xyz + P.origin.xyz;

  // предел поиска — до первой поверхности: всё, что дальше, закрыто и не считается.
  let flags = P.counts.w;
  var tMax = 1e8;
  if ((flags & 64u) == 0u && (flags & 1u) != 0u) {
    let d = textureLoad(distTex, vec2i(v.clip.xy), 0).x;
    if (d >= 0.0) { tMax = d; }
  }

  var w = WireLine(vec3f(0.0), 0.0, -1.0);
  if (P.counts.z > 0u) {
    w = polyOverlay(roW, rd, tMax, kpx, P.mask.w, P.counts.z);
  }

  let c = clamp(w.cov, 0.0, 1.0);
  // цвет предумножен на покрытие, a — маска неба слоя рёбер: 1 − покрытие
  return WireOut(vec4f(w.col * c, 1.0 - c), select(-1.0, w.t, c > 0.0));
}
