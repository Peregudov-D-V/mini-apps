// scene.wgsl — ТЕЛА СЦЕНЫ, БЕЗ НЕБА И БЕЗ ЛИНИЙ.
//
// Проход считает только поверхности: дерево коробок (примитивы, сетки) и пол.
// Небо (градиент, солнце, звёзды) живёт в shaders/sky.wgsl, отладочные линии —
// в shaders/wire.wgsl, склейка — в shaders/blit.wgsl.
//
// Проход пишет ДВЕ цели:
//   location 0 — rgb цвет поверхности, a маска неба (1 — небо, 0 — тело);
//                по этой маске небо и накладывается (shaders/blit.wgsl → fs_present);
//   location 1 — расстояние до найденной поверхности (r32float, −1 — промах).
//                Его читает проход линий: рёбра за найденной поверхностью не считаются
//                вовсе — тело их закрывает, и искать там нечего.
//
// Каркас СФЕРЫ остаётся здесь: сфера уже проверена этим лучом, и её кольца с обводкой
// достаются почти бесплатно (sphereOutline). Всё остальное — рёбра кубов, конусов,
// цилиндров, прямоугольников, сеток и коробок дерева — считает shaders/wire.wgsl.
// Рубильник сборки один: SPHERE — есть ли в программе каркас сфер.
//
// Пола здесь больше нет: земля — обычный примитив сцены (плита из js/scene/pack.js),
// его считает дерево коробок, как любое другое тело.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl

// Каркас сферы: кольца и обводка (см. shaders/wires.wgsl). Без рубильника SPHERE
// этого кода в программе нет вовсе — он всё равно занимал бы регистры на пиксель.
//#if SPHERE
//#include wires.wgsl
//#endif

//#include primitives.wgsl

// Небо отдельным проходом (shaders/sky.wgsl) уже нарисовано в свою текстуру.
// Здесь оно только ЧИТАЕТСЯ: по нему считается дымка (далёкое тело уходит в небо
// того пикселя, который за ним).
// Своих формул неба в этом шейдере нет вовсе — одна выборка на пиксель.
@group(0) @binding(8) var skyTex : texture_2d<f32>;
@group(0) @binding(9) var skySamp : sampler;

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var res : VSOut;
  res.clip = vec4f(xy, 0.0, 1.0);
  res.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return res;
}

// ------------------------------------------------------------
// 2. ОСВЕЩЕНИЕ ПОВЕРХНОСТИ
//    скайбокс-свет всегда + прямое солнце с жёсткой тенью + слабый блик.
// ------------------------------------------------------------

fn shadeSurface(n : vec3f, albedo : vec3f, rd : vec3f, sun : vec3f,
                ndl0 : f32, spec0 : f32, shadow : f32) -> vec3f {
  // скайбокс-свет: сверху — небо, снизу — его отскок от земли.
  // Без нижнего света поверхность с нормалью вниз (потолок, низ куба) получала
  // ровно ноль и выглядела чёрной, будто провал в небе.
  let ambK = max(0.5 + 0.5 * n.y, 0.30 * (0.5 - 0.5 * n.y));
  let ambient = P.skyAmbient.rgb * ambK;
  let lit = shadow * P.frame2.x;                // «день для поверхности» с процессора

  var col = albedo * (ambient + sun * saturate(ndl0) * lit);

  // блик уже умножен на lit: в тени и ночью его нет — не считаем степень
  if (lit > 0.0) {
    col = col + sun * (pow40(saturate(spec0)) * lit) * 0.35;
  }

  let rim = 1.0 - saturate(dot(n, -rd));
  col = col + P.skyAmbient.rgb * pow4(rim) * 0.18;
  return col;
}

// ------------------------------------------------------------
// 3. КАДР: поверхности, маска неба и расстояние до поверхности
// ------------------------------------------------------------

struct SceneOut {
  @location(0) frame : vec4f,   // rgb — цвет поверхности (уже с дымкой), a — 1 небо / 0 тело
  @location(1) dist : f32,      // расстояние до поверхности (T_MISS → −1)
}

@fragment
fn fs_main(v : VSOut) -> SceneOut {
  // Наполнение статики: сцена рисуется в УМЕНЬШЕННУЮ текстуру, где каждый её пиксель —
  // это одна точка полного кадра на решётке mask.x × mask.x со смещением (mask.y, mask.z).
  // За кадр считается только своя доля пикселей — поэтому проход и стоит свою долю;
  // два прохода дают вдвое больше точек, весь квадрат решётки — целый кадр.
  let size = max(P.resolution, vec2f(1.0, 1.0));

  let steps = max(P.mask.x, 1.0);
  var pix = v.uv * size;                     // обычный кадр — пиксель как есть
  if (steps > 1.5) {
    pix = vec2f(vec2u(v.clip.xy)) * steps + P.mask.yz + vec2f(0.5, 0.5);
  }
  let uv = pix / size;
  let aspect = size.x / size.y;

  // пиксель → луч (общий с небом: см. shaders/common.wgsl → camRay)
  // ro — в системе координат СЦЕНЫ (её начало наследуют узлы дерева и геометрия),
  // roW — в мире: он нужен только каркасу сфер (его точки живут в мировых числах).
  let ro = P.camPos.xyz;
  let roW = ro + P.origin.xyz;
  let rd = camRay(uv, aspect);

  let sunDir = P.sunDir.xyz;        // единичный: нормирован на процессоре
  let sun = P.frame2.yzw;           // цвет солнца, уже умноженный на силу

  // небо этого пикселя — из готовой картинки неба (выборка обязана быть
  // в едином потоке управления, поэтому берём её здесь, до всех ветвлений)
  let skyCol = textureSample(skyTex, skySamp, uv).rgb;

  // мир на пиксель кадра при t = 1: нужен дереву коробок (упрощение на расстоянии)
  // и отладочным линиям
  let kpx = 2.0 * P.frame.x / size.y;

  var col = vec3f(0.0, 0.0, 0.0);
  var mask = 1.0;                   // 1 — небо: здесь не задето ничего

  // ближайшая поверхность: дерево коробок (примитивы, сетки)
  var hit = traceScene(ro, rd, kpx);

  if (hit.t < T_MISS) {
    let pos = ro + rd * hit.t;

    // скалярные произведения считаем один раз: они нужны и для проверки,
    // нужна ли вообще тень, и для самого освещения
    let ndl0 = dot(hit.normal, sunDir);
    let halfV = normalize(sunDir - rd);
    let spec0 = dot(hit.normal, halfV);

    // луч к солнцу пускаем, только если от солнца на точку хоть что-то попадает:
    // P.extra.y = 0 — тени выключены; P.frame2.x = 0 — солнце под горизонтом;
    // а если ни диффуза, ни блика не будет (поверхность отвернута от солнца) — тоже незачем
    var shadow = 1.0;
    if (P.extra.y > 0.5 && P.frame2.x > 0.0 && (ndl0 > 0.0 || spec0 > 0.0)) {
      shadow = shadowScene(pos, sunDir, kpx);
    }
    col = shadeSurface(hit.normal, hit.albedo, rd, sun, ndl0, spec0, shadow);

    // дымка: далёкое уходит в небо того пикселя, что за ним (готовая картинка неба)
    let fog = clamp(1.0 - exp(-hit.t * 0.011), 0.0, 0.94);
    col = mix(col, skyCol, fog);
    mask = 0.0;
  }

//#if SPHERE
  // Каркас сферы: покрытие уже посчитано в счёте сфер (sphereOutline → wireCov),
  // здесь только тест глубины и перенос на кадр. Линия над небом полупрозрачна
  // у края: подмешиваем её к небу, а не к чёрному.
  if (wireCov > 0.0) {
    var limit = hit.t;
    if (limit < 1e8) { limit = limit + limit * kpx * 1.5; }
    if (wireT < limit) {
      let under = select(col, skyCol, mask > 0.5);
      col = mix(under, wireCol, clamp(wireCov, 0.0, 1.0));
      mask = 0.0;
    }
  }
//#endif

  // расстояние: −1 — промах (в проход линий уходит как «здесь неба нет предела»)
  var dist = -1.0;
  if (hit.t < T_MISS) { dist = hit.t; }
  return SceneOut(vec4f(col, mask), dist);
}
