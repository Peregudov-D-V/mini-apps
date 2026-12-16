// wire.wgsl — РЁБРА ОТДЕЛЬНЫМ ПРОХОДОМ: СВОЙ КАДР И СВОЙ Z-БУФЕР.
//
// Проход считает только линии: каркасы примитивов (кубы, конусы, цилиндры,
// прямоугольники), обводку и кольца сфер, рёбра полигональных моделей и рёбра
// коробок дерева. Грани (shaders/scene.wgsl) сюда не входят, небо — тоже.
//
// Пишет ДВЕ цели (как и проход граней, но в свои текстуры):
//   location 0 — цвет линий, УЖЕ УМНОЖЕННЫЙ на покрытие (premultiplied), и
//                маска неба слоя рёбер: a = 1 − покрытие (1 — здесь неба/грани
//                видны полностью, 0 — линия закрыла пиксель, дробная — мягкий край);
//   location 1 — расстояние до линии вдоль луча (r32float, −1 — линии нет).
//                Это собственный z-буфер рёбер: по нему сборка кадра
//                (shaders/blit.wgsl → fs_present) решает, лежит ли линия перед
//                гранью или тело её закрывает, и подмешивает мягкий край линии
//                к грани.
//
// Отсечение по граням: проход ЧИТАЕТ буфер расстояний граней (binding 8) и не
// считает линию, лежащую за первой поверхностью. Флаг «линии сквозь тела»
// (counts.w бит 6) этот буфер игнорирует, а без включённых граней (бит 0 снят)
// он и не читается — отсекать не по чему.
//
// Рубильники (counts.w): бит 1 — каркас примитивов, бит 3 — рёбра сетки,
// бит 2 — коробки дерева, бит 5 — без отсева по размеру, бит 6 — без теста глубины.
// Если ни один из трёх не включён, проход не запускается вовсе (см. renderer.js).

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

//#include common.wgsl
//#include data.wgsl
//#include wires.wgsl

// буфер расстояний из прохода граней (r32float): −1 — здесь небо
@group(0) @binding(8) var distTex : texture_2d<f32>;

struct VSOut {
  @builtin(position) clip : vec4f,
  @location(0) uv : vec2f,
};

struct WireOut {
  @location(0) frame : vec4f,   // rgb — цвет линии × покрытие, a = 1 − покрытие (маска неба)
  @location(1) dist : f32,      // расстояние до линии (−1 — линии нет)
}

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var res : VSOut;
  res.clip = vec4f(xy, 0.0, 1.0);
  res.uv = vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);
  return res;
}

@fragment
fn fs_main(v : VSOut) -> WireOut {
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let uv = v.uv;
  let aspect = size.x / size.y;
  let rd = camRay(uv, aspect);
  let kpx = 2.0 * P.frame.x / size.y;

  // луч граней живёт в системе сцены, каркасы тел — в мире (их точки мировые),
  // коробки дерева — снова в системе сцены (их начала хранятся от начала сцены)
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

  // 1) каркасы тел и рёбра сеток из буфера (кубы, конусы, цилиндры, прямоугольники, сетки)
  if (P.counts.z > 0u) {
    let w = wireOverlay(roW, rd, tMax, kpx, P.mask.w, P.counts.z);
    if (w.cov > cov) { cov = w.cov; col = w.col; t = w.t; }
  }

  // 2) сферы: кольца и обводка считаются аналитически, по примитивам сцены
  //    (в буфере каркасов сфер нет — см. js/gfx/renderer.js → addWire).
  //    Предел по глубине тот же, что у буфера каркасов: с допуском в полтора пикселя.
  if (wirePrimsOn()) {
    // предел по глубине тот же, что у буфера каркасов: с допуском в полтора пикселя;
    // без граней tMax = 1e8 — предела нет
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

  // 3) рёбра коробок дерева
  if (wireBoxesOn()) {
    let bx = nodeEdgesOverlay(ro, rd, tMax, kpx, P.mask.w, u32(P.extra.z), u32(P.lod.w));
    if (bx.cov > cov) { cov = bx.cov; col = bx.col; t = bx.t; }
  }

  let c = clamp(cov, 0.0, 1.0);
  // цвет предумножен на покрытие, a — маска неба слоя рёбер: 1 − покрытие
  return WireOut(vec4f(col * c, 1.0 - c), select(-1.0, t, c > 0.0));
}
