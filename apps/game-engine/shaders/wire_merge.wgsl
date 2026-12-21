// wire_merge.wgsl — СБОРКА СЛОЯ РЁБЕР ИЗ КОМПОНЕНТОВ.
//
// Читает выходы компонентов рёбер (shaders/wire_round.wgsl, wire_poly.wgsl,
// wire_box.wgsl и растеризатора рёбер shaders/wire_raster.wgsl) и пишет итоговый
// слой, который дальше читает blit.wgsl:
//   • цвет × покрытие и маска неба (a = 1 − покрытие);
//   • расстояние до линии (свой z-буфер рёбер, −1 — линии нет).
//
// В пикселе побеждает компонент с наибольшим покрытием (как в прежнем общем
// шейдере рёбер): цвет и расстояние берутся у него целиком, без смешивания.
// При равном покрытии порядок — закруглённые линии, полигоны, коробки, растр.
// Растровые рёбра читаются, только когда их рисует растеризатор (бит 11 counts.w);
// иначе в этих текстурах лежит прошлый кадр и они не трогаются.

//#include params.wgsl

struct VSOut {
  @builtin(position) clip : vec4f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi : u32) -> VSOut {
  var tri = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let xy = tri[vi];
  var res : VSOut;
  res.clip = vec4f(xy, 0.0, 1.0);
  return res;
}

@group(0) @binding(0) var roundTex : texture_2d<f32>;   // закруглённые линии: цвет × покрытие + маска
@group(0) @binding(1) var roundZ : texture_2d<f32>;     // закруглённые линии: расстояние
@group(0) @binding(2) var polyTex : texture_2d<f32>;    // полигоны: цвет × покрытие + маска
@group(0) @binding(3) var polyZ : texture_2d<f32>;      // полигоны: расстояние
@group(0) @binding(4) var boxTex : texture_2d<f32>;     // коробки: цвет × покрытие + маска
@group(0) @binding(5) var boxZ : texture_2d<f32>;       // коробки: расстояние
@group(0) @binding(6) var<uniform> P : Params;          // рубильники кадра (бит 11)
@group(0) @binding(7) var rastTex : texture_2d<f32>;    // растр рёбер: цвет × покрытие + маска
@group(0) @binding(8) var rastZ : texture_2d<f32>;      // растр рёбер: расстояние

struct WireOut {
  @location(0) frame : vec4f,
  @location(1) dist : f32,
}

@fragment
fn fs_main(v : VSOut) -> WireOut {
  let p = vec2i(v.clip.xy);

  var best = textureLoad(roundTex, p, 0);
  var dist = textureLoad(roundZ, p, 0).x;
  var cov = 1.0 - best.a;

  let pc = textureLoad(polyTex, p, 0);
  let pk = 1.0 - pc.a;
  if (pk > cov) {
    best = pc;
    cov = pk;
    dist = textureLoad(polyZ, p, 0).x;
  }

  let bc = textureLoad(boxTex, p, 0);
  let bk = 1.0 - bc.a;
  if (bk > cov) {
    best = bc;
    cov = bk;
    dist = textureLoad(boxZ, p, 0).x;
  }

  // рёбра моделей от растеризатора (бит 11 counts.w)
  if ((P.counts.w & 2048u) != 0u) {
    let rc = textureLoad(rastTex, p, 0);
    let rk = 1.0 - rc.a;
    if (rk > cov) {
      best = rc;
      cov = rk;
      dist = textureLoad(rastZ, p, 0).x;
    }
  }

  // ни одна компонента не дала покрытия: пустой пиксель (небо, линии нет)
  if (!(cov > 0.0)) { return WireOut(vec4f(0.0, 0.0, 0.0, 1.0), -1.0); }
  return WireOut(best, dist);
}
