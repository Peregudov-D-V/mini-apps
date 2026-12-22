// v2_aa.wgsl — СГЛАЖИВАНИЕ КРАЁВ ФИГУР перед сборкой кадра (anti-aliasing).
//
// Зачем: кадр движения мельче экрана (масштаб < 1), пиксель сетки луча — один
// на пиксель текстуры, край тела — ступенька в один пиксель, которую сборка
// растягивает на экран. Лесенка видна тем сильнее, чем мельче кадр.
//
// Как: проход НЕ смотрит на цвет при поиске края — только на геометрию, которую
// уже несут карты v2: расстояние (facesZ) и нормаль (normalTex). Поэтому
// трогаются ТОЛЬКО пиксели на краях фигур (силуэт или излом), а блики, текстуры
// и градиенты света внутри поверхности остаются как были (поиск кромки по
// яркости мылил весь кадр).
//
// Для пикселя на краю считается ДОЛЯ его площади, занятая своей поверхностью
// (coverage, 0…1), и цвет смешивается с цветом соседа «за краем»:
//   • ИЗЛОМ (нормали двух граней разошлись, глубина общая): край — линия
//     пересечения двух плоскостей. Расстояние до плоскости соседа
//     s = dot(P − Pc, nc) меняется вдоль нашей грани линейно; его наклон на
//     пиксель |∇s| даёт расстояние до кромки в пикселях: доля = clamp(d + 0.5).
//     Это точная подпиксельная доля для пары плоскостей (рёбра кубов, грани
//     конусов, стык тела с полом).
//   • СИЛУЭТ (сосед — небо или другое тело): у гладкой поверхности у самого
//     силуэта r = dot(луч, нормаль) стремится к нулю как корень из расстояния
//     до края: r ≈ −k·√d. Значит d = |r| / (2·|∇r|) — расстояние до силуэта в
//     пикселях, доля = clamp(d + 0.5). Нормаль здесь и даёт кривизну контура
//     (шар, конус, цилиндр, торец), по одной глубине край не найти.
//   • ПЛОСКАЯ ГРАНЬ НА СИЛУЭТЕ (у плоскости ∇r = 0): запасной путь — по числу
//     соседей «не тот слой» (грубая доля 0.78 / 0.56 / 0.34).
//
// Смешивание (rgb, a) линейное, а сборка считает rgb + небо·a: смесь пикселя
// тела и пикселя неба (0, 1) даёт ровно ту долю тела и неба, что подпиксельная
// выборка по площади.
//
// Вход:  facesTex  — грани (rgb — освещённый цвет, a — маска неба);
//        distTex   — расстояния граней (r32float, −1 — небо);
//        normalTex — нормали поверхностей (rgba16float, xyz в системе сцены);
//        P         — камера и размер кадра (лучи через центры пикселей).
// Выход: сглаженный слой граней (формат холста).

//#include params.wgsl
//#include common.wgsl

@group(0) @binding(0) var facesTex : texture_2d<f32>;
@group(0) @binding(1) var distTex : texture_2d<f32>;
@group(0) @binding(2) var normalTex : texture_2d<f32>;
@group(0) @binding(3) var<uniform> P : Params;

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var o : VSOut;
  o.clip = vec4f(xy, 0.0, 1.0);
  o.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return o;
}

// пиксель: цвет+маска, расстояние, нормаль, луч и точка поверхности
struct Pix {
  c : vec4f,
  z : f32,
  n : vec3f,
  rd : vec3f,
  pos : vec3f,
};

fn loadPix(q : vec2i, last : vec2i, size : vec2f) -> Pix {
  let p = clamp(q, vec2i(0, 0), last);
  let c = textureLoad(facesTex, p, 0);
  let z = textureLoad(distTex, p, 0).x;
  let n = textureLoad(normalTex, p, 0).xyz;
  let uv = (vec2f(p) + 0.5) / size;
  let rd = camRay(uv, size.x / size.y);
  let pos = P.camPos.xyz + rd * max(z, 0.0);
  return Pix(c, z, n, rd, pos);
}

// единичная нормаль или ноль (у неба и пустых пикселей нормали нет)
fn unitN(n : vec3f) -> vec3f {
  let l = length(n);
  if (l < 0.25) { return vec3f(0.0); }
  return n / l;
}

// Что за краем у данного соседа:
//   0 — тот же поверхностный слой (та же нормаль, точка в касательной плоскости);
//   1 — небо (луча нет);
//   2 — другое тело / дальше: нормаль похожа, но точка не в нашей плоскости;
//   3 — излом: нормаль соседа разошлась с нашей.
// Допуск «в плоскости» — два пикселя: у гладких поверхностей соседняя точка
// тем ближе к касательной плоскости, чем больше радиус, а у чужой грани или
// тела она заметно дальше.
fn edgeKind(q : Pix, nc : vec3f, pc : vec3f, tol : f32) -> i32 {
  if (q.z < 0.0) { return 1; }
  let qn = unitN(q.n);
  let d = dot(qn, nc);
  if (d < 0.8) { return 3; }
  if (abs(dot(q.pos - pc, nc)) > tol) { return 2; }
  return 0;
}

@fragment
fn fs_main(v : VSOut) -> @location(0) vec4f {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let dims = vec2i(textureDimensions(facesTex));
  let last = dims - vec2i(1, 1);
  let p = clamp(vec2i(v.clip.xy), vec2i(0, 0), last);

  let cp = loadPix(p, last, size);
  if (cp.z < 0.0) { return cp.c; }              // небо: край сглаживает пиксель тела
  let np = unitN(cp.n);
  if (dot(np, np) < 0.5) { return cp.c; }       // нормали нет — край не определить

  let qE = loadPix(p + vec2i(1, 0), last, size);
  let qW = loadPix(p + vec2i(-1, 0), last, size);
  let qN = loadPix(p + vec2i(0, -1), last, size);
  let qS = loadPix(p + vec2i(0, 1), last, size);

  // размер пикселя в метрах на глубине центра; допуск «в плоскости» — 2 пикселя
  let tol = 2.0 * max(cp.z, 0.05) * (2.0 * P.frame.x / size.y);

  let kE = edgeKind(qE, np, cp.pos, tol);
  let kW = edgeKind(qW, np, cp.pos, tol);
  let kN = edgeKind(qN, np, cp.pos, tol);
  let kS = edgeKind(qS, np, cp.pos, tol);
  let eSame = kE == 0;
  let wSame = kW == 0;
  let nSame = kN == 0;
  let sSame = kS == 0;

  let kOther = select(0, 1, eSame) + select(0, 1, wSame) +
    select(0, 1, nSame) + select(0, 1, sSame);

  // 1) все четыре соседа — тот же слой: пиксель внутри поверхности, не тронут
  if (kOther == 0) { return cp.c; }

  // 2) что за краем: небо (приоритет), тело за краем или излом
  let hasSky = kE == 1 || kW == 1 || kN == 1 || kS == 1;
  var qSky : Pix = qE;
  if (kW == 1) { qSky = qW; } else if (kN == 1) { qSky = qN; } else if (kS == 1) { qSky = qS; }

  // тело за краем — самое дальнее из «других слоёв»
  var hasBody = false;
  var qBody : Pix = qE;
  if (kE == 2) { hasBody = true; qBody = qE; }
  if (kW == 2 && (!hasBody || qW.z > qBody.z)) { hasBody = true; qBody = qW; }
  if (kN == 2 && (!hasBody || qN.z > qBody.z)) { hasBody = true; qBody = qN; }
  if (kS == 2 && (!hasBody || qS.z > qBody.z)) { hasBody = true; qBody = qS; }

  // излом — сосед с самой сильной разницей нормали (минимальный dot)
  var hasCrease = false;
  var qCrease : Pix = qE;
  var bestDot = 1.0e9;
  if (kE == 3) { hasCrease = true; qCrease = qE; bestDot = dot(unitN(qE.n), np); }
  if (kW == 3) {
    let dd = dot(unitN(qW.n), np);
    if (!hasCrease || dd < bestDot) { hasCrease = true; qCrease = qW; bestDot = dd; }
  }
  if (kN == 3) {
    let dd = dot(unitN(qN.n), np);
    if (!hasCrease || dd < bestDot) { hasCrease = true; qCrease = qN; bestDot = dd; }
  }
  if (kS == 3) {
    let dd = dot(unitN(qS.n), np);
    if (!hasCrease || dd < bestDot) { hasCrease = true; qCrease = qS; bestDot = dd; }
  }

  // 3) СИЛУЭТ гладкой поверхности: у самого края r = dot(луч, нормаль) → 0 как
  //    корень из расстояния до края: |r| = k·√d. У соседа того же слоя через
  //    один пиксель |r1| = k·√(d+1), откуда d = 1 / ((|r1|/|r|)² − 1) — точно и
  //    без производных (у плоскости |r| не меняется — этот путь не сработает).
  var aSil = 1.0;
  var silCurved = false;
  if (hasSky || hasBody) {
    let rC = abs(dot(cp.rd, np));
    var sumD = 0.0;
    var nD = 0.0;
    if (eSame) {
      let rr = abs(dot(qE.rd, unitN(qE.n)));
      if (rr > rC * 1.02) {
        let q = rr / rC;
        let d = 1.0 / (q * q - 1.0);
        if (d < 4.0) { sumD += d; nD += 1.0; }
      }
    }
    if (wSame) {
      let rr = abs(dot(qW.rd, unitN(qW.n)));
      if (rr > rC * 1.02) {
        let q = rr / rC;
        let d = 1.0 / (q * q - 1.0);
        if (d < 4.0) { sumD += d; nD += 1.0; }
      }
    }
    if (nSame) {
      let rr = abs(dot(qN.rd, unitN(qN.n)));
      if (rr > rC * 1.02) {
        let q = rr / rC;
        let d = 1.0 / (q * q - 1.0);
        if (d < 4.0) { sumD += d; nD += 1.0; }
      }
    }
    if (sSame) {
      let rr = abs(dot(qS.rd, unitN(qS.n)));
      if (rr > rC * 1.02) {
        let q = rr / rC;
        let d = 1.0 / (q * q - 1.0);
        if (d < 4.0) { sumD += d; nD += 1.0; }
      }
    }
    if (nD > 0.0) {
      aSil = clamp(sumD / nD + 0.5, 0.0, 1.0);
      silCurved = true;
    }
  }
  if (silCurved) {
    if (aSil < 0.999) {
      var qOut : Pix = qBody;
      if (hasSky) { qOut = qSky; }
      return cp.c * aSil + qOut.c * (1.0 - aSil);
    }
    return cp.c;
  }

  // 4) ИЗЛОМ: доля своей грани по расстоянию до линии пересечения плоскостей
  if (hasCrease) {
    let qn = unitN(qCrease.n);
    let sC = dot(cp.pos - qCrease.pos, qn);
    var sE = sC; var sW = sC; var sN = sC; var sS = sC;
    if (eSame) { sE = dot(qE.pos - qCrease.pos, qn); }
    if (wSame) { sW = dot(qW.pos - qCrease.pos, qn); }
    if (nSame) { sN = dot(qN.pos - qCrease.pos, qn); }
    if (sSame) { sS = dot(qS.pos - qCrease.pos, qn); }
    var gx = 0.0;
    if (eSame && wSame) { gx = (sE - sW) * 0.5; }
    else if (eSame) { gx = sE - sC; }
    else if (wSame) { gx = sC - sW; }
    var gy = 0.0;
    if (nSame && sSame) { gy = (sS - sN) * 0.5; }
    else if (sSame) { gy = sS - sC; }
    else if (nSame) { gy = sC - sN; }
    let gl = length(vec2f(gx, gy));               // метры на пиксель
    if (gl > 1e-6) {
      let d = abs(sC) / gl;                       // пикселей до кромки
      let a = clamp(d + 0.5, 0.0, 1.0);           // доля своей грани
      if (a < 0.999) {
        return cp.c * a + qCrease.c * (1.0 - a);
      }
    }
    return cp.c;
  }

  // 5) ПЛОСКАЯ ГРАНЬ НА СИЛУЭТЕ: градиента r нет — грубая доля по числу
  //    соседей за краем (небо или другое тело); смешиваем мягко, чтобы
  //    не съесть саму грань у тонких рёбер
  if (hasSky || hasBody) {
    let kOut = select(0, 1, kE == 1 || kE == 2) + select(0, 1, kW == 1 || kW == 2) +
      select(0, 1, kN == 1 || kN == 2) + select(0, 1, kS == 1 || kS == 2);
    let a = clamp(1.0 - 0.18 * f32(kOut), 0.4, 1.0);
    if (a < 0.999) {
      var qOut : Pix = qBody;
      if (hasSky) { qOut = qSky; }
      return cp.c * a + qOut.c * (1.0 - a);
    }
  }

  return cp.c;
}
