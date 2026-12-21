// wire_box.wgsl — КОРОБКИ: коробки дерева сцены и отладочная сетка BVH модели.
//
// Компонент прохода рёбер (ср. wire_round.wgsl — закруглённые линии, wire_poly.wgsl —
// полигоны, wire_merge.wgsl — сборка). Считает только коробки:
//   • коробки дерева сцены (рубильник wireBoxes, бит 2 counts.w) — верхние уровни
//     (до BOX_EDGE_DEPTH_MAX) и не больше maxBox штук; вид узла — по цвету:
//     корень тёплый и толще, коробка в коробках — голубая, с примитивами — зелёная,
//     смешанная — сиреневая. Луч мимо коробки — рёбер не видно;
//   • отладочная сетка BVH модели (рубильник wireModelBvh, бит 4 counts.w) —
//     коробки собственного дерева модели в системе мира, через её поворот и
//     масштаб (запись вида WIRE_MODEL = 5 в буфере каркасов).
//
// Пишет в СВОИ текстуры: цвет × покрытие + маска неба (a = 1 − покрытие) и
// расстояние до линии (r32float, −1 — линии нет). Отсечение по граням — по буферу
// расстояний граней (binding 8); флаг «линии сквозь тела» (бит 6 counts.w) его
// игнорирует, без граней (бит 0 снят) он не читается.
//
// Рубильники: бит 2 — коробки дерева, бит 4 — сетка BVH модели, бит 5 — без отсева
// по размеру, бит 6 — без теста глубины.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include wires.wgsl

// буфер расстояний из прохода граней (r32float): −1 — здесь небо
@group(0) @binding(8) var distTex : texture_2d<f32>;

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

// Покрытие пикселя коробками BVH моделей из буфера каркасов (вид WIRE_MODEL = 5).
fn bvhOverlay(ro : vec3f, rd : vec3f, tMax : f32, k : f32, pxScale : f32, count : u32,
              maxBox : u32) -> WireLine {
  var limit = tMax;
  if (tMax < 1e8) { limit = tMax + tMax * k * 1.5; }
  var bestA = 0.0;
  var bestC = vec3f(0.0);
  var bestT = -1.0;
  if (!wireModelOn()) { return WireLine(bestC, bestA, -1.0); }
  let cull = !wireCullOff();
  let minPx = max(P.lod.z, 0.0);

  for (var i = 0u; i < count; i = i + 1u) {
    let rec = i * 6u;
    let w0 = wires[rec + 0u];
    if (!(w0.x > 4.5)) { continue; }              // только модели (WIRE_MODEL = 5)
    let w1 = wires[rec + 1u];
    let cw = wires[rec + 5u];
    let halfPx = max(w0.y * pxScale, 1.0) * 0.5;
    // луч переводится в систему узла, в которой записано смещение экземпляра
    let rol = ro - vec3f(w1.y, w1.z, w1.w);
    let pid = u32(w1.x);
    let mb = modelBvhLines(pid, rol, rd, halfPx, k, limit, maxBox, select(0.0, minPx, cull));
    if (mb.cov > bestA && mb.t < limit) {
      bestA = mb.cov;
      bestC = mb.col;
      bestT = mb.t;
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

@fragment
fn fs_main(v : VSOut) -> WireOut {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let uv = v.uv;
  let aspect = size.x / size.y;
  let rd = camRay(uv, aspect);
  let kpx = 2.0 * P.frame.x / size.y;

  // каркасы тел — в мире, коробки дерева — в системе сцены (их начала от начала сцены)
  let ro = P.camPos.xyz;
  let roW = ro + P.origin.xyz;

  let flags = P.counts.w;
  var tMax = 1e8;
  if ((flags & 64u) == 0u && (flags & 1u) != 0u) {
    let d = textureLoad(distTex, vec2i(v.clip.xy), 0).x;
    if (d >= 0.0) { tMax = d; }
  }

  var cov = 0.0;
  var col = vec3f(0.0);
  var t = -1.0;

  // 1) коробки BVH моделей из буфера каркасов (вид WIRE_MODEL = 5)
  if (P.counts.z > 0u && wireModelOn()) {
    let bx = bvhOverlay(roW, rd, tMax, kpx, P.mask.w, P.counts.z, u32(P.lod.w));
    cov = bx.cov; col = bx.col; t = bx.t;
  }

  // 2) рёбра коробок дерева сцены
  if (wireBoxesOn()) {
    let be = nodeEdgesOverlay(ro, rd, tMax, kpx, P.mask.w, u32(P.extra.z), u32(P.lod.w));
    if (be.cov > cov) { cov = be.cov; col = be.col; t = be.t; }
  }

  let c = clamp(cov, 0.0, 1.0);
  // цвет предумножен на покрытие, a — маска неба слоя рёбер: 1 − покрытие
  return WireOut(vec4f(col * c, 1.0 - c), select(-1.0, t, c > 0.0));
}
