// v2_aa.wgsl — СГЛАЖИВАНИЕ КРАЁВ перед сборкой кадра (anti-aliasing).
//
// Зачем: кадр движения считается в разрешении меньше экрана (масштаб < 1, когда
// авто-масштаб экономит время), и пиксель сетки луча — один на пиксель текстуры.
// Край тела — это ступенька в один пиксель, которую сборка растягивает на экран:
// лесенка видна тем сильнее, чем мельче кадр. Этот проход смягчает такие края
// ДО сборки (blit.wgsl → fs_present), пока ступенька ещё в один пиксель.
//
// Метод — смешивание вдоль кромки (как FXAA): в окне 3×3 ищется направление
// градиента «яркости», затем вдоль кромки (перпендикулярно градиенту) берутся
// выборки в доли пикселя и смешиваются. Где кромки нет — пиксель не тронут.
//
// «Яркость» здесь не только цветовая:
//   • цвет (0.299/0.587/0.114) — обычная кромка света и тени;
//   • маска неба (a) — кромка тела и неба: в этом слое у неба rgb = 0, и без
//     маски контраст тела с небом зависел бы от яркости неба, которого тут нет;
//   • логарифм расстояния — кромка двух одинаково окрашенных тел на разной
//     глубине: буфер facesZ уже есть, и он для этого точнее цвета.
// Смешивание (rgb, a) линейное, а сборка считает base = rgb + небо·a: значит,
// смешанный пиксель даёт ровно ту же долю тела и неба, что подпиксельная
// выборка по покрытию. Формат выхода тот же, что у faces.
//
// Вход:  srcTex  — грани (rgb — освещённый цвет, a — маска неба), фильтруемая;
//        distTex — расстояния граней (r32float, −1 — небо), читается по пикселю;
//        samp    — линейный сэмплер (смешивание в долях пикселя).
// Выход: сглаженный слой граней (формат холста).

@group(0) @binding(0) var srcTex : texture_2d<f32>;
@group(0) @binding(1) var distTex : texture_2d<f32>;
@group(0) @binding(2) var samp : sampler;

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

// texel по пикселю с зажимом у края текстуры (кадр — без повторов)
fn texelAt(t : texture_2d<f32>, p : vec2i, last : vec2i) -> vec4f {
  return textureLoad(t, clamp(p, vec2i(0, 0), last), 0);
}

// цвет + маска неба: у неба rgb = 0, маска = 1, поэтому маска весит столько же,
// сколько средняя освещённость (0.35)
fn colLuma(c : vec4f) -> f32 {
  return dot(c.rgb, vec3f(0.299, 0.587, 0.114)) + 0.35 * c.a;
}

// расстояние: логарифм не даёт дальним телам потерять контраст (1/z сжал бы
// конец сцены в одну яркость), небо — 0
fn distLuma(z : f32) -> f32 {
  return select(0.25 * min(log(1.0 + z), 4.0), 0.0, z < 0.0);
}

@fragment
fn fs_main(v : VSOut) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(srcTex));
  let last = dims - vec2i(1, 1);
  let p = clamp(vec2i(v.clip.xy), vec2i(0, 0), last);

  // центр и четыре соседа
  let cM = texelAt(srcTex, p, last);
  let cN = texelAt(srcTex, p + vec2i(0, -1), last);
  let cS = texelAt(srcTex, p + vec2i(0, 1), last);
  let cW = texelAt(srcTex, p + vec2i(-1, 0), last);
  let cE = texelAt(srcTex, p + vec2i(1, 0), last);

  let lcM = colLuma(cM);
  let lcN = colLuma(cN);
  let lcS = colLuma(cS);
  let lcW = colLuma(cW);
  let lcE = colLuma(cE);
  let lcMin = min(lcM, min(min(lcN, lcS), min(lcW, lcE)));
  let lcMax = max(lcM, max(max(lcN, lcS), max(lcW, lcE)));

  let ldM = distLuma(texelAt(distTex, p, last).x);
  let ldN = distLuma(texelAt(distTex, p + vec2i(0, -1), last).x);
  let ldS = distLuma(texelAt(distTex, p + vec2i(0, 1), last).x);
  let ldW = distLuma(texelAt(distTex, p + vec2i(-1, 0), last).x);
  let ldE = distLuma(texelAt(distTex, p + vec2i(1, 0), last).x);
  let ldMin = min(ldM, min(min(ldN, ldS), min(ldW, ldE)));
  let ldMax = max(ldM, max(max(ldN, ldS), max(ldW, ldE)));

  // кромки нет ни по цвету, ни по расстоянию — пиксель как есть
  let colEdge = (lcMax - lcMin) >= max(0.031, 0.125 * lcMax);
  let distEdge = (ldMax - ldMin) >= 0.06;
  if (!colEdge && !distEdge) {
    return cM;
  }

  // полная «яркость» (цвет + расстояние) у диагоналей: по ней — направление кромки
  let dNW = colLuma(texelAt(srcTex, p + vec2i(-1, -1), last)) +
    distLuma(texelAt(distTex, p + vec2i(-1, -1), last).x);
  let dNE = colLuma(texelAt(srcTex, p + vec2i(1, -1), last)) +
    distLuma(texelAt(distTex, p + vec2i(1, -1), last).x);
  let dSW = colLuma(texelAt(srcTex, p + vec2i(-1, 1), last)) +
    distLuma(texelAt(distTex, p + vec2i(-1, 1), last).x);
  let dSE = colLuma(texelAt(srcTex, p + vec2i(1, 1), last)) +
    distLuma(texelAt(distTex, p + vec2i(1, 1), last).x);

  // градиент яркости, повёрнутый на 90° — вдоль кромки
  var dir = vec2f(-((dNW + dNE) - (dSW + dSE)), ((dNW + dSW) - (dNE + dSE)));
  let reduce = max((dNW + dNE + dSW + dSE) * 0.03125, 0.0078125);
  let rcp = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
  dir = clamp(dir * rcp, vec2f(-8.0, -8.0), vec2f(8.0, 8.0));
  let step = dir / vec2f(dims);          // шаг в uv (доли пикселя)

  // две оценки: короткая (шаг ±1/6 пикселя вдоль кромки) и длинная (±1/2)
  let sA = 0.5 * (textureSampleLevel(srcTex, samp, v.uv + step * (-1.0 / 6.0), 0.0) +
                  textureSampleLevel(srcTex, samp, v.uv + step * (1.0 / 6.0), 0.0));
  let sB = 0.5 * sA + 0.25 * (textureSampleLevel(srcTex, samp, v.uv - step * 0.5, 0.0) +
                              textureSampleLevel(srcTex, samp, v.uv + step * 0.5, 0.0));

  // длинная оценка вышла за пределы яркости окна — это размыло бы деталь,
  // берём короткую (у неё шаг меньше пикселя и она не выходит за кромку)
  let lb = colLuma(sB);
  if (lb < lcMin || lb > lcMax) {
    return sA;
  }
  return sB;
}
