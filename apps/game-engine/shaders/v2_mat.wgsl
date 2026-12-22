// v2_mat.wgsl — ЭТАП МАТЕРИАЛОВ: по двум картам id собрать поверхность.
//
// Читает:
//   albedo  — цвет поверхности из v2_geom.wgsl (rgba8unorm);
//   objId   — номер объекта (r32uint, из v2_geom.wgsl);
//   matId   — номер материала (r32uint, из v2_geom.wgsl);
//   prims   — буфер примитивов (цвет объекта, m.w);
//   materials — таблица материалов: записи vec4f (xyz цвет, w — сила отражения).
// Таблица собирается процессором с ёмкостью, выбранной по тиру сцены, поэтому
// её размер — константа варианта, а не бесконечный массив.
//
// Пишет surface (rgba8unorm): rgb — цвет материала, a — сила отражения (spec).
// Дальше идут отдельные этапы: тени (v2_shadow.wgsl), отражения (v2_refl.wgsl),
// свет (v2_light.wgsl) и модификаторы (v2_mod.wgsl). Нормаль не трогается —
// она приходит из geom, этот проход отвечает только за цвет и свойства материала.

//#include params.wgsl

@group(0) @binding(0) var<uniform> P : Params;

@group(0) @binding(1) var albedoTex : texture_2d<f32>;
@group(0) @binding(2) var objIdTex : texture_2d<u32>;
@group(0) @binding(3) var matIdTex : texture_2d<u32>;
@group(0) @binding(4) var<storage, read> v2prims : array<V2Prim>;
@group(0) @binding(5) var<storage, read> materials : array<vec4f>;

// тот же примитив (8 vec4), что и в data.wgsl, но со своим именем: здесь не
// подключается data.wgsl, чтобы раскладка привязок была только эта
struct V2Prim {
  m : vec4f,
  a : vec4f,
  b : vec4f,
  c : vec4f,
  d : vec4f,
  e : vec4f,
  f : vec4f,
  g : vec4f,
};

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
fn fs_main(v : VSOut) -> @location(0) vec4f {
  let p = vec2i(v.clip.xy);
  let a = textureLoad(albedoTex, p, 0);
  let oid = textureLoad(objIdTex, p, 0).x;
  let mid = textureLoad(matIdTex, p, 0).x;

  var spec : f32 = 0.0;
  if (mid > 0u && mid < arrayLength(&materials)) {
    spec = materials[mid].w;
  }
  // цвет остаётся из геометрии: материал 0 — это цвет объекта, ненулевой
  // материал может его переопределить (пока таблица хранит только свойства)
  return vec4f(a.rgb, clamp(spec, 0.0, 1.0));
}
