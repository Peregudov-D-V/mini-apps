// wire_raster.wgsl — РАСТЕРИЗАТОР РЁБЕР МОДЕЛЕЙ: ЛИНИИ ПОСТОЯННОЙ ТОЛЩИНЫ.
//
// Рёбра моделей рисуются геометрией, а не трассировкой: на каждое УНИКАЛЬНОЕ ребро
// (js/scene/mesh.js → edgesData, общее ребро двух треугольников записано один раз)
// вершинный шейдер строит экранный квад вокруг отрезка; фрагмент считает покрытие
// (мягкий край без MSAA) и расстояние до линии. Толщина — как у прежних линий:
// в пикселях экрана, не тоньше пикселя кадра (pxScale → P.mask.w).
//
// Выход — СВОИ текстуры растеризатора: цвет×покрытие + маска неба (a = 1 − покрытие)
// и расстояние до линии (r32float). Их читает wire_merge.wgsl как четвёртый компонент
// (бит 11 counts.w — рёбра моделей рисует растеризатор).
//
// Глубина: аппаратный depth-буфер того же размера, что у треугольников растера
// (shaders/raster.wgsl): рёбра лежат на поверхности и проходят, закрытые телом —
// отсекаются. Если треугольники в этом кадре не рисовались, буфер чистый и
// проходят все рёбра, а закрытие делает сборка кадра по буферу расстояний.

//#include raster_common.wgsl

struct EdgeOut {
  @builtin(position) clip : vec4f,
  @location(0) world : vec3f,
  @location(1) @interpolate(linear) side : f32,   // −1…+1 поперёк линии
  @location(2) @interpolate(flat) halfPx : f32,   // половина толщины линии, пиксели кадра
  @location(3) color : vec3f,
};

fn deadEdge() -> EdgeOut {
  var o : EdgeOut;
  o.clip = vec4f(2.0, 2.0, 2.0, 1.0);
  o.world = vec3f(0.0);
  o.side = 0.0;
  o.halfPx = 0.5;
  o.color = vec3f(0.0);
  return o;
}

@vertex
fn vs_edge(@builtin(vertex_index) vi : u32, @builtin(instance_index) ii : u32) -> EdgeOut {
  let rec = rasterList[ii];
  let w0 = wires[rec * 6u + 0u];
  let w1 = wires[rec * 6u + 1u];
  let w5 = wires[rec * 6u + 5u];
  let pid = u32(w1.x);
  let p = prims[pid];
  let mid = primModel(p);
  let e = vi / 6u;
  if (mid == NO_MODEL || e >= modelEdgeCount(mid)) { return deadEdge(); }

  let vBase = modelVBase(mid);
  let ev = models[modelEdgeBase(mid) + e];
  let A = instPos(w1, p, modelVertPos(vBase, ev.x));
  let B = instPos(w1, p, modelVertPos(vBase, ev.y));
  let cA = project(A);
  let cB = project(B);
  if (cA.w <= 1e-4 || cB.w <= 1e-4) { return deadEdge(); }

  let size = max(P.resolution, vec2f(1.0, 1.0));
  let halfPx = max(w0.y * pxScale(), 1.0) * 0.5;
  let hw = halfPx + 0.5;                           // полуширина квада с полем сглаживания

  // экранные координаты концов в пикселях от центра кадра
  let sa = cA.xy / cA.w * size * 0.5;
  let sb = cB.xy / cB.w * size * 0.5;
  var dir = sb - sa;
  let dl = length(dir);
  if (dl < 1e-4) { dir = vec2f(1.0, 0.0); } else { dir = dir / dl; }
  let nrm = vec2f(-dir.y, dir.x);

  // два треугольника квада: (A−, B−, A+) и (A+, B−, B+)
  let corner = vi % 6u;
  var isB = false;
  var side = -1.0;
  if (corner == 1u || corner == 4u) { isB = true; }
  if (corner == 2u || corner == 3u || corner == 5u) { side = 1.0; }

  let c = select(cA, cB, isB);
  // концы выдвигаются вдоль линии на hw пикселей: стыки рёбер в вершинах не рвутся
  let offPx = nrm * (side * hw) + dir * (hw * select(-1.0, 1.0, isB));
  let ndc = c.xy / c.w + offPx * (2.0 / size);

  var o : EdgeOut;
  // маленькое смещение к глазу: ребро лежит на самой поверхности треугольника,
  // и без него строгий тест глубины отбрасывал бы его целиком
  o.clip = vec4f(ndc * c.w, c.z - 1e-6 * c.w, c.w);
  o.world = select(A, B, isB);
  o.side = side;
  o.halfPx = halfPx;
  o.color = w5.rgb;
  return o;
}

struct EdgeBufOut {
  @location(0) frame : vec4f,   // цвет × покрытие, a — маска неба (1 − покрытие)
  @location(1) dist : f32,      // расстояние вдоль луча до линии
};

@fragment
fn fs_edge(v : EdgeOut) -> EdgeBufOut {
  // расстояние от оси линии в пикселях: side ∈ [−1, 1] → [0, hw]
  let dpx = abs(v.side) * (v.halfPx + 0.5);
  let cov = clamp(v.halfPx + 0.5 - dpx, 0.0, 1.0);
  let t = length(v.world - camWorld());
  return EdgeBufOut(vec4f(v.color * cov, 1.0 - cov), t);
}
