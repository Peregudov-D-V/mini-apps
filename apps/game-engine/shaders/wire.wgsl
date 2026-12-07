// wire.wgsl — ОТЛАДОЧНЫЕ ЛИНИИ ОТДЕЛЬНЫМ ПРОХОДОМ.
//
// Считается после прохода граней (shaders/scene.wgsl), по его буферу расстояний:
// линия, которая лежит ЗА найденной поверхностью, не считается вовсе — тело её
// закрывает. Это и есть «отсечение рёбер по граням»: не нужно ни отдельного
// теста глубины, ни чтения цвета кадра.
//
// Пишется в ТУ ЖЕ текстуру кадра, что и грани (loadOp: 'load'), с обычным
// альфа-смешиванием: где линия покрывает пиксель — она его подкрашивает, где нет —
// пиксель остаётся гранями. Поэтому проход ничего не знает ни о цвете кадра,
// ни о небе: небо накладывается позже, в shaders/blit.wgsl, по маске.
//
// Цвет в кадре — ПРЕДУМНОЖЕННЫЙ на маску неба: rgb уже умножен на «небо ли здесь»,
// a — это сама маска. Тогда склейка с небом ровно одна арифметическая операция
// (rgb + sky·a), и полупрозрачный край линии над небом подмешивается правильно:
//   · над небом  — (1−a)·sky + a·линия;
//   · над телом  — (1−a)·тело + a·линия.
// Складывать маску «или/или» (как раньше) для этого было нельзя: у мягкого края
// линии маска должна быть дробной, иначе линия над небом смешивалась бы дважды.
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
fn fs_main(v : VSOut) -> @location(0) vec4f {
  // та же решётка, что у прохода граней (наполнение статики считает долю точек):
  // иначе линия легла бы не на тот пиксель, для которого её посчитали
  let size = max(P.resolution, vec2f(1.0, 1.0));
  let steps = max(P.mask.x, 1.0);
  var pix = v.uv * size;
  if (steps > 1.5) {
    pix = vec2f(vec2u(v.clip.xy)) * steps + P.mask.yz + vec2f(0.5, 0.5);
  }
  let uv = pix / size;
  let aspect = size.x / size.y;
  let rd = camRay(uv, aspect);
  let kpx = 2.0 * P.frame.x / size.y;

  // луч граней живёт в системе сцены, каркасы тел — в мире (их точки мировые),
  // коробки дерева — снова в системе сцены (их начала хранятся от начала сцены)
  let ro = P.camPos.xyz;
  let roW = ro + P.origin.xyz;

  // предел поиска — до первой поверхности: всё, что дальше, закрыто и не считается.
  // Отладка: бит 6 снимает этот предел, чтобы увидеть линии «сквозь» тела.
  var tMax = 1e8;
  if ((P.counts.w & 64u) == 0u) {
    let d = textureLoad(distTex, vec2i(v.clip.xy), 0).x;
    if (d >= 0.0) { tMax = d; }
  }

  var cov = 0.0;
  var col = vec3f(0.0);

  if (P.counts.z > 0u) {
    let w = wireOverlay(roW, rd, tMax, kpx, P.mask.w, P.counts.z);
    if (w.a > cov) { cov = w.a; col = w.rgb; }
  }
  if (wireBoxesOn()) {
    let bx = nodeEdgesOverlay(ro, rd, tMax, kpx, P.mask.w, u32(P.extra.z), u32(P.lod.w));
    if (bx.a > cov) { cov = bx.a; col = bx.rgb; }
  }

  return vec4f(col, clamp(cov, 0.0, 1.0));
}
