/* pagefx — фон страницы (Mini Apps). Без библиотек и без сборки.
   Нижний слой — зелёный неон печатной платы, поверх — серый графит с сеткой трещин
   и плотные чешуйки-обломки, которые отрываются от нажатия, летят, падают, лежат
   и притягиваются назад. Тот же файл подключает главная страница как свой фон. */
(function () {
  'use strict';

  // ===== фон всей страницы: WebGL2 =====
  // Нижний слой — зелёный неон печатной платы (дорожки, площадки, бегущие пульсы):
  // он привязан к странице и прокручивается вместе с ней. Поверх — серый шершавый
  // графит с мелкой паутиной хаотичных трещин. Мышь действует как точка: чешуйки-
  // обломки в радиусе получают импульс в трёх координатах (x, y и скрытая высота),
  // улетают, падают на поверхность, лежат, потом оживают и по дуге возвращаются
  // в свой дом. Состояние всех частиц живёт на видеокарте в float-текстурах, физику
  // считает шейдер — поэтому частиц тысячи.
  //
  // Высота h — отдельная координата состояния (в пикселях z; 1 единица высоты = FX.hPx).
  // На дне h = 0; слой «воды» — от 0 до 1 (у земли и выше сопротивление и скролл
  // меняются только внутри этого слоя). При разлёте z бывает в десятки единиц.
  // Скролл для частицы — как течение воды: толкает (в основном по вертикали,
  // по горизонтали — случайный толчок) тем сильнее, чем выше частица; на высоте 1
  // зависимость достигает scrollK и выше не растёт, на дне — ноль. Летящая частица
  // живёт в экранных координатах (скролл её не тащит, только толкает течением),
  // лежащая — на поле и едет вместе с ним (поле движется под наблюдателем).
  // Возврат: сразу по дуге к дому, высота стремится к 1; у дома цель высоты падает
  // до 0 — частица приземляется точно в свой дом. Далеко от дома (d > farR) — постоянная
  // скорость farV к дому; вблизи — притяжение pull/d² (с потолком pullMax) и сопротивление.
  var PageFx = window.PageFx = { fps: 0, particles: 0, gpuMs: -1, gpuPct: -1, bakes: 0 };
  // Параметры (их можно крутить из отладки в углу; «по умолчанию» — FX_DEFAULTS)
  var FX_DEFAULTS = {
    burstR: 44,      // радиус точки, CSS px
    dmg: 1.35,       // урон в центре (по здоровью чешуйки)
    hpMin: 0.2,      // минимальный запас прочности чешуйки
    hpMax: 1.1,      // максимальный запас прочности
    regen: 0.16,     // заживление, ед. здоровья в секунду
    flyK: 520,       // скорость от избытка урона
    liftK: 600,      // подъём от избытка урона (в пикселях высоты в секунду)
    grav: 1350,      // гравитация, px/с²
    core: 0.30,      // доля радиуса, где отрыв гарантирован (ядро)
    pull: 1200000,   // притяжение к дому вблизи: ускорение = pull / d²
    pullMax: 150,    // потолок ускорения притяжения у дома, px/с²
    farR: 110,       // дальше этого расстояния до дома — не притяжение, а постоянная скорость, px
    farV: 350,       // постоянная скорость возврата издалека, px/с
    scrollK: 0.5,    // влияние скролла на высоте 1 (и выше)
    dragGround: 46,  // сопротивление у земли (на дне), 1/с
    dragAir: 0.8,    // сопротивление на высоте слоя и выше, 1/с
    riseK: 12,       // скорость подъёма к высоте 1 при возврате, 1/с
    landR: 16,       // с какого расстояния до дома начинается посадка, px
    restMin: 0.7,    // сколько лежит на дне, с (мин)
    restMax: 2.6,    // сколько лежит на дне, с (макс)
    hPx: 12,         // сколько пикселей высоты в одной единице h (слой «воды»)
    growK: 0.40,     // насколько частица крупнее на большой высоте (доля)
    field: 2,        // размер поля — шаг между частицами (и размер чешуйки), px
    cells: 16,       // размер чанка — сторона квадрата в ячейках
    load: 100        // нагрузка на видеокарту, % (100 — обычно; меньше — мельче буфер; для теста)
  };
  var FX = {};
  for (var fxk in FX_DEFAULTS) if (Object.prototype.hasOwnProperty.call(FX_DEFAULTS, fxk)) FX[fxk] = FX_DEFAULTS[fxk];
  PageFx.params = FX;
  PageFx.defaults = FX_DEFAULTS;
  var cv = document.getElementById('pagefx');
  if (!cv || !cv.getContext) return;

  function grey(why) {
    try { cv.style.display = 'none'; } catch (e) {}
    PageFx.off = why || 'off';
  }

  // На телефоне фон-шейдер выключается только там, где он делит видеоядро с движком:
  // на главной странице в карточке живёт движок (есть #enginescene). В мини-приложении
  // движка нет — фон работает и на телефоне.
  var phone = false;
  try {
    var coarse = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
    var shortSide = Math.min(screen.width || 0, screen.height || 0);
    phone = (coarse && shortSide > 0 && shortSide <= 900) ||
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  } catch (e) {}
  if (phone && document.getElementById('enginescene')) { grey('phone'); return; }

  var gl = null;
  try {
    gl = cv.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, powerPreference: 'low-power',
      preserveDrawingBuffer: /[?&]fxdbg=1/.test(location.search)
    });
  } catch (e) { gl = null; }
  if (!gl) { grey('no-webgl2'); return; }

  var reduced = false;
  try { reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}

  // ---------------------------------------------------------------- общие куски GLSL
  var NOISE = [
    'float hash21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }',
    'float vnoise(vec2 p){',
    '  vec2 i = floor(p), f = fract(p);',
    '  f = f * f * (3.0 - 2.0 * f);',
    '  float a = hash21(i), b = hash21(i + vec2(1.0, 0.0)), c = hash21(i + vec2(0.0, 1.0)), d = hash21(i + vec2(1.0, 1.0));',
    '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);',
    '}',
    'float fbm3(vec2 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 3; i++){ s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 9.7); a *= 0.5; } return s; }',
    'float fbm4(vec2 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++){ s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 9.7); a *= 0.5; } return s; }'
  ].join('\n');
  // периодичный шум для запекания графита: период — 1 единица p (высота экрана),
  // поэтому тайл бесшовно повторяется (REPEAT). Частоты — целое число клеток на период,
  // октавы ×2.0 (сдвиг любой: при p + период решётка сдвигается на целое).
  var NOISEP = [
    'float hash21m(vec2 i, vec2 per){ return hash21(mod(i, per)); }',
    'float vnoiseP(vec2 p, vec2 per){',
    '  vec2 i = floor(p), f = fract(p);',
    '  f = f * f * (3.0 - 2.0 * f);',
    '  float a = hash21m(i, per), b = hash21m(i + vec2(1.0, 0.0), per), c = hash21m(i + vec2(0.0, 1.0), per), d = hash21m(i + vec2(1.0, 1.0), per);',
    '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);',
    '}',
    'float fbm3P(vec2 p, vec2 per){ float s = 0.0, a = 0.5; for (int i = 0; i < 3; i++){ s += a * vnoiseP(p, per); p = p * 2.0 + vec2(17.1, 9.7); per *= 2.0; a *= 0.5; } return s; }',
    'float fbm4P(vec2 p, vec2 per){ float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++){ s += a * vnoiseP(p, per); p = p * 2.0 + vec2(17.1, 9.7); per *= 2.0; a *= 0.5; } return s; }'
  ].join('\n');
  var COMMON = [
    'float h11(float x){ return fract(sin(x * 127.1 + 13.7) * 43758.5453); }',
    'vec2 h22(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }',
    'float segD(vec2 p, vec2 a, vec2 b){ vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0); return length(pa - ba * h); }'
  ].join('\n');

  // частицы-участки (чанки): поверхность разбита на квадраты (cells × field) px,
  // в каждом cells×cells чешуек с шагом field px (по умолчанию 16×16, шаг 2 px → 32×32 px).
  // Домашнее место, seed и размер выводятся из номера чанка и номера чешуйки — без таблиц
  // на весь экран. field и cells — настройки производительности (FX.field, FX.cells):
  // крупнее поле → частицы крупнее и их меньше; меньше чанк → меньше чешуек в строке слота.
  var PCOMMON = `
uniform int uCells;
uniform float uField;
vec2 tileHome(float tx, float ty, int local){
  int lx = local % uCells, ly = local / uCells;
  float cs = float(uCells);
  float chunk = cs * uField;
  float h1 = h11((tx * 7.13 + ty * 3.71) * 13.7 + float(local) * 1.91);
  float h2 = h11((tx * 5.31 + ty * 9.17) * 7.3 + float(local) *2.57);
  return vec2((tx + (float(lx) + 0.5 + (h1 - 0.5) * 0.88) / cs) * chunk,
              (ty + (float(ly) + 0.5 + (h2 - 0.5) * 0.88) / cs) * chunk);
}
float tileSeed(float tx, float ty, int local){
  return h11((tx * 11.7 + ty * 17.3) * 1.37 + float(local) * 3.11);
}
float tileSize(float seed){
  return uField * (0.80 + 0.30 * fract(seed * 7.7));   // радиус 0.8..1.1 шага поля
}`;

  // паутинная сетка хаотичных трещин: клетки Вороного с искажением, возвращает расстояние до шва.
  // Периодичная: 150 клеток на тайл (mod у клеток), искажение — fbm3P с периодом 6.
  var CRACKS = `
float cracks(vec2 p, out float tone){
  vec2 w = vec2(fbm3P(p * 6.0 + vec2(1.7), vec2(6.0)), fbm3P(p * 6.0 + vec2(8.3), vec2(6.0))) - 0.5;
  vec2 q = p * 150.0 + w * 3.0;   // мелкая сетка: клетка ~5 px
  vec2 ip = floor(q), fp = fract(q);
  float f1 = 9.0, f2 = 9.0; vec2 cid = vec2(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 id = mod(ip + g, 150.0);
      vec2 o = h22(id);
      vec2 r = g + o - fp;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; cid = id; }
      else if (d < f2) { f2 = d; }
    }
  }
  tone = hash21(cid + 5.3);
  return sqrt(f2) - sqrt(f1);
}`;

  // печатная плата: дорожки по шинам строк и столбцов, кольца-площадки, бегущие пульсы
  var PCB = `
float pulseAt(float along, float ph, float t){ return pow(0.5 + 0.5 * sin(along * 3.2 - t * 2.6 + ph * 6.2831), 8.0); }
vec3 pcbLayer(vec2 p, float t){
  float G = 22.0;   // мельче: дорожки и площадки меньше
  vec2 g = p * G;
  vec2 ic = floor(g);
  float dT = 9.0, dP = 9.0, pl = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 c = ic + vec2(float(i), float(j));
      vec2 o = g - c;
      vec2 ctr = vec2(0.5);
      float rowBus = step(0.45, hash21(vec2(c.y, 3.7)));
      float colBus = step(0.45, hash21(vec2(21.3, c.x)));
      float pRow = mix(0.14, 0.86, rowBus);
      float pCol = mix(0.14, 0.86, colBus);
      float eR = step(1.0 - pRow, hash21(vec2(c.x + 1.0, c.y + 0.5)));
      float eL = step(1.0 - pRow, hash21(vec2(c.x, c.y + 0.5)));
      float eU = step(1.0 - pCol, hash21(vec2(c.x + 0.5, c.y + 1.0)));
      float eD = step(1.0 - pCol, hash21(vec2(c.x + 0.5, c.y)));
      float n = eR + eL + eU + eD;
      float d;
      if (eR > 0.5) { d = segD(o, ctr, vec2(1.0, 0.5)); if (d < dT) { dT = d; pl = pulseAt((c.x + o.x) * 0.5, hash21(vec2(c.y + 0.5, 7.7)), t); } }
      if (eL > 0.5) { d = segD(o, ctr, vec2(0.0, 0.5)); if (d < dT) { dT = d; pl = pulseAt((c.x + 1.0 - o.x) * 0.5, hash21(vec2(c.y + 0.5, 7.7)), t); } }
      if (eU > 0.5) { d = segD(o, ctr, vec2(0.5, 1.0)); if (d < dT) { dT = d; pl = pulseAt((c.y + o.y) * 0.5, hash21(vec2(21.1, c.x + 0.5)), t); } }
      if (eD > 0.5) { d = segD(o, ctr, vec2(0.5, 0.0)); if (d < dT) { dT = d; pl = pulseAt((c.y + 1.0 - o.y) * 0.5, hash21(vec2(21.1, c.x + 0.5)), t); } }
      float rc = length(o - ctr);
      float ringR = n > 1.5 ? 0.20 : (n > 0.5 ? 0.24 : 0.0);
      if (ringR < 0.01 && hash21(c + 9.1) > 0.86) ringR = 0.22;
      if (ringR > 0.01) dP = min(dP, abs(rc - ringR));
    }
  }
  float trace = 1.0 - smoothstep(0.045, 0.110, dT);
  float glow = exp(-dT * 9.0);
  float pad = 1.0 - smoothstep(0.030, 0.080, dP);
  float padGlow = exp(-dP * 9.0);
  vec3 gMid = vec3(0.030, 0.400, 0.190);
  vec3 gHot = vec3(0.320, 1.000, 0.600);
  vec3 col = vec3(0.004, 0.013, 0.010);
  col += gMid * glow * 0.30;
  col += gMid * trace * 0.45;
  col += gHot * trace * (0.22 + 1.05 * pl);
  col += gHot * pad * (0.35 + 0.65 * pl) + gMid * padGlow * 0.25;
  col *= 0.90 + 0.10 * sin(t * 1.6 + p.x * 2.0);
  return col;
}`;

  // обломок-чешуйка: плоский шестиугольник с неровными рёбрами; возвращает знаковое расстояние
  var SHARD = `
float shard(vec2 p, float seed){
  float inside = 0.0;
  float ed = 9.0;
  vec2 v[6];
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float a = fi * 1.0471976 + (h11(seed * 17.0 + fi * 1.7) - 0.5) * 0.55;
    float rr = 0.70 + 0.30 * h11(seed * 9.0 + fi * 2.3 + 1.1);
    v[i] = vec2(cos(a), sin(a)) * rr;
  }
  for (int i = 0; i < 6; i++) {
    vec2 a = v[i], b = v[(i + 1) % 6];
    if ((a.y > p.y) != (b.y > p.y)) {
      float t = (p.y - a.y) / (b.y - a.y);
      if (p.x < a.x + t * (b.x - a.x)) inside = 1.0 - inside;
    }
    ed = min(ed, segD(p, a, b));
  }
  return inside > 0.5 ? -ed : ed;
}`;

  var VS_FULL = '#version 300 es\n' +
    'out vec2 vUv;\n' +
    'void main(){\n' +
    '  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));\n' +
    '  vUv = p;\n' +
    '  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);\n' +
    '}';

  // нижний слой: плата (половинное разрешение, потом растягивается)
  var FS_PCB = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uScroll;
in vec2 vUv;
out vec4 o;
${NOISE}
${COMMON}
${PCB}
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 pb = vec2(vUv.x * aspect, vUv.y - uScroll * 0.86);
  o = vec4(pcbLayer(pb, uTime), 1.0);
}`;

  // запекание графита с трещинами: считается один раз в текстуру (bakeGraph), потом в кадре
  // одна выборка. Тайл 1×1 в единицах p (высота экрана), шум периодичен — бесшовный REPEAT.
  var FS_BAKE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
${NOISE}
${NOISEP}
${COMMON}
${CRACKS}
void main(){
  vec2 p = vUv;
  float blot = fbm3P(p * 3.0 + vec2(4.0), vec2(3.0));
  vec3 gr = mix(vec3(0.130, 0.136, 0.144), vec3(0.196, 0.203, 0.214), blot);
  gr += (fbm3P(p * vec2(2.0, 190.0) + vec2(11.0), vec2(2.0, 190.0)) - 0.5) * 0.055;
  gr += (fbm4P(p * 30.0 + vec2(2.0), vec2(30.0)) - 0.5) * 0.050;
  gr += (vnoiseP(p * 240.0, vec2(240.0)) - 0.5) * 0.040;
  float hE = 0.010;
  float h0 = fbm3P(p * 9.0 + vec2(2.0), vec2(9.0));
  float hx = fbm3P((p + vec2(hE, 0.0)) * 9.0 + vec2(2.0), vec2(9.0));
  float hy = fbm3P((p + vec2(0.0, hE)) * 9.0 + vec2(2.0), vec2(9.0));
  vec3 N = normalize(vec3((h0 - hx) * 6.0, (h0 - hy) * 6.0, 1.0));
  float dif = max(dot(N, normalize(vec3(-0.45, 0.6, 0.66))), 0.0);
  gr *= 0.80 + 0.34 * dif;
  float tone;
  float eD = cracks(p, tone);
  float cr = 1.0 - smoothstep(0.0, 0.26, eD);
  vec2 wv = vec2(fbm3P(p * 14.0 + vec2(1.3), vec2(14.0)), fbm3P(p * 14.0 + vec2(7.7), vec2(14.0))) - 0.5;
  float hair = smoothstep(0.030, 0.0, abs(fbm3P(p * 95.0 + wv * 6.0, vec2(95.0)) - 0.5));
  cr = max(cr * 0.72, hair * 0.32);
  gr = mix(gr, gr * 0.60, cr);
  gr += vec3(0.012, 0.080, 0.036) * cr * 0.45;
  o = vec4(max(gr, 0.0), 1.0);
}`;

  // сборка кадра: плата снизу, запечённый графит сверху, дыры от чешуек. Маски здесь нет:
  // фон рисуется сплошным под интерфейсом, маска нужна только физике.
  var FS_SCENE = `#version 300 es
precision highp float;
uniform sampler2D uHole;
uniform sampler2D uPCB;
uniform sampler2D uGraph;
uniform vec2 uRes;
uniform float uScroll;
in vec2 vUv;
out vec4 o;
void main(){
  vec2 uv = vUv;
  float aspect = uRes.x / uRes.y;
  vec2 p = vec2(uv.x * aspect, uv.y - uScroll);   // графит едет вместе со страницей
  vec3 pcb = texture(uPCB, uv).rgb;
  vec3 gr = texture(uGraph, p).rgb;
  // дыры от оторванных чешуек: резкий тонкий край по форме обломка
  float hcut = smoothstep(0.35, 0.70, texture(uHole, uv).r);
  float solid = 1.0 - hcut * 0.97;
  vec3 col = mix(pcb * 1.12, gr, solid);
  float vg = 1.0 - smoothstep(0.55, 1.18, length((uv - 0.5) * vec2(1.05, 1.35)));
  col *= mix(0.62, 1.0, vg);
  o = vec4(max(col, 0.0), 1.0);
}`;

  // ---- физика частиц: только активные тайлы (неактивные строки шейдер сразу выпрыгивает).
  // Три выхода: P — (x, y, z — высота в px, состояние), V — (vx, vy, vz, угол),
  // H — (здоровье, таймер покоя, 0, 0). Состояния: 0 прилипла, 1 полёт, 2 лежит, 3 возврат.
  var FS_PHYS = `#version 300 es
precision highp float;
uniform sampler2D uP;
uniform sampler2D uV;
uniform sampler2D uH;
uniform sampler2D uSlot;   // слот: (tileX, tileY, режим, 0); режим: 0 выкл, 1 активен, 2 удар, 3 новый+удар
uniform sampler2D uHit;    // слот: (мир.x, мир.y, радиус, урон)
uniform sampler2D uMask;
uniform vec2 uRes;         // экран, CSS px
uniform float uDt, uTime, uScroll, uScrollDelta, uScrollVel;
uniform float uHpMin, uHpMax, uRegen, uFlyK, uLiftK, uGrav, uCore;
uniform float uPull, uPullMax, uScrollK, uDragGround, uDragAir, uRiseK, uLandR, uRestMin, uRestMax, uHPx, uFarR, uFarV;
layout(location=0) out vec4 oP;
layout(location=1) out vec4 oV;
layout(location=2) out vec4 oH;
${NOISE}
${COMMON}
${PCOMMON}
float maskAt(vec2 q){
  vec2 uv = vec2(q.x / uRes.x, 1.0 - q.y / uRes.y);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  return texture(uMask, uv).a;   // альфа — всё, во что бьются частицы: блоки, текст, картинки
}
// сопротивление среды: у земли (дно) сильнее, на высоте 1 и выше — слабое
float dragAt(float h01, float dg, float da){
  return da + (dg - da) * (1.0 - h01) * (1.0 - h01);
}
void main(){
  int local = int(gl_FragCoord.x);
  int slot = int(gl_FragCoord.y);
  ivec2 tc = ivec2(local, slot);
  vec4 S = texelFetch(uSlot, ivec2(slot, 0), 0);
  float mode = S.z;
  if (mode < 0.5) { oP = vec4(0.0); oV = vec4(0.0); oH = vec4(0.0); return; }   // участок выключен — симуляции нет
  vec4 P = texelFetch(uP, tc, 0);
  vec4 V = texelFetch(uV, tc, 0);
  vec4 HH = texelFetch(uH, tc, 0);
  float seed = tileSeed(S.x, S.y, local);
  vec2 homeW = tileHome(S.x, S.y, local);
  vec2 home = vec2(homeW.x, homeW.y - uScroll);
  float hpMax = uHpMin + (uHpMax - uHpMin) * fract(seed * 23.7);
  if (mode > 2.5) { P = vec4(home.x, home.y, 0.0, 0.0); V = vec4(0.0); HH = vec4(hpMax, 0.0, 0.0, 0.0); }   // новый участок — чистый лист
  float px = P.x, py = P.y, z = max(P.z, 0.0), st = P.w;
  float vx = V.x, vy = V.y, vz = V.z, ang = V.w;
  float hp = HH.x, rest = HH.y;
  float dt = min(uDt, 0.05);
  float hx = max(uHPx, 0.001);
  bool hit = mode > 1.5;
  vec4 HIT = texelFetch(uHit, ivec2(slot, 0), 0);

  // под интерфейсом частица живёт как все: маска только гасит удар по прилипшим (ниже)
  // и отталкивает летящие обломки. Раньше прилипшая, лежащая и возвращающаяся частица под
  // маской замирала до выхода из-под неё, но обломок, которому на пути домой встретился
  // текст шапки или кнопка, так и оставался под маской навсегда: дыра в графите не
  // закрывалась, а участок не выключался. Теперь замирания нет — все доходят до дома.
  // сила взрыва действует и на свободные чешуйки: летящую подталкивает,
  // лежащую и возвращающуюся снова срывает с места
  if (hit && st > 0.5) {
    vec2 pw2 = vec2(px, py + uScroll);
    vec2 dw = pw2 - HIT.xy;
    float dist = length(dw);
    float R = HIT.z;
    if (dist < R) {
      float f = clamp(1.0 - dist / R, 0.0, 1.0);
      vec2 dir = dist > 0.001 ? dw / dist : vec2(1.0, 0.0);
      float kick = 90.0 + 360.0 * f;
      if (st < 1.5) {
        vx += dir.x * kick; vy += dir.y * kick; vz += 30.0 + 120.0 * f;
      } else {
        vx = dir.x * kick; vy = dir.y * kick;
        vz = 40.0 + 150.0 * f;
        ang = seed * 6.2831853;
        z = 0.0; st = 1.0; rest = 0.0;
      }
    }
  }

  if (st < 0.5) {
    // Прилипла к полю: высота 0, едет вместе с полем; здоровье копится со временем.
    // У каждой чешуйки свой запас прочности: у центра удар сносит все, дальше — только слабые,
    // поэтому край взрыва рваный, а не ровный круг.
    px = home.x; py = home.y; z = 0.0; vx = 0.0; vy = 0.0; vz = 0.0; ang = 0.0; rest = 0.0;
    hp = min(hpMax, hp + uRegen * dt);
    if (hit && maskAt(home) < 0.35) {
      vec2 dw = homeW - HIT.xy;                      // удар задан в мировых координатах страницы
      float dist = length(dw);
      float R = HIT.z;
      if (dist < R) {
        float f = clamp(1.0 - dist / R, 0.0, 1.0);   // давление: 1 в точке → 0 на радиусе
        float dmg = f * HIT.w;                       // урон по здоровью
        // ядро взрыва: в центре чешуйка отрывается гарантированно, какой бы прочной ни была
        if (dist < R * uCore) dmg = max(dmg, hpMax + 0.5);
        hp -= dmg;
        if (hp <= 0.0) {
          // критический урон: избыток урона превращается в силу отлёта по трём координатам
          float ex = clamp(-hp, 0.0, 1.6);
          vec2 dir = dist > 0.001 ? dw / dist : vec2(1.0, 0.0);
          vec2 tn = vec2(-dir.y, dir.x) * (fract(seed * 7.3) * 2.0 - 1.0);
          float sp = 25.0 + uFlyK * ex * (0.65 + fract(seed * 5.1) * 0.70);
          vx = dir.x * sp + tn.x * 40.0 * f;
          vy = dir.y * sp + tn.y * 40.0 * f;
          vz = 15.0 + uLiftK * ex * (0.60 + fract(seed * 3.9) * 0.70);
          ang = seed * 6.2831853;
          z = 0.0; hp = 0.0; rest = 0.0;
          st = 1.0;
        }
      }
    }
  } else if (st < 1.5) {
    // полёт: экранные координаты, скролл не тащит — только толкает как течение.
    // Импульс от скролла зависит от высоты: 0 на дне, до uScrollK на высоте 1 и выше.
    px += vx * dt; py += vy * dt;
    z += vz * dt;
    vz -= uGrav * dt;
    float hz = clamp(z / hx, 0.0, 1.0);
    float f = exp(-dragAt(hz, uDragGround, uDragAir) * dt);
    vx *= f; vy *= f; vz *= f;
    float sk = uScrollK * hz;
    vy -= uScrollVel * sk * dt;                     // в основном по вертикали
    float rndL = fract(sin(seed * 513.7 + uTime * 7.13) * 43758.5453);
    vx += (rndL - 0.5) * abs(uScrollDelta) * 3.0 * sk;   // случайность по горизонтали
    ang += (fract(seed * 13.7) - 0.5) * 16.0 * dt;
    // левый и правый край монитора — стена; вверх и вниз частица улетает свободно
    if (px < 2.0) { px = 2.0; if (vx < 0.0) { vx = -vx * 0.6; vy *= 0.85; } }
    if (px > uRes.x - 2.0) { px = uRes.x - 2.0; if (vx > 0.0) { vx = -vx * 0.6; vy *= 0.85; } }
    // врезается в элементы интерфейса: отскок по нормали маски
    float ms = maskAt(vec2(px, py));
    if (ms > 0.35) {
      float gx = maskAt(vec2(px + 4.0, py)) - maskAt(vec2(px - 4.0, py));
      float gy = maskAt(vec2(px, py + 4.0)) - maskAt(vec2(px, py - 4.0));
      vec2 n = -vec2(gx, gy);
      float nl = length(n);
      n = nl > 1e-4 ? n / nl : vec2(0.0, -1.0);
      px += n.x * 4.0; py += n.y * 4.0;
      float vn = vx * n.x + vy * n.y;
      if (vn < 0.0) { vx -= 1.55 * vn * n.x; vy -= 1.55 * vn * n.y; vx *= 0.78; vy *= 0.78; }
    }
    if (z <= 0.0 && vz < 0.0) {
      z = 0.0; st = 2.0; vx = 0.0; vy = 0.0; vz = 0.0;
      rest = uRestMin + fract(seed * 23.1) * (uRestMax - uRestMin);   // лежит на дне
    }
  } else if (st < 2.5) {
    // лежит на поле неподвижно и едет вместе с полем (поле движется под наблюдателем)
    py -= uScrollDelta;
    z = 0.0; vx = 0.0; vy = 0.0; vz = 0.0; ang = 0.0;
    rest -= dt;
    if (rest <= 0.0) { rest = 0.0; st = 3.0; }
  } else {
    // возврат домой: сразу и по x, и по y (дугой), высота стремится к 1; у дома цель
    // высоты падает до 0 — последние landR px частица приземляется точно в свой дом.
    // Далеко от дома (dl > farR) — без притяжения 1/d²: постоянная скорость farV к дому;
    // рядом с домом — притяжение (растёт к дому, с потолком pullMax), сопротивление и течение.
    vec2 d0 = home - vec2(px, py);
    float dl = length(d0);
    vec2 dir = dl > 0.001 ? d0 / dl : vec2(0.0);
    float zT = clamp(dl / max(uLandR, 1.0), 0.0, 1.0) * hx;
    z += (zT - z) * (1.0 - exp(-uRiseK * dt));
    if (dl > uFarR) {
      // далёкая частица: просто постоянная скорость к дому (никаких acc/drag/скролла)
      vx = dir.x * uFarV; vy = dir.y * uFarV;
    } else {
      // близко к дому: притяжение растёт к дому (∼ 1/d², с потолком), сопротивление — по высоте
      float dd = max(dl, 6.0);
      float acc = min(uPull / (dd * dd), uPullMax);
      vx += dir.x * acc * dt; vy += dir.y * acc * dt;
      float h2 = clamp(z / hx, 0.0, 1.0);
      float f2 = exp(-dragAt(h2, uDragGround, uDragAir) * dt);
      vx *= f2; vy *= f2;
      float sk2 = uScrollK * h2;
      vy -= uScrollVel * sk2 * dt;
      float rndL2 = fract(sin(seed * 513.7 + uTime * 7.13) * 43758.5453);
      vx += (rndL2 - 0.5) * abs(uScrollDelta) * 3.0 * sk2;
      float spd = length(vec2(vx, vy));
      if (spd > 1400.0) { vx *= 1400.0 / spd; vy *= 1400.0 / spd; }
    }
    float ox = px, oy = py;
    px += vx * dt; py += vy * dt;
    ang *= exp(-6.0 * dt);
    // приземление: дом рядом или проскочила его за кадр — садится точно в дом
    float dl1 = length(home - vec2(px, py));
    bool passed = dot(vec2(px - ox, py - oy), d0) >= dot(d0, d0) - 0.0001;
    if (dl1 < 1.5 || passed) {
      px = home.x; py = home.y; z = 0.0; st = 0.0; vx = 0.0; vy = 0.0; vz = 0.0; ang = 0.0;
      hp = 0.0; rest = 0.0;   // вернулась с нулевым здоровьем — дальше оно восстанавливается само
    }
  }
  oP = vec4(px, py, z, st);
  oV = vec4(vx, vy, vz, ang);
  oH = vec4(hp, rest, 0.0, 0.0);
}`;
  // ---- рисование обломков (инстансы по слотам участков; неактивные и прилипшие выпрыгивают сразу)
  var VS_PART = `#version 300 es
precision highp float;
uniform sampler2D uP;
uniform sampler2D uV;
uniform sampler2D uSlot;
uniform sampler2D uMask;
uniform vec2 uRes;
uniform vec2 uGrid;       // (чешуек в участке, слотов)
uniform float uHPx, uGrowK;
out vec2 vLoc;
out float vSeed;
out float vZ;
out float vAng;
${NOISE}
${COMMON}
${PCOMMON}
void main(){
  int id = gl_InstanceID;
  int local = id % int(uGrid.x);
  int slot = id / int(uGrid.x);
  ivec2 tc = ivec2(local, slot);
  vec4 S = texelFetch(uSlot, ivec2(slot, 0), 0);
  int c = gl_VertexID;
  float cx = (c == 1 || c == 2 || c == 4) ? 1.0 : 0.0;
  float cy = (c == 2 || c == 4 || c == 5) ? 1.0 : 0.0;
  vec2 l = vec2(cx, cy) * 2.0 - 1.0;
  vLoc = l; vSeed = 0.0; vZ = 0.0; vAng = 0.0;
  if (S.z < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 P = texelFetch(uP, tc, 0);
  if (P.w < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 V = texelFetch(uV, tc, 0);
  float seed = tileSeed(S.x, S.y, local);
  vSeed = seed;
  // под интерфейсом не рисуем: экономим ресурсы (маска человеку не видна)
  vec2 muv = vec2(P.x / uRes.x, 1.0 - P.y / uRes.y);
  if (muv.x > 0.0 && muv.x < 1.0 && muv.y > 0.0 && muv.y < 1.0) {
    if (textureLod(uMask, muv, 0.0).a > 0.30) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  }
  float z = max(P.z, 0.0);
  float ca = cos(V.w), sa = sin(V.w);
  vec2 r = vec2(l.x * ca - l.y * sa, l.x * sa + l.y * ca);
  // высота видна размером: на дне обычный, выше — немного крупнее (насыщается)
  float hu = z / max(uHPx, 0.001);
  float sz = tileSize(seed) * (1.0 + uGrowK * (hu / (hu + 2.0)));
  vec2 sp = vec2(P.x, P.y) + r * sz;
  vec2 ndc = vec2(sp.x / uRes.x * 2.0 - 1.0, 1.0 - sp.y / uRes.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  vZ = z; vAng = V.w;
}`;

  var FS_PART = `#version 300 es
precision highp float;
in vec2 vLoc;
in float vSeed;
in float vZ;
in float vAng;
out vec4 o;
${NOISE}
${COMMON}
${SHARD}
void main(){
  float sd = shard(vLoc, vSeed);
  if (sd > 0.05) discard;
  float aa = 1.0 - smoothstep(-0.035, 0.05, sd);
  float d = max(-sd, 0.0);
  vec2 lp = vLoc * 3.4 + vSeed * 19.0 + vAng * 0.7;
  float blot = fbm3(lp + 2.0);
  // в полёте обломок переворачивается: то угольная чёрная изнанка, то серая лицевая сторона
  float tum = sin(vAng * 2.2 + vSeed * 17.0);
  float side = smoothstep(-0.35, 0.35, tum);
  vec3 coal = mix(vec3(0.016, 0.016, 0.019), vec3(0.060, 0.058, 0.054), blot);
  vec3 ash  = mix(vec3(0.190, 0.196, 0.205), vec3(0.330, 0.337, 0.350), blot);
  vec3 gr = mix(coal, ash, side);
  gr += (fbm4(lp * 5.0 + 1.3) - 0.5) * 0.032 * (0.4 + side);
  gr += (vnoise(lp * 26.0) - 0.5) * 0.022;
  gr *= 0.86 + 0.20 * sin(vAng * 1.7 + vSeed * 11.0);
  float edge = smoothstep(0.16, 0.04, d);
  gr *= 1.0 - edge * 0.55;
  gr += vec3(0.090, 0.088, 0.084) * smoothstep(0.24, 0.13, d) * (1.0 - edge) * 0.55;
  o = vec4(gr, aa);
}`;

  // ---- дыры от оторванных чешуек: рисуем на поверхности (в экранных координатах)
  var VS_HOLE = `#version 300 es
precision highp float;
uniform sampler2D uP;
uniform sampler2D uSlot;
uniform sampler2D uMask;
uniform vec2 uRes;
uniform float uScroll;
uniform vec2 uGrid;       // (чешуек в участке, слотов)
out vec2 vLoc;
out float vSeed;
out float vAlpha;
${NOISE}
${COMMON}
${PCOMMON}
void main(){
  int id = gl_InstanceID;
  int local = id % int(uGrid.x);
  int slot = id / int(uGrid.x);
  ivec2 tc = ivec2(local, slot);
  vec4 S = texelFetch(uSlot, ivec2(slot, 0), 0);
  int c = gl_VertexID;
  float cx = (c == 1 || c == 2 || c == 4) ? 1.0 : 0.0;
  float cy = (c == 2 || c == 4 || c == 5) ? 1.0 : 0.0;
  vec2 l = vec2(cx, cy) * 2.0 - 1.0;
  vLoc = l; vSeed = 0.0; vAlpha = 0.0;
  if (S.z < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 P = texelFetch(uP, tc, 0);
  if (P.w < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float seed = tileSeed(S.x, S.y, local);
  vSeed = seed;
  vec2 home = vec2(tileHome(S.x, S.y, local).x, tileHome(S.x, S.y, local).y - uScroll);
  // под интерфейсом не рисуем (маска видна только движку)
  vec2 muv = vec2(home.x / uRes.x, 1.0 - home.y / uRes.y);
  if (muv.x > 0.0 && muv.x < 1.0 && muv.y > 0.0 && muv.y < 1.0) {
    if (textureLod(uMask, muv, 0.0).a > 0.30) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  }
  float sz = tileSize(seed) * 1.04;
  vec2 sp = home + l * sz;
  vec2 ndc = vec2(sp.x / uRes.x * 2.0 - 1.0, 1.0 - sp.y / uRes.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  float a = 1.0;
  if (P.w > 2.5) a = clamp(length(vec2(P.x, P.y) - home) / max(sz, 1.0), 0.0, 1.0);
  vAlpha = a;
}`;

  var FS_HOLE = `#version 300 es
precision highp float;
in vec2 vLoc;
in float vSeed;
in float vAlpha;
out vec4 o;
${NOISE}
${COMMON}
${SHARD}
void main(){
  float sd = shard(vLoc, vSeed);
  if (sd > 0.03) discard;
  float a = (1.0 - smoothstep(-0.02, 0.04, sd)) * vAlpha;
  o = vec4(a, a, a, 1.0);
}`;

  // ---- проверка участков: готов ли участок (все чешуйки прилипли и здоровье 100%) — для отключения симуляции
  var FS_STATUS = `#version 300 es
precision highp float;
uniform sampler2D uP;
uniform sampler2D uH;
uniform sampler2D uSlot;
uniform float uHpMin, uHpMax;
uniform int uTPN;          // чешуек в чанке (cells²)
out vec4 o;
${NOISE}
${COMMON}
${PCOMMON}
void main(){
  int slot = int(gl_FragCoord.x);
  vec4 S = texelFetch(uSlot, ivec2(slot, 0), 0);
  if (S.z < 0.5) { o = vec4(1.0, 0.0, 0.0, 1.0); return; }
  float done = 1.0;
  for (int i = 0; i < 1024; i++) {
    if (i >= uTPN) break;
    vec4 P = texelFetch(uP, ivec2(i, slot), 0);
    vec4 HH = texelFetch(uH, ivec2(i, slot), 0);
    float seed = tileSeed(S.x, S.y, i);
    float hpMax = uHpMin + (uHpMax - uHpMin) * fract(seed * 23.7);
    if (P.w > 0.5) { done = 0.0; break; }      // не прилипла (летит, лежит или возвращается)
    done = min(done, HH.x / max(hpMax, 0.001));
    if (done < 0.98) break;
  }
  o = vec4(clamp(done, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

  // ---- копия состояний при росте ёмкости слотов (новые участки не ограничены числом)
  var FS_COPY = `#version 300 es
precision highp float;
uniform sampler2D uP;
uniform sampler2D uV;
uniform sampler2D uH;
layout(location=0) out vec4 oP;
layout(location=1) out vec4 oV;
layout(location=2) out vec4 oH;
void main(){
  ivec2 tc = ivec2(gl_FragCoord.xy);
  oP = texelFetch(uP, tc, 0);
  oV = texelFetch(uV, tc, 0);
  oH = texelFetch(uH, tc, 0);
}`;

  var FS_BRT = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uPx;
in vec2 vUv;
out vec4 o;
void main(){
  vec3 c = texture(uTex, vUv + uPx * vec2(-0.5, -0.5)).rgb
         + texture(uTex, vUv + uPx * vec2( 0.5, -0.5)).rgb
         + texture(uTex, vUv + uPx * vec2(-0.5,  0.5)).rgb
         + texture(uTex, vUv + uPx * vec2( 0.5,  0.5)).rgb;
  c *= 0.25;
  float br = max(c.r, max(c.g, c.b));
  o = vec4(c * smoothstep(0.50, 0.85, br), 1.0);
}`;

  var FS_BLR = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uDir;
in vec2 vUv;
out vec4 o;
void main(){
  vec3 s = texture(uTex, vUv).rgb * 0.2270270;
  s += (texture(uTex, vUv + uDir * 1.3846).rgb + texture(uTex, vUv - uDir * 1.3846).rgb) * 0.3162162;
  s += (texture(uTex, vUv + uDir * 3.2308).rgb + texture(uTex, vUv - uDir * 3.2308).rgb) * 0.0702703;
  o = vec4(s, 1.0);
}`;

  var FS_FIN = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uRes;
uniform float uTime;
in vec2 vUv;
out vec4 o;
${NOISE}
void main(){
  vec3 s = texture(uScene, vUv).rgb;
  vec3 b = texture(uBloom, vUv).rgb;
  vec3 c = s + b * 1.15;
  c = c / (1.0 + c * 0.10);
  vec3 hi = max(c - 0.78, 0.0);
  c = min(c, vec3(0.78)) + 0.22 * (1.0 - exp(-hi * 1.8));
  c = pow(clamp(c, 0.0, 1.0), vec3(0.94));
  c += (hash21(vUv * uRes + uTime) - 0.5) * (1.4 / 255.0);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

  try {
    // -------------------------------------------------------------- программы
    function mkShader(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        try { console.warn('enginefx: ' + gl.getShaderInfoLog(s)); } catch (e) {}
        gl.deleteShader(s);
        return null;
      }
      return s;
    }
    function mkProg(vs, fs, names, outs) {
      var v = mkShader(gl.VERTEX_SHADER, vs);
      var f = mkShader(gl.FRAGMENT_SHADER, fs);
      if (!v || !f) return null;
      var p = gl.createProgram();
      gl.attachShader(p, v);
      gl.attachShader(p, f);
      gl.linkProgram(p);
      gl.deleteShader(v);
      gl.deleteShader(f);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        try { console.warn('enginefx: ' + gl.getProgramInfoLog(p)); } catch (e) {}
        gl.deleteProgram(p);
        return null;
      }
      var u = {};
      for (var i = 0; i < names.length; i++) u[names[i]] = gl.getUniformLocation(p, names[i]);
      return { p: p, u: u };
    }

    var P_PCB = mkProg(VS_FULL, FS_PCB, ['uRes', 'uTime', 'uScroll']);
    var P_BAKE = mkProg(VS_FULL, FS_BAKE, []);
    var P_SCENE = mkProg(VS_FULL, FS_SCENE, ['uHole', 'uPCB', 'uGraph', 'uRes', 'uScroll']);
    var P_PHYS = mkProg(VS_FULL, FS_PHYS, ['uCells', 'uField', 'uP', 'uV', 'uH', 'uSlot', 'uHit', 'uMask', 'uRes', 'uDt', 'uTime', 'uScroll', 'uScrollDelta', 'uScrollVel', 'uHpMin', 'uHpMax', 'uRegen', 'uFlyK', 'uLiftK', 'uGrav', 'uCore', 'uPull', 'uPullMax', 'uScrollK', 'uDragGround', 'uDragAir', 'uRiseK', 'uLandR', 'uRestMin', 'uRestMax', 'uHPx', 'uFarR', 'uFarV'], ['oP', 'oV', 'oH']);
    var P_PART = mkProg(VS_PART, FS_PART, ['uCells', 'uField', 'uHPx', 'uGrowK', 'uP', 'uV', 'uSlot', 'uMask', 'uRes', 'uGrid']);
    var P_HOLE = mkProg(VS_HOLE, FS_HOLE, ['uCells', 'uField', 'uP', 'uSlot', 'uMask', 'uRes', 'uScroll', 'uGrid']);
    var P_STATUS = mkProg(VS_FULL, FS_STATUS, ['uCells', 'uField', 'uP', 'uH', 'uSlot', 'uHpMin', 'uHpMax', 'uTPN']);
    var P_COPY = mkProg(VS_FULL, FS_COPY, ['uP', 'uV', 'uH'], ['oP', 'oV', 'oH']);
    var P_BRT = mkProg(VS_FULL, FS_BRT, ['uTex', 'uPx']);
    var P_BLR = mkProg(VS_FULL, FS_BLR, ['uTex', 'uDir']);
    var P_FIN = mkProg(VS_FULL, FS_FIN, ['uScene', 'uBloom', 'uRes', 'uTime']);
    if (!P_PCB || !P_BAKE || !P_SCENE || !P_PHYS || !P_PART || !P_HOLE || !P_STATUS || !P_COPY || !P_BRT || !P_BLR || !P_FIN) { grey(); return; }

    // -------------------------------------------------------------- маска объектов страницы
    // Маска живёт в экранных координатах и обновляется синхронно с кадром (без отставания
    // от прокрутки). Человек её не видит. Каналы: альфа — всё, во что бьются частицы
    // (блоки, текст, картинки, значки); R — только сплошные непрозрачные блоки, под которыми
    // можно вообще не считать и не рисовать (экономия); G — текст (для надобности).
    var maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.bindTexture(gl.TEXTURE_2D, null);

    var mcv = document.createElement('canvas');
    var mctx = mcv.getContext('2d');
    PageFx.mask = mcv;   // для отладки: видно, что попало в маску
    var MW = 0, MH = 0, maskItems = null, maskDirty = true, maskNeed = true, maskReady = false, maskScroll = -1;

    function maskResize() {
      var vw = Math.max(2, document.documentElement.clientWidth || window.innerWidth || 2);
      var vh = Math.max(2, window.innerHeight || 2);
      var k = Math.min(1, 640 / Math.max(vw, vh));
      var w = Math.max(16, Math.round(vw * k)), h = Math.max(16, Math.round(vh * k));
      if (w === MW && h === MH) return;
      MW = w; MH = h; mcv.width = w; mcv.height = h;
      maskDirty = true;
    }

    function maskCollect() {
      maskItems = { els: [], texts: [] };
      var root = document.querySelector('.wrap');
      if (!root) return;
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var n;
      while ((n = walker.nextNode())) {
        var raw = n.nodeValue;
        if (!raw || !raw.trim()) continue;
        var pe = n.parentElement;
        if (!pe) continue;
        var cs = null;
        try { cs = getComputedStyle(pe); } catch (e) {}
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;
        var fs = parseFloat(cs.fontSize) || 14;
        var font = (cs.fontStyle && cs.fontStyle !== 'normal' ? cs.fontStyle + ' ' : '') +
                   (cs.fontWeight || '400') + ' ' + fs + 'px ' + (cs.fontFamily || 'sans-serif');
        var tt = cs.textTransform, txt = raw;
        if (tt === 'uppercase') txt = raw.toUpperCase();
        else if (tt === 'lowercase') txt = raw.toLowerCase();
        else if (tt === 'capitalize') txt = raw.replace(/\b([a-z\u0430-\u044f\u0451])/g, function (c) { return c.toUpperCase(); });
        var rng = document.createRange();
        rng.selectNodeContents(n);
        maskItems.texts.push({ rng: rng, txt: txt, font: font, fs: fs });
      }
      var els = root.querySelectorAll('*');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var cs2 = null;
        try { cs2 = getComputedStyle(el); } catch (e) {}
        if (!cs2 || cs2.display === 'none' || cs2.visibility === 'hidden') continue;
        if (parseFloat(cs2.opacity) < 0.05) continue;
        var alpha = 0;
        var mm = (cs2.backgroundColor || '').match(/rgba?\(([^)]+)\)/);
        if (mm) { var parts = mm[1].split(','); alpha = parts.length > 3 ? parseFloat(parts[3]) : 1; }
        var solid = alpha > 0.05 || /^(IMG|CANVAS|SVG|IFRAME|VIDEO|INPUT|BUTTON|PICTURE)$/i.test(el.tagName);
        if (!solid) continue;
        // отсекать рендер (канал R) можно только под гарантированно непрозрачным фоном
        var cull = alpha >= 0.98 && parseFloat(cs2.opacity) >= 0.98 &&
                   !/^(IMG|CANVAS|SVG|IFRAME|VIDEO|INPUT|PICTURE)$/i.test(el.tagName);
        var rad = parseFloat(cs2.borderTopLeftRadius) || 0;
        maskItems.els.push({ el: el, rad: rad, cull: cull });
      }
      // В маску входит только круглая кнопка отладки. Раскрытая панель отладки — нет: она
      // открывается и закрывается поверх страницы, и если маска соберётся, пока она открыта,
      // то после закрытия под панелью оставалась бы область, где частицы не считаются
      // (нет физики) — как раз тот «след меню», который был виден на телефоне.
      var extra = document.querySelectorAll('.dbgbtn');
      for (var j = 0; j < extra.length; j++) {
        if (extra[j].hidden) continue;
        maskItems.els.push({ el: extra[j], rad: 999, cull: false });
      }
    }

    function maskRound(ctx, x, y, w, h, r) {
      r = Math.min(r, w * 0.5, h * 0.5);
      if (r <= 0.5) { ctx.fillRect(x, y, w, h); return; }
      ctx.beginPath();
      ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r);
      ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
      ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r);
      ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r);
      ctx.closePath(); ctx.fill();
    }

    function maskDraw() {
      if (!mctx || !MW || !MH || !maskItems) return false;
      var vw = document.documentElement.clientWidth || window.innerWidth || 1;
      var vh = window.innerHeight || 1;
      var ctx = mctx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, MW, MH);
      ctx.setTransform(MW / vw, 0, 0, MH / vh, 0, 0);   // рисуем в координатах страницы (CSS px)
      ctx.globalAlpha = 1;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      var i, r;
      function rectOf(it) {
        try { r = it.el.getBoundingClientRect(); } catch (e) { return null; }
        if (r.width < 1 || r.height < 1) return null;
        if (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) return null;
        return r;
      }
      // 1) всё, во что бьются частицы, но под чем нельзя не рисовать (альфа = 1)
      ctx.fillStyle = '#000000';
      for (i = 0; i < maskItems.els.length; i++) {
        var it = maskItems.els[i];
        if (it.cull) continue;
        if (!rectOf(it)) continue;
        maskRound(ctx, r.left, r.top, r.width, r.height, it.rad);
      }
      // 2) текст — буквами (альфа = 1, G = 1)
      ctx.fillStyle = '#00ff00';
      for (i = 0; i < maskItems.texts.length; i++) {
        var tx = maskItems.texts[i];
        var rects;
        try { rects = tx.rng.getClientRects(); } catch (e) { continue; }
        if (!rects.length) continue;
        if (rects.length === 1) {
          r = rects[0];
          if (r.width < 1 || r.bottom < 0 || r.top > vh || r.left > vw || r.right < 0) continue;
          ctx.font = tx.font;
          ctx.fillText(tx.txt, r.left, r.top + r.height * 0.5);
        } else {
          for (var k = 0; k < rects.length; k++) {
            r = rects[k];
            if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > vh || r.left > vw || r.right < 0) continue;
            var hh = Math.min(r.height, tx.fs * 1.06);
            maskRound(ctx, r.left, r.top + (r.height - hh) * 0.5, r.width, hh, hh * 0.22);
          }
        }
      }
      // 3) сплошные непрозрачные блоки — последними (R = 1: отсечение рендера)
      ctx.fillStyle = '#ff0000';
      for (i = 0; i < maskItems.els.length; i++) {
        var it2 = maskItems.els[i];
        if (!it2.cull) continue;
        if (!rectOf(it2)) continue;
        maskRound(ctx, r.left, r.top, r.width, r.height, it2.rad);
      }
      return true;
    }

    function maskUpload() {
      if (!maskReady) return;
      try {
        gl.bindTexture(gl.TEXTURE_2D, maskTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mcv);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.bindTexture(gl.TEXTURE_2D, null);
      } catch (e) {}
    }

    // отпечаток маски: прямоугольники всех её элементов в координатах страницы (прокрутка
    // в отпечаток не входит). Нужен, чтобы заметить перемены, о которых не сообщил
    // MutationObserver (загрузился шрифт, сработал CSS-переход, меню сменило вид классом и
    // т. п.): раз в полсекунды сверяем отпечаток и, если он другой, собираем маску заново.
    var maskSig = '', maskTick = 0;
    function maskSignature() {
      if (!maskItems) return '';
      var sy = window.scrollY || window.pageYOffset || 0;
      var s = '', i, r, rc;
      for (i = 0; i < maskItems.els.length; i++) {
        try { r = maskItems.els[i].el.getBoundingClientRect(); } catch (e) { r = null; }
        s += r ? (Math.round(r.left) + ',' + Math.round(r.top + sy) + ',' + Math.round(r.width) + ',' + Math.round(r.height)) : '-';
        s += ';';
      }
      s += '/';
      for (i = 0; i < maskItems.texts.length; i++) {
        try { rc = maskItems.texts[i].rng.getClientRects(); } catch (e) { rc = null; }
        if (!rc || !rc.length) { s += '-;'; continue; }
        r = rc[0];
        s += rc.length + ',' + Math.round(r.left) + ',' + Math.round(r.top + sy) + ',' + Math.round(r.width) + ',' + Math.round(r.height) + ';';
      }
      return s;
    }

    // перерисовать маску прямо сейчас (вызывается из кадра перед отрисовкой — без отставания)
    function maskSync(scrollPx) {
      if (!maskReady) return;
      if (++maskTick >= 30) {   // ~2 раза в секунду: не изменился ли интерфейс
        maskTick = 0;
        var sig = maskSignature();
        if (sig !== maskSig) { maskSig = sig; maskDirty = true; maskNeed = true; }
      }
      if (!maskNeed && scrollPx === maskScroll) return;
      if (maskDirty) { maskDirty = false; maskCollect(); maskSig = maskSignature(); }
      if (maskDraw()) maskUpload();
      maskNeed = false;
      maskScroll = scrollPx;
    }
    function maskTouch(full) {
      if (full) maskDirty = true;
      maskNeed = true;
    }
    PageFx.maskRefresh = function () { maskTouch(true); };

    // -------------------------------------------------------------- цели отрисовки
    var PCB = null, HF = null, SC = null, B1 = null, B2 = null;
    var W = 0, H = 0, PBW = 0, PBH = 0, HFW = 0, HFH = 0, BW = 0, BH = 0;
    // запечённый графит с трещинами: текстура тайлом 1×1 в единицах p (высота экрана),
    // REPEAT и мипы. Перезапекается, только когда меняется сам шум (размер окна, DPR,
    // масштаб буфера/нагрузка) или по запросу PageFx.bake().
    var GR = null, graphDirty = true, graphBakes = 0;

    function target(w, h) {
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      var fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { tex: tex, fbo: fbo, w: w, h: h, ok: ok };
    }
    function drop(t) { if (!t) return; try { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); } catch (e) {} }
    function dropAll() { drop(PCB); drop(HF); drop(SC); drop(B1); drop(B2); drop(GR); PCB = HF = SC = B1 = B2 = GR = null; }

    // текстура для запечённого шума: размер — ближайшая степень двойки к высоте буфера
    // (≈1 тексель на device-пиксель), не больше 2048
    function graphTS(h) {
      var ts = 512;
      while (ts < h && ts < 2048) ts <<= 1;
      return ts;
    }
    function graphTarget(ts) {
      var t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ts, ts, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      var fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return { tex: t, fbo: fbo, ok: ok, ts: ts };
    }
    // запечь графит с трещинами один раз (при старте, после смены размера и по запросу)
    function bakeGraph() {
      if (!GR || !P_BAKE || !GR.ok) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, GR.fbo);
      gl.viewport(0, 0, GR.ts, GR.ts);
      gl.disable(gl.BLEND);
      gl.useProgram(P_BAKE.p);
      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, GR.tex);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      graphDirty = false;
      graphBakes++;
      PageFx.bakes = graphBakes;
      return true;
    }

    // -------------------------------------------------------------- частицы: чанки на GPU
    // Поверхность — процедурные квадраты (CELLS×FIELD) px, в каждом CELLS² чешуек с шагом FIELD px
    // (по умолчанию 16×16 и шаг 2 px — квадрат 32×32 px). FIELD и CELLS — настройки
    // производительности (FX.field, FX.cells): крупнее поле → частицы крупнее и их меньше;
    // меньше чанк → меньше чешуек в чанке (короче проверка готовности). При смене любой
    // из двух буферы состояний пересобираются заново (setGrid).
    // Домашние места считаются из номера чанка и номера чешуйки — таблиц на весь экран нет.
    // Симуляция идёт только по активным чанкам: нажатие включает чанки в невидимом круге и кладёт
    // удар в hit-таблицу; как только все чешуйки чанка прилипли и вылечились до 100% хп — чанк
    // выключается (status-проход + readPixels). Число одновременных чанков не ограничено: при нехватке
    // слотов ёмкость удваивается (состояния переносятся проходом P_COPY).
    var CELLS = 16, FIELD = 2, TPN = CELLS * CELLS, CHUNK = CELLS * FIELD;
    var CAP = 0, NP = 0;
    var partOn = false;
    var pPair = [null, null], pCur = 0;
    var slotTex = null, hitTex = null, ST = null;
    var slotData = null, hitData = null, statusBuf = null;
    var slotOf = {};
    var slotAge = [];      // когда слот получил последний удар (секунды симуляции) — для сторожа
    var simT = 0;          // время симуляции в кадре (то же, что uTime)
    var activeCount = 0;
    var slotDirty = false, anyActive = false, statusTick = 0;
    var lastScrollPx = -1;
    var extF = gl.getExtension('EXT_color_buffer_float');
    var extT = gl.getExtension('EXT_disjoint_timer_query_webgl2');   // честное время GPU (мс), без оглядки на vsync

    function makeFloatTex(w, h) {
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return tex;
    }
    function makeStatePair(cap) {
      var p = makeFloatTex(TPN, cap), v = makeFloatTex(TPN, cap), h = makeFloatTex(TPN, cap);
      var fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, p, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, v, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, h, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { p: p, v: v, h: h, fbo: fbo, ok: ok };
    }
    function dropPair(pr) {
      if (!pr) return;
      try { gl.deleteTexture(pr.p); gl.deleteTexture(pr.v); gl.deleteTexture(pr.h); gl.deleteFramebuffer(pr.fbo); } catch (e) {}
    }
    function makeSmallFloat(cap) {
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, cap, 1, 0, gl.RGBA, gl.FLOAT, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return tex;
    }
    function buildParticles(cap) {
      var np = [makeStatePair(cap), makeStatePair(cap)];
      if (!np[0].ok || !np[1].ok) { dropPair(np[0]); dropPair(np[1]); return false; }
      var ns = makeSmallFloat(cap), nh = makeSmallFloat(cap);
      var nsd = new Float32Array(cap * 4), nhd = new Float32Array(cap * 4);
      if (slotData) { nsd.set(slotData); nhd.set(hitData); }
      // перенести состояния уже активных слотов в новый буфер
      if (partOn && CAP > 0 && pPair[pCur]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, np[0].fbo);
        gl.viewport(0, 0, TPN, CAP);
        gl.disable(gl.BLEND);
        gl.useProgram(P_COPY.p);
        bindT(0, pPair[pCur].p); gl.uniform1i(P_COPY.u.uP, 0);
        bindT(1, pPair[pCur].v); gl.uniform1i(P_COPY.u.uV, 1);
        bindT(2, pPair[pCur].h); gl.uniform1i(P_COPY.u.uH, 2);
        full();
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      var oldPair = pPair;
      pPair = np; pCur = 0;
      if (oldPair[0]) { dropPair(oldPair[0]); dropPair(oldPair[1]); }
      slotTex = ns; hitTex = nh;
      slotData = nsd; hitData = nhd;
      statusBuf = new Uint8Array(cap * 4);
      if (ST) drop(ST);
      ST = target(cap, 1);
      CAP = cap; NP = TPN * cap;
      PageFx.particles = NP;
      slotDirty = true;
      return true;
    }
    if (extF) {
      try {
        if (buildParticles(64)) partOn = true;
      } catch (e) { partOn = false; }
    }
    function uploadSlots() {
      if (!partOn || !slotData) return;
      gl.bindTexture(gl.TEXTURE_2D, slotTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, CAP, 1, 0, gl.RGBA, gl.FLOAT, slotData);
      gl.bindTexture(gl.TEXTURE_2D, hitTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, CAP, 1, 0, gl.RGBA, gl.FLOAT, hitData);
      gl.bindTexture(gl.TEXTURE_2D, null);
      slotDirty = false;
    }
    // запечь шум заново по запросу (отладка, смена параметров самого шума)
    PageFx.bake = function () { if (GR && P_BAKE) return bakeGraph(); graphDirty = true; return false; };
    // отладка: прочитать состояния частиц из видеокарты — для проверок в песочнице
    PageFx.readState = function () {
      if (!partOn || !pPair[pCur]) return null;
      var buf = new Float32Array(NP * 4), bv = new Float32Array(NP * 4), bh = new Float32Array(NP * 4);
      var src = pPair[pCur];
      gl.bindFramebuffer(gl.FRAMEBUFFER, src.fbo);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.readPixels(0, 0, TPN, CAP, gl.RGBA, gl.FLOAT, buf);
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      gl.readPixels(0, 0, TPN, CAP, gl.RGBA, gl.FLOAT, bv);
      gl.readBuffer(gl.COLOR_ATTACHMENT2);
      gl.readPixels(0, 0, TPN, CAP, gl.RGBA, gl.FLOAT, bh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { p: buf, v: bv, hp: bh, n: NP, w: TPN, hh: CAP, cells: CELLS, field: FIELD, slots: Array.prototype.slice.call(slotData) };
    };
    // размер поля и чанка (настройки производительности): пересобрать буферы под новую сетку
    function setGrid(cells, field) {
      if (cells === CELLS && field === FIELD) return;
      CELLS = cells; FIELD = field; TPN = CELLS * CELLS; CHUNK = CELLS * FIELD;
      if (!partOn) return;
      if (pPair[0]) { dropPair(pPair[0]); dropPair(pPair[1]); pPair = [null, null]; }
      if (ST) { drop(ST); ST = null; }
      CAP = 0; NP = 0;
      slotOf = {}; activeCount = 0; anyActive = false; slotDirty = false; statusTick = 0; lastScrollPx = -1;
      slotAge = [];
      slotData = null; hitData = null; statusBuf = null;
      partOn = false;
      if (extF) {
        try { if (buildParticles(64)) partOn = true; } catch (e) { partOn = false; }
      }
    }
    PageFx.setGrid = function (cells, field) {
      var c = Math.max(4, Math.min(32, Math.round(+cells || 16)));
      var f = Math.max(1, Math.min(16, +(field || 2)));
      FX.cells = c; FX.field = f;
      setGrid(c, f);
    };
    // FX.field / FX.cells могут поменять прямо из панели (или из кода) — применяем перед кадром
    function syncGrid() {
      var c = Math.max(4, Math.min(32, Math.round(+FX.cells || 16)));
      var f = Math.max(1, Math.min(16, +FX.field || 2));
      if (c !== CELLS || f !== FIELD) setGrid(c, f);
    }
    PageFx.slotDebug = function () {
      return { capacity: CAP, active: activeCount, slots: Array.prototype.slice.call(slotData || []), status: Array.prototype.slice.call(statusBuf || []) };
    };
    var emptyVAO = gl.createVertexArray();

    function size() {
      var r = cv.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      // площадь внутреннего буфера ограничена сверху (1.9 Мп); «нагрузка» (FX.load, %)
      // умножает её на lq, т.е. 10% — примерно в 10 раз меньше пикселей на всех проходах
      var lq = Math.min(1, Math.max(0.02, (+FX.load || 100) / 100));
      var base = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(1.9e6 / (r.width * r.height)));
      var dpr = Math.max(0.1, base * Math.sqrt(lq));
      var w = Math.max(2, Math.round(r.width * dpr));
      var h = Math.max(2, Math.round(r.height * dpr));
      if (w === W && h === H && SC && GR) return;
      dropAll();
      W = w; H = h;
      cv.width = w; cv.height = h;
      PBW = Math.max(64, w >> 1); PBH = Math.max(36, h >> 1);
      HFW = Math.max(64, w); HFH = Math.max(36, h);   // дыры — в полном разрешении, край тонкий
      BW = Math.max(24, w >> 2); BH = Math.max(16, h >> 2);
      SC = target(W, H);
      PCB = target(PBW, PBH);
      HF = target(HFW, HFH);
      B1 = target(BW, BH);
      B2 = target(BW, BH);
      // размер буфера (а с ним и тайла шума) поменялся — графит надо перезапечь
      GR = graphTarget(graphTS(H));
      graphDirty = true;
    }

    // -------------------------------------------------------------- точка воздействия (нажатие)
    // Нажатие включает участки (тайлы), попавшие в невидимый круг радиуса burstR: им кладётся удар
    // (точка в мировых координатах, радиус, урон). Включаются только участки, пересекающие круг.
    // Позже точку сможет «нажимать» другое событие: PageFx.press(x, y, сила) в экранных CSS-пикселях.
    function fxPress(x, y, power) {
      if (!partOn) return;
      var vw = Math.max(2, document.documentElement.clientWidth || window.innerWidth || 2);
      var vh = Math.max(2, window.innerHeight || 2);
      var scroll = window.scrollY || window.pageYOffset || 0;
      var worldH = Math.max(document.documentElement.scrollHeight || vh, vh);
      var pw = (power === undefined ? 1 : power);
      var R = Math.max(6, FX.burstR * pw);
      var wx = x, wy = y + scroll;
      var maxTx = Math.max(0, Math.ceil(vw / CHUNK) - 1);
      var maxTy = Math.max(0, Math.ceil(worldH / CHUNK) - 1);
      var tx0 = Math.max(0, Math.floor((wx - R) / CHUNK));
      var tx1 = Math.min(maxTx, Math.floor((wx + R) / CHUNK));
      var ty0 = Math.max(0, Math.floor((wy - R) / CHUNK));
      var ty1 = Math.min(maxTy, Math.floor((wy + R) / CHUNK));
      var tiles = [];
      for (var ty = ty0; ty <= ty1; ty++) {
        for (var tx = tx0; tx <= tx1; tx++) {
          var x0 = tx * CHUNK, y0 = ty * CHUNK;
          var nx = wx < x0 ? x0 : (wx > x0 + CHUNK ? x0 + CHUNK : wx);
          var ny = wy < y0 ? y0 : (wy > y0 + CHUNK ? y0 + CHUNK : wy);
          var ddx = wx - nx, ddy = wy - ny;
          if (ddx * ddx + ddy * ddy > R * R) continue;
          var key = tx + ',' + ty;
          if (slotOf[key] === undefined) tiles.push([tx, ty, key]);
        }
      }
      // ёмкость слотов растёт без ограничения (64 → 128 → 256 …), состояния переносятся
      var need = activeCount + tiles.length;
      while (need > CAP) {
        if (!buildParticles(Math.max(64, CAP * 2))) break;
      }
      var wDmg = FX.dmg * pw;
      // удар по всем активным участкам: свободные чешуйки (летящие, лежащие, возвращающиеся)
      // тоже получают силу взрыва, прилипшие — урон
      for (var q = 0; q < CAP; q++) {
        if (slotData[q * 4 + 2] > 0.5) {
          if (slotData[q * 4 + 2] < 1.5) slotData[q * 4 + 2] = 2;
          hitData[q * 4] = wx; hitData[q * 4 + 1] = wy;
          hitData[q * 4 + 2] = R; hitData[q * 4 + 3] = wDmg;
          slotAge[q] = simT;
        }
      }
      // включить новые участки невидимого круга
      for (var k = 0; k < tiles.length; k++) {
        var sl = -1;
        for (var s2 = 0; s2 < CAP; s2++) { if (slotData[s2 * 4 + 2] < 0.5) { sl = s2; break; } }
        if (sl < 0) continue;
        slotOf[tiles[k][2]] = sl;
        activeCount++;
        slotData[sl * 4] = tiles[k][0]; slotData[sl * 4 + 1] = tiles[k][1];
        slotData[sl * 4 + 2] = 3;   // новый участок: чистый лист + удар
        hitData[sl * 4] = wx; hitData[sl * 4 + 1] = wy;
        hitData[sl * 4 + 2] = R; hitData[sl * 4 + 3] = wDmg;
        slotAge[sl] = simT;
        anyActive = true;
      }
      slotDirty = true;
    }
    PageFx.press = fxPress;
    window.addEventListener('pointerdown', function (e) { fxPress(e.clientX, e.clientY, 1); }, { passive: true });

    // -------------------------------------------------------------- рисование
    function full() { gl.bindVertexArray(null); gl.drawArrays(gl.TRIANGLES, 0, 3); }
    function tex(unit, t) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t.tex); }
    function bindT(unit, t) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); }
    function blur(src, dst, dx, dy) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, BW, BH);
      tex(0, src);
      gl.uniform2f(P_BLR.u.uDir, dx, dy);
      full();
    }

    // честное время GPU (EXT_disjoint_timer_query_webgl2): один запрос на кадр, до 4 в полёте.
    // PageFx.gpuMs — сглаженное время GPU на кадр (мс), PageFx.gpuPct — доля от длительности кадра.
    var gpuMs = -1, gpuPending = [], lastLoad = -1;
    function gpuBegin() {
      if (!extT) return null;
      for (var i = gpuPending.length - 1; i >= 0; i--) {
        var q = gpuPending[i];
        if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) {
          var dis = gl.getParameter(extT.GPU_DISJOINT_EXT);
          if (!dis) {
            var ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
            if (isFinite(ms) && ms >= 0) {
              gpuMs = gpuMs < 0 ? ms : gpuMs * 0.8 + ms * 0.2;
              PageFx.gpuMs = gpuMs;
            }
          }
          try { gl.deleteQuery(q); } catch (e) {}
          gpuPending.splice(i, 1);
        }
      }
      if (gpuPending.length >= 4) return null;
      var nq = gl.createQuery();
      gl.beginQuery(extT.TIME_ELAPSED_EXT, nq);
      return nq;
    }
    function gpuEnd(q, dt) {
      if (q) {
        gl.endQuery(extT.TIME_ELAPSED_EXT);
        gpuPending.push(q);
      }
      if (gpuMs >= 0 && dt > 0) PageFx.gpuPct = gpuMs / (dt * 1000) * 100;
    }

    function frame(dt, tm) {
      // «нагрузка» (FX.load, %) изменилась — пересчитать размеры буферов (и запечь шум заново)
      if (FX.load !== lastLoad) { lastLoad = FX.load; size(); }
      // запечь графит с трещинами, если шум поменялся (старт, размер окна/DPR, нагрузка)
      if (graphDirty && GR && P_BAKE) bakeGraph();
      // запрос честного времени GPU на этот кадр
      var tq = gpuBegin();

      var vw = Math.max(2, document.documentElement.clientWidth || window.innerWidth || 2);
      var vh = Math.max(2, window.innerHeight || 2);
      var scrollPx = window.scrollY || window.pageYOffset || 0;
      var scrollH = Math.max(document.documentElement.scrollHeight || vh, vh);

      // прокрутка: дельта и скорость (нужны физике: толчок течением и «дно» для лежащих)
      var scrollDelta = lastScrollPx < 0 ? 0 : scrollPx - lastScrollPx;
      lastScrollPx = scrollPx;
      var scrollVel = dt > 0 ? Math.max(-4000, Math.min(4000, scrollDelta / dt)) : 0;

      // размер поля / чанка поменяли в панели — пересобрать сетку частиц
      syncGrid();
      // маска — здесь же, перед отрисовкой: не отстаёт от прокрутки
      maskSync(scrollPx);
      // сторож: участок, который держится дольше 25 с, сбрасывается на место (режим 3 с нулевым
      // ударом — шейдер кладёт все чешуйки в дом и ставит полное здоровье), чтобы дыра в
      // графите не могла остаться навсегда. Обычно участок выключается сам за 5–15 с.
      simT = tm;
      if (partOn && slotData) {
        for (var sw = 0; sw < CAP; sw++) {
          if (slotData[sw * 4 + 2] < 0.5) continue;
          if (simT - (slotAge[sw] || 0) < 25) continue;
          slotData[sw * 4 + 2] = 3;
          hitData[sw * 4] = 0; hitData[sw * 4 + 1] = 0; hitData[sw * 4 + 2] = 0; hitData[sw * 4 + 3] = 0;
          slotAge[sw] = simT;
          slotDirty = true;
        }
      }
      if (slotDirty) uploadSlots();

      // обрабатываем только строки до последнего занятого слота (неактивные строки шейдер выпрыгивает)
      var usedRows = 0;
      for (var ur = CAP - 1; ur >= 0; ur--) if (slotData[ur * 4 + 2] > 0.5) { usedRows = ur + 1; break; }

      // — физика частиц: считаются только строки активных участков
      if (partOn && anyActive && usedRows > 0 && pPair[pCur]) {
        var src = pPair[pCur], dst = pPair[1 - pCur];
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, TPN, usedRows);
        gl.disable(gl.BLEND);
        gl.useProgram(P_PHYS.p);
        bindT(0, src.p); gl.uniform1i(P_PHYS.u.uP, 0);
        bindT(1, src.v); gl.uniform1i(P_PHYS.u.uV, 1);
        bindT(2, slotTex); gl.uniform1i(P_PHYS.u.uSlot, 2);
        bindT(3, hitTex); gl.uniform1i(P_PHYS.u.uHit, 3);
        bindT(4, maskTex); gl.uniform1i(P_PHYS.u.uMask, 4);
        bindT(5, src.h); gl.uniform1i(P_PHYS.u.uH, 5);
        gl.uniform1i(P_PHYS.u.uCells, CELLS);
        gl.uniform1f(P_PHYS.u.uField, FIELD);
        gl.uniform2f(P_PHYS.u.uRes, vw, vh);
        gl.uniform1f(P_PHYS.u.uDt, dt);
        gl.uniform1f(P_PHYS.u.uTime, tm);
        gl.uniform1f(P_PHYS.u.uScroll, scrollPx);
        gl.uniform1f(P_PHYS.u.uScrollDelta, scrollDelta);
        gl.uniform1f(P_PHYS.u.uScrollVel, scrollVel);
        gl.uniform1f(P_PHYS.u.uHpMin, FX.hpMin);
        gl.uniform1f(P_PHYS.u.uHpMax, FX.hpMax);
        gl.uniform1f(P_PHYS.u.uRegen, FX.regen);
        gl.uniform1f(P_PHYS.u.uFlyK, FX.flyK);
        gl.uniform1f(P_PHYS.u.uLiftK, FX.liftK);
        gl.uniform1f(P_PHYS.u.uGrav, FX.grav);
        gl.uniform1f(P_PHYS.u.uCore, FX.core);
        gl.uniform1f(P_PHYS.u.uPull, FX.pull);
        gl.uniform1f(P_PHYS.u.uPullMax, FX.pullMax);
        gl.uniform1f(P_PHYS.u.uScrollK, FX.scrollK);
        gl.uniform1f(P_PHYS.u.uDragGround, FX.dragGround);
        gl.uniform1f(P_PHYS.u.uDragAir, FX.dragAir);
        gl.uniform1f(P_PHYS.u.uRiseK, FX.riseK);
        gl.uniform1f(P_PHYS.u.uLandR, FX.landR);
        gl.uniform1f(P_PHYS.u.uRestMin, FX.restMin);
        gl.uniform1f(P_PHYS.u.uRestMax, FX.restMax);
        gl.uniform1f(P_PHYS.u.uHPx, FX.hPx);
        gl.uniform1f(P_PHYS.u.uFarR, FX.farR);
        gl.uniform1f(P_PHYS.u.uFarV, FX.farV);
        full();
        pCur = 1 - pCur;
        // удар отработал один кадр — снимаем флаги (2/3 → 1)
        var cleared = false;
        for (var si2 = 0; si2 < usedRows; si2++) {
          if (slotData[si2 * 4 + 2] > 1.5) { slotData[si2 * 4 + 2] = 1; cleared = true; }
        }
        if (cleared) slotDirty = true;

        // — проверка участков: все чешуйки прилипли и здоровье 100% → выключаем участок
        if (++statusTick >= 6) {
          statusTick = 0;
          gl.bindFramebuffer(gl.FRAMEBUFFER, ST.fbo);
          gl.viewport(0, 0, usedRows, 1);
          gl.useProgram(P_STATUS.p);
          bindT(0, pPair[pCur].p); gl.uniform1i(P_STATUS.u.uP, 0);
          bindT(1, slotTex); gl.uniform1i(P_STATUS.u.uSlot, 1);
          bindT(2, pPair[pCur].h); gl.uniform1i(P_STATUS.u.uH, 2);
          gl.uniform1f(P_STATUS.u.uHpMin, FX.hpMin);
          gl.uniform1f(P_STATUS.u.uHpMax, FX.hpMax);
          gl.uniform1i(P_STATUS.u.uCells, CELLS);
          gl.uniform1f(P_STATUS.u.uField, FIELD);
          gl.uniform1i(P_STATUS.u.uTPN, TPN);
          full();
          gl.readPixels(0, 0, usedRows, 1, gl.RGBA, gl.UNSIGNED_BYTE, statusBuf);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          var freed = false;
          for (var sj = 0; sj < usedRows; sj++) {
            var md = slotData[sj * 4 + 2];
            if (md < 0.5) continue;
            if (statusBuf[sj * 4] >= 254) {
              var kk = Math.round(slotData[sj * 4]) + ',' + Math.round(slotData[sj * 4 + 1]);
              delete slotOf[kk];
              slotData[sj * 4] = 0; slotData[sj * 4 + 1] = 0; slotData[sj * 4 + 2] = 0; slotData[sj * 4 + 3] = 0;
              activeCount--;
              freed = true;
            }
          }
          if (freed) slotDirty = true;
          anyActive = activeCount > 0;
        }
      }

      // — дыры от оторванных чешуек (поверхность, едут с прокруткой)
      gl.bindFramebuffer(gl.FRAMEBUFFER, HF.fbo);
      gl.viewport(0, 0, HFW, HFH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (partOn && anyActive && usedRows > 0 && pPair[pCur]) {
        gl.useProgram(P_HOLE.p);
        bindT(0, pPair[pCur].p); gl.uniform1i(P_HOLE.u.uP, 0);
        bindT(1, slotTex); gl.uniform1i(P_HOLE.u.uSlot, 1);
        bindT(2, maskTex); gl.uniform1i(P_HOLE.u.uMask, 2);
        gl.uniform1i(P_HOLE.u.uCells, CELLS);
        gl.uniform1f(P_HOLE.u.uField, FIELD);
        gl.uniform2f(P_HOLE.u.uRes, vw, vh);
        gl.uniform1f(P_HOLE.u.uScroll, scrollPx);
        gl.uniform2f(P_HOLE.u.uGrid, TPN, usedRows);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.bindVertexArray(emptyVAO);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, usedRows * TPN);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
      }

      // — нижний слой: зелёный неон платы (половинное разрешение)
      gl.bindFramebuffer(gl.FRAMEBUFFER, PCB.fbo);
      gl.viewport(0, 0, PBW, PBH);
      gl.useProgram(P_PCB.p);
      gl.uniform2f(P_PCB.u.uRes, W, H);
      gl.uniform1f(P_PCB.u.uTime, tm);
      gl.uniform1f(P_PCB.u.uScroll, scrollPx / vh);
      full();

      // — сборка: плата + запечённый графит + дыры (маски здесь нет — фон сплошной под интерфейсом)
      gl.bindFramebuffer(gl.FRAMEBUFFER, SC.fbo);
      gl.viewport(0, 0, W, H);
      gl.useProgram(P_SCENE.p);
      tex(0, HF); gl.uniform1i(P_SCENE.u.uHole, 0);
      tex(1, PCB); gl.uniform1i(P_SCENE.u.uPCB, 1);
      tex(2, GR); gl.uniform1i(P_SCENE.u.uGraph, 2);
      gl.uniform2f(P_SCENE.u.uRes, W, H);
      gl.uniform1f(P_SCENE.u.uScroll, scrollPx / vh);
      full();

      // — летящие обломки поверх кадра (пока часть чешуек в полёте, рисуем их поверх)
      if (partOn && anyActive && usedRows > 0 && pPair[pCur]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, SC.fbo);
        gl.viewport(0, 0, W, H);
        gl.useProgram(P_PART.p);
        bindT(0, pPair[pCur].p); gl.uniform1i(P_PART.u.uP, 0);
        bindT(1, pPair[pCur].v); gl.uniform1i(P_PART.u.uV, 1);
        bindT(2, slotTex); gl.uniform1i(P_PART.u.uSlot, 2);
        bindT(3, maskTex); gl.uniform1i(P_PART.u.uMask, 3);
        gl.uniform1i(P_PART.u.uCells, CELLS);
        gl.uniform1f(P_PART.u.uField, FIELD);
        gl.uniform1f(P_PART.u.uHPx, FX.hPx);
        gl.uniform1f(P_PART.u.uGrowK, FX.growK);
        gl.uniform2f(P_PART.u.uRes, vw, vh);
        gl.uniform2f(P_PART.u.uGrid, TPN, usedRows);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindVertexArray(emptyVAO);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, usedRows * TPN);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
      }

      // — блум: яркое в четверть размера и размыть в две стороны дважды
      gl.bindFramebuffer(gl.FRAMEBUFFER, B1.fbo);
      gl.viewport(0, 0, BW, BH);
      gl.useProgram(P_BRT.p);
      tex(0, SC); gl.uniform1i(P_BRT.u.uTex, 0);
      gl.uniform2f(P_BRT.u.uPx, 1 / W, 1 / H);
      full();

      gl.useProgram(P_BLR.p);
      gl.uniform1i(P_BLR.u.uTex, 0);
      blur(B1, B2, 1.6 / BW, 0);
      blur(B2, B1, 0, 1.6 / BH);
      blur(B1, B2, 3.6 / BW, 0);
      blur(B2, B1, 0, 3.6 / BH);

      // — на экран: кадр + блум
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.useProgram(P_FIN.p);
      tex(0, SC); gl.uniform1i(P_FIN.u.uScene, 0);
      tex(1, B1); gl.uniform1i(P_FIN.u.uBloom, 1);
      gl.uniform2f(P_FIN.u.uRes, W, H);
      gl.uniform1f(P_FIN.u.uTime, tm);
      full();
      gpuEnd(tq, dt);
    }

    // -------------------------------------------------------------- цикл и паузы
    var raf = 0, last = 0, time = 0, running = false, needSize = true, drawn = false;
    var fCount = 0, fAt = 0;

    function loop(now) {
      raf = 0;
      if (!running) return;
      try {
        if (!fAt) fAt = now;
        fCount += 1;
        if (now - fAt >= 500) { PageFx.fps = fCount * 1000 / (now - fAt); fCount = 0; fAt = now; }
        var dt = last ? Math.min(0.05, Math.max(0.001, (now - last) / 1000)) : 0.016;
        last = now;
        time += dt;
        if (needSize) { needSize = false; size(); }
        if (W && SC) frame(dt, time);
      } catch (e) { stop(); grey(); return; }
      raf = requestAnimationFrame(loop);
    }
    function start() {
      if (needSize) { needSize = false; size(); }
      if (reduced) {
        if (drawn) return;
        drawn = true;
        PageFx.fps = 0;
        try { if (W && SC) frame(0.016, 4.2); } catch (e) { grey(); }
        return;
      }
      drawn = true;
      running = true; last = 0; fCount = 0; fAt = 0;
      raf = requestAnimationFrame(loop);
    }
    function stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; PageFx.fps = 0; fCount = 0; fAt = 0; }

    function updateRun() {
      var want = !document.hidden && !!gl;
      if (want) { if (!running && !(reduced && drawn)) start(); }
      else if (running) stop();
    }

    if (window.ResizeObserver) {
      new ResizeObserver(function () { needSize = true; if (reduced) { drawn = false; if (!document.hidden) start(); } }).observe(cv);
    } else {
      window.addEventListener('resize', function () { needSize = true; });
    }
    document.addEventListener('visibilitychange', updateRun);
    cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); stop(); grey(); });
    window.addEventListener('pagehide', stop);

    size();
    updateRun();

    // маска объектов: собрать, нарисовать и отдать шейдеру; дальше — каждый кадр перед отрисовкой
    if (mctx) {
      maskReady = true;
      maskResize();
      maskCollect();
      maskSig = maskSignature();
      maskDraw();
      maskUpload();
      maskScroll = window.scrollY || window.pageYOffset || 0;
      maskNeed = false;
      window.addEventListener('resize', function () { maskResize(); maskTouch(true); }, { passive: true });
      if (window.MutationObserver) {
        // следим за всей страницей, а не только за .wrap: панель отладки и шапка живут
        // вне него — их появление и скрытие тоже меняет маску
        var maskMO = new MutationObserver(function () { maskTouch(true); });
        maskMO.observe(document.body, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ['hidden', 'class', 'style', 'open', 'disabled', 'aria-hidden', 'inert']
        });
      }
    }
  } catch (err) {
    try { console.warn('enginefx catch: ' + ((err && err.stack) || err)); } catch (e) {}
    grey();
  }
})();

// ---------------------------------------------------------------- отладка в углу: fps фона и параметры фона
  // Кнопка-значок и поля есть только на странице мини-приложения (на главной кнопка
  // отладки своя — только fps движка, полей фона там нет). Поля пишут в PageFx.params,
  // «По умолчанию» возвращает значения PageFx.defaults.
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  var dbgBtn = $('dbgbtn'), dbgList = $('dbglist');
  if (!dbgBtn || !dbgList || !$('fxR')) return;
  var dbgB = $('dbgfpsB'), dbgG = $('dbgfpsG'), dbgTimer = 0;
  function fpsText(v) {
    if (!(v > 0) || !isFinite(v)) return '—';
    var fps = (typeof t === 'function') ? t('pagefx.debug.fps', 'fps') : 'fps';
    return Math.round(v) + ' ' + fps;
  }
  function bgFps() {
    try { return (window.PageFx && window.PageFx.fps) || 0; } catch (e) { return 0; }
  }
  function gpuText() {
    var P = window.PageFx || {};
    var m = P.gpuMs;
    if (!(m >= 0) || !isFinite(m)) return '—';
    var pct = (P.gpuPct >= 0) ? Math.round(P.gpuPct) + '%' : '—';
    var ms = (typeof t === 'function') ? t('pagefx.debug.ms', 'ms') : 'ms';
    return m.toFixed(2) + ' ' + ms + ' · ' + pct;
  }
  function dbgUpdate() { if (dbgB) dbgB.textContent = fpsText(bgFps()); if (dbgG) dbgG.textContent = gpuText(); }
  var fxFields = [['fxR', 'burstR'], ['fxDmg', 'dmg'], ['fxHpMin', 'hpMin'], ['fxHpMax', 'hpMax'],
    ['fxRegen', 'regen'], ['fxFlyK', 'flyK'], ['fxLiftK', 'liftK'], ['fxGrav', 'grav'], ['fxCore', 'core'],
    ['fxPull', 'pull'], ['fxPullMax', 'pullMax'], ['fxFarR', 'farR'], ['fxFarV', 'farV'], ['fxScrollK', 'scrollK'], ['fxDragG', 'dragGround'],
    ['fxDragA', 'dragAir'], ['fxRiseK', 'riseK'], ['fxLandR', 'landR'], ['fxRestMin', 'restMin'],
    ['fxRestMax', 'restMax'], ['fxHPx', 'hPx'], ['fxGrowK', 'growK'], ['fxField', 'field'], ['fxCells', 'cells'],
    ['fxLoad', 'load']];
  function fxParams() { try { return window.PageFx && window.PageFx.params; } catch (e) { return null; } }
  function fxFill() {
    var p = fxParams(); if (!p) return;
    for (var i = 0; i < fxFields.length; i++) {
      var el = $(fxFields[i][0]); if (!el || document.activeElement === el) continue;
      var v = +p[fxFields[i][1]];
      if (isFinite(v)) el.value = +v.toFixed(3);
    }
  }
  (function fxBind() {
    for (var i = 0; i < fxFields.length; i++) (function (id, key) {
      var el = $(id); if (!el) return;
      el.addEventListener('input', function () {
        var p = fxParams(); if (!p) return;
        var v = parseFloat(el.value);
        if (isFinite(v)) p[key] = v;
      });
      el.addEventListener('change', function () {
        var p = fxParams(); if (!p) return;
        if (!isFinite(parseFloat(el.value))) el.value = +(+p[key]).toFixed(3);
      });
    })(fxFields[i][0], fxFields[i][1]);
  })();
  var resetBtn = $('fxreset');
  if (resetBtn) resetBtn.addEventListener('click', function () {
    var p = fxParams(), d = window.PageFx && window.PageFx.defaults; if (!p || !d) return;
    for (var k in d) if (Object.prototype.hasOwnProperty.call(d, k)) p[k] = d[k];
    fxFill();
  });
  function dbgToggle() {
    var open = dbgList.hidden;
    dbgList.hidden = !open;
    dbgBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    // маска интерфейса: панель открылась/закрылась — пересобрать сразу, не ждав кадра
    try { if (window.PageFx && PageFx.maskRefresh) PageFx.maskRefresh(); } catch (e) {}
    if (open) {
      dbgUpdate();
      fxFill();
      if (!dbgTimer) dbgTimer = setInterval(dbgUpdate, 500);
    } else if (dbgTimer) {
      clearInterval(dbgTimer);
      dbgTimer = 0;
    }
  }
  dbgBtn.addEventListener('click', dbgToggle);
})();