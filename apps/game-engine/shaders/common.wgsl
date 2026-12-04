// common.wgsl — то, что нужно и телам, и небу: степени с целым показателем и хеши.
// Отдельный файл, потому что проходов теперь два (shaders/scene.wgsl и sky.wgsl),
// и оба обязаны считать одинаково.
//
// pow() на слабых GPU (особенно на телефонах) — одна из самых дорогих операций,
// а в старом шейдере их было до семи на пиксель. Умножения дают тот же результат.

fn pow2(x : f32) -> f32 { return x * x; }

fn pow4(x : f32) -> f32 {
  let x2 = x * x;
  return x2 * x2;
}

fn pow6(x : f32) -> f32 {
  let x2 = x * x;
  return x2 * x2 * x2;
}

// x^40 = x^32 · x^8
fn pow40(x : f32) -> f32 {
  let x2 = x * x;
  let x4 = x2 * x2;
  let x8 = x4 * x4;
  let x16 = x8 * x8;
  let x32 = x16 * x16;
  return x32 * x8;
}

// x^200 = x^128 · x^64 · x^8
fn pow200(x : f32) -> f32 {
  let x2 = x * x;
  let x4 = x2 * x2;
  let x8 = x4 * x4;
  let x16 = x8 * x8;
  let x32 = x16 * x16;
  let x64 = x32 * x32;
  let x128 = x64 * x64;
  return x128 * x64 * x8;
}

// ------------------------------------------------------------
// ХЕШИ (звёзды, шум дизеринга)
// ------------------------------------------------------------

fn hash11(p0 : f32) -> f32 {
  var p = fract(p0 * 0.1031);
  p = p * (p + 33.33);
  p = p * (p + p);
  return fract(p);
}

fn hash21(p : vec2f) -> f32 {
  var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  p3 = p3 + dot(p3, vec3f(p3.y, p3.z, p3.x) + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn hash31(p : f32) -> vec3f {
  var p3 = fract(vec3f(p, p, p) * vec3f(0.1031, 0.1030, 0.0973));
  p3 = p3 + dot(p3, vec3f(p3.y, p3.z, p3.x) + 33.33);
  let sum = vec3f(p3.x, p3.x, p3.y) + vec3f(p3.y, p3.z, p3.z);
  return fract(sum * vec3f(p3.z, p3.y, p3.x));
}

// ------------------------------------------------------------
// ЛУЧ ИЗ ПИКСЕЛЯ
//    Общий для тел и неба: оба прохода обязаны смотреть одним глазом, иначе
//    силуэт тела и небо за ним разъедутся. Значения камеры — с процессора
//    (см. js/scene/pack.js → GE.writeFrame), пиксель → направление — здесь.
// ------------------------------------------------------------

fn camRay(uv : vec2f, aspect : f32) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let tanHalf = P.frame.x;
  return normalize(P.camForward.xyz
    + P.camRight.xyz * (ndc.x * tanHalf * aspect)
    + P.camUp.xyz * (ndc.y * tanHalf));
}
