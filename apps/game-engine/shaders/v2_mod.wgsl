// v2_mod.wgsl — МОДИФИКАТОР: один маленький шейдер, который применяется к ОДНОЙ
// текстуре и пишет результат в ДРУГУЮ. Один и тот же шейдер годится и для маски
// теней, и для любой другой маски или текстуры: меняется только привязка входа
// и числа в uniform M.
//
// WebGPU не разрешает в одном проходе читать и писать одну и ту же текстуру,
// поэтому цепочка модификаторов ходит по паре текстур (ping-pong): A → B → A …
// Никаких полных копий ради «дублирования» нет — столько цепочек, сколько нужно
// проходов. Для одного прохода (копия/контраст) хватает одной пары.
//
// Режимы (M.x):
//   0 — копия входа в выход;
//   1 — коробка (blur) радиусом M.y пикселей: размытие маски теней (мягче полутень).
//
// Вход и выход — одноканальные r8unorm (маска), поэтому и возвращается f32.

@group(0) @binding(0) var srcTex : texture_2d<f32>;
@group(0) @binding(1) var<uniform> M : vec4f;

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

@fragment
fn fs_main(v : VSOut) -> @location(0) f32 {
  let p = vec2i(v.clip.xy);
  let dims = vec2i(textureDimensions(srcTex));
  let last = dims - vec2i(1, 1);
  let mode = i32(M.x);
  if (mode == 0) {
    return textureLoad(srcTex, clamp(p, vec2i(0, 0), last), 0).x;
  }
  let r = i32(clamp(M.y, 0.0, 4.0));
  var sum = 0.0;
  var cnt = 0.0;
  for (var dy = -r; dy <= r; dy = dy + 1) {
    for (var dx = -r; dx <= r; dx = dx + 1) {
      let q = clamp(p + vec2i(dx, dy), vec2i(0, 0), last);
      sum = sum + textureLoad(srcTex, q, 0).x;
      cnt = cnt + 1.0;
    }
  }
  return sum / cnt;
}
