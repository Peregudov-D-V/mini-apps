/* Карта — комната и её существа.
 *
 * Устройство (v2):
 *   существа  — отдельный список (state.map.roster). Существо создаётся один раз
 *               из присеста (раса, чудовище, NPC, мебель) или с пустого листа;
 *               у него есть размер, картинка и лист персонажа — характеристики,
 *               КД, хиты, свойства, способности, предметы.
 *   комната   — имя, тип места, клетчатое поле, клетки (стена, яма, газ), рёбра
 *               клеток (тонкая стена, дверь) и расстановка: каждая запись — это
 *               существо (c) и клетка (x, y), координаты целые.
 *   поле      — существа перетаскиваются на поле из списка под картой; маленькие
 *               (0.25) стекаются в одну клетку, обычное 1, большое 2×2, огромное 3×3.
 *               Существо, уже стоящее на поле, при переносе из списка не двоится,
 *               а меняет место.
 *   вид       — поле условно бесконечно: камера (cam) хранит левый верхний угол окна
 *               в мировых пикселях, масштаб — в cam.z. Узор земли повторяется
 *               плиткой, сетка идёт во все стороны, край комнаты обведён пунктиром.
 *               Мышь: колесо — масштаб, пустое место — сдвиг. Телефон: два пальца —
 *               сдвиг и масштаб, палец по пустому месту — сдвиг.
 *   правка    — выключаемый режим: в нём двигаются предметы (мебель, стены, ямы)
 *               и открыты инструменты, существа стоят; выключен — двигаются только
 *               существа.
 *
 * Настройка комнаты живёт в шапке: кнопка с названием открывает меню (имя, место,
 * размер поля, список комнат, создание/удаление, выгрузка/загрузка файла).
 *
 * Всё поле рисуется на canvas по палитре app.css: ни картинок с сети, ни запросов —
 * приложение работает и с диска.
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var SRD = window.SRD || { themes: [], tokens: {}, articles: [] };
var CAT = window.CAT || { races: [], monsters: [], furniture: [] };

var MIN = 4, MAX = 120;
var STEP = 0.25;
var SIZES = [0.25, 1, 2, 3];
var V = 4;

var BASE = 40;                 /* пикселей на клетку при масштабе 100% */
var ZMIN = 0.3, ZMAX = 3;      /* пределы масштаба */
var TILE = 320;                /* сторона плитки узора земли, пикселей */

var cv, cx, dpr = 1, cell = BASE;
var W = TILE, H = TILE;        /* нужны узорам: на время плитки равны её стороне */
var VW = 0, VH = 0;            /* окно поля в пикселях страницы */
var cam = { x: 0, y: 0, z: 1 };/* левый верхний угол окна в мировых пикселях */
var camRoom = '';              /* комната, под которую настроен вид */
var fitTry = 0;                /* попытки настроить вид, пока окно скрыто */
var tex = null, texSig = '', pat = null, patSig = '';
var drag = null, paint = null, pan = null, pinch = null, bound = false, editing = '';
var ptrs = {};                 /* пальцы и указатели на поле */
var ghost = null, press = null;
var imgs = {};

var KIND_VAR = D.KIND_VAR, KIND_T = D.KIND_T;

var TOOLS = [
  { id: 'select', k: 'dn.map.tool.select' },
  { id: 'wall', k: 'dn.map.terr.wall' },
  { id: 'pit', k: 'dn.map.terr.pit' },
  { id: 'gas', k: 'dn.map.terr.gas' },
  { id: 'ewall', k: 'dn.map.edge.wall' },
  { id: 'edoor', k: 'dn.map.edge.door' },
  { id: 'erase', k: 'dn.map.tool.erase' }
];

/* ---------- мелочи ---------- */

function t(k, fb) { return D.t(k, fb); }
function esc(s) { return D.esc(s); }
function st() { return D.state.map; }
function rooms() { if (!Array.isArray(st().rooms)) st().rooms = []; return st().rooms; }
function cur() { return rooms()[st().sel] || null; }
function roster() { if (!Array.isArray(st().roster)) st().roster = []; return st().roster; }

/* существа, комнаты и листы живут в ядре (app.js) — здесь только их имена */
var uid = D.uid, clamp = D.clamp, sizeCell = D.sizeCell, newRoom = D.newRoom;
var creById = D.creById, ensure = D.ensure, blankSheet = D.blankSheet;
var creatureFrom = D.creatureFrom, cloneCreature = D.cloneCreature, delCreature = D.delCreature;
var catItem = D.catItem, groups = D.groups, oldSheet = D.oldSheet, BACK = D.BACK;
var raceItem = D.raceItem, pickName = D.pickName, nameFor = D.nameFor, markOf = D.markOf;

/* размер поля: клетки заводятся сами, когда их рисуют или ставят на них существо */
function growTo(i, j) {
  var rm = cur();
  if (!rm) return;
  if (i + 1 > rm.cols) rm.cols = Math.min(MAX, i + 1);
  if (j + 1 > rm.rows) rm.rows = Math.min(MAX, j + 1);
}

function selCre() { return creById(roster()[st().csel] && roster()[st().csel].id) || null; }

function hasArticle(id) {
  for (var i = 0; i < SRD.articles.length; i++) if (SRD.articles[i].id === id) return true;
  return false;
}

/* ---------- существа: листы, имена и создание — в ядре ---------- */

/* новое имя по расе и полу существа (кнопка ↻ рядом с именем) */
function rollName(c) {
  D.newName(c);
  save();
  openSheet(c.id);
  renderRoster();
  draw();
}

/* ---------- случайные числа с зерном ---------- */

function seedOf(s) {
  var h = 2166136261;
  s = String(s);
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function rng(seed) {
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- текстуры ---------- */

function blob(g, x, y, r, color, alpha) {
  g.globalAlpha = alpha;
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, r, 0, 6.2832);
  g.fill();
}

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, Math.min(w, h) / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.lineTo(x + w - r, y);
  g.quadraticCurveTo(x + w, y, x + w, y + r);
  g.lineTo(x + w, y + h - r);
  g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  g.lineTo(x + r, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - r);
  g.lineTo(x, y + r);
  g.quadraticCurveTo(x, y, x + r, y);
  g.closePath();
}

function texForest(g, c1, c2, c3, R) {
  g.fillStyle = c2; g.fillRect(0, 0, W, H);
  var n = (W * H) / (cell * cell);

  for (var p = 0; p < n * 0.35; p++)
    blob(g, R() * W, R() * H, cell * (0.5 + R() * 0.9), c3, 0.08 + R() * 0.12);

  var trees = Math.round(n * 0.55);
  for (var i = 0; i < trees; i++) {
    var x = R() * W, y = R() * H, r = cell * (0.18 + R() * 0.26);
    for (var k = 0; k < 4; k++)
      blob(g, x + (R() - 0.5) * r * 1.7, y + (R() - 0.5) * r * 1.7, r * (0.55 + R() * 0.6), c1, 0.16 + R() * 0.20);
  }

  for (var j = 0; j < n * 0.8; j++)
    blob(g, R() * W, R() * H, cell * (0.06 + R() * 0.14), c3, 0.16 + R() * 0.22);

  g.globalAlpha = 0.28;
  g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.06);
  for (var s = 0; s < n * 0.22; s++) {
    var tx = R() * W, ty = R() * H;
    g.beginPath(); g.moveTo(tx, ty); g.lineTo(tx + (R() - 0.5) * cell * 0.5, ty - cell * (0.5 + R() * 0.8)); g.stroke();
  }
  g.globalAlpha = 1;
}

function texCave(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var n = Math.round((W * H) / (cell * cell) * 1.1);
  for (var i = 0; i < n; i++)
    blob(g, R() * W, R() * H, cell * (0.18 + R() * 0.6), R() < 0.55 ? c2 : c3, 0.14 + R() * 0.22);

  g.globalAlpha = 0.5; g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.05);
  for (var k = 0; k < n * 0.3; k++) {
    var x = R() * W, y = R() * H;
    g.beginPath(); g.moveTo(x, y);
    for (var s = 0; s < 3; s++) { x += (R() - 0.5) * cell * 0.8; y += (R() - 0.5) * cell * 0.8; g.lineTo(x, y); }
    g.stroke();
  }
  for (var p = 0; p < n * 0.5; p++)
    blob(g, R() * W, R() * H, cell * (0.03 + R() * 0.05), c3, 0.35 + R() * 0.3);
  g.globalAlpha = 1;
}

function texCity(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var h = cell * 0.34, w = cell * 0.68, row = 0;
  for (var y = 0; y < H; y += h) {
    var off = (row % 2) ? w * 0.5 : 0;
    for (var x = -w; x < W; x += w) {
      g.globalAlpha = 0.45 + R() * 0.5;
      g.fillStyle = R() < 0.5 ? c2 : c3;
      roundRect(g, x + off + 1, y + 1, w - 2, h - 2, Math.min(4, h * 0.25));
      g.fill();
    }
    row++;
  }
  g.globalAlpha = 1;
}

function texHall(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var ph = cell * 0.5;
  for (var y = 0; y < H; y += ph) {
    var x = -cell * R();
    while (x < W) {
      var len = cell * (0.9 + R() * 1.5);
      g.globalAlpha = 0.35 + R() * 0.4;
      g.fillStyle = R() < 0.5 ? c2 : c3;
      g.fillRect(x + 1, y + 1, len - 2, ph - 2);
      g.globalAlpha = 0.14;
      g.fillStyle = c1;
      g.fillRect(x + 1, y + ph * 0.5, len - 2, 1);
      x += len;
    }
  }
  g.globalAlpha = 1;
}

function texCrypt(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var cols = Math.max(1, Math.round(W / cell)), rows = Math.max(1, Math.round(H / cell));
  for (var y = 0; y < rows; y++) {
    for (var x = 0; x < cols; x++) {
      g.globalAlpha = 0.35 + R() * 0.35;
      g.fillStyle = R() < 0.5 ? c2 : c3;
      g.fillRect(x * cell + 1.5, y * cell + 1.5, cell - 3, cell - 3);
      g.globalAlpha = 0.20;
      g.fillStyle = c1;
      g.fillRect(x * cell + 2, y * cell + cell * 0.5, cell - 4, 1);
    }
  }
  var n = Math.round((W * H) / (cell * cell) * 0.6);
  for (var i = 0; i < n; i++)
    blob(g, R() * W, R() * H, cell * 0.05 + R() * cell * 0.09, c3, 0.2 + R() * 0.25);
  g.globalAlpha = 0.35; g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.045);
  for (var k = 0; k < n * 0.33; k++) {
    var px = R() * W, py = R() * H;
    g.beginPath(); g.moveTo(px, py);
    g.lineTo(px + (R() - 0.5) * cell, py + (R() - 0.5) * cell);
    g.stroke();
  }
  g.globalAlpha = 1;
}

function texCoast(g, c1, c2, c3, R) {
  g.fillStyle = c2; g.fillRect(0, 0, W, H);
  var n = Math.round((W * H) / (cell * cell) * 0.35);
  for (var i = 0; i < n; i++)
    blob(g, R() * W, R() * H, cell * (0.1 + R() * 0.25), c1, 0.08 + R() * 0.12);
  g.strokeStyle = c3; g.lineWidth = Math.max(1, cell * 0.06);
  for (var y = cell * 0.4; y < H; y += cell * 0.72) {
    g.globalAlpha = 0.3 + (y / H) * 0.25;
    g.beginPath();
    for (var x = 0; x <= W; x += cell * 0.25) {
      var yy = y + Math.sin(x / (cell * 1.7) + y * 0.2) * cell * 0.09;
      if (x === 0) g.moveTo(x, yy); else g.lineTo(x, yy);
    }
    g.stroke();
  }
  g.globalAlpha = 1;
}

var TEX = { forest: texForest, cave: texCave, city: texCity, hall: texHall, crypt: texCrypt, coast: texCoast };

function themeOf(id) {
  for (var i = 0; i < SRD.themes.length; i++) if (SRD.themes[i].id === id) return SRD.themes[i];
  return SRD.themes[0] || { id: 'cave', t: 'Cave', vars: ['k1', 'k2', 'k3'] };
}

/* Плитка узора земли: квадрат TILE×TILE при масштабе 100%. Такой плиткой
   застилается всё видимое окно, куда бы ни увели карту. */
function texture(rm) {
  var th = themeOf(rm.type);
  var v = th.vars;
  var c1 = D.cssv('--' + v[0]), c2 = D.cssv('--' + v[1]), c3 = D.cssv('--' + v[2]);
  var sig = [th.id, c1, c2, c3].join('|');
  if (tex && texSig === sig) return tex;

  var savedW = W, savedH = H, savedCell = cell;
  W = TILE; H = TILE; cell = BASE;

  var c = document.createElement('canvas');
  c.width = TILE; c.height = TILE;
  var g = c.getContext('2d');
  var R = rng(seedOf(th.id));

  g.fillStyle = c2; g.fillRect(0, 0, TILE, TILE);
  for (var y = 0; y < TILE; y += cell) {
    for (var x = 0; x < TILE; x += cell) {
      var r = R();
      g.globalAlpha = 0.05 + r * 0.09;
      g.fillStyle = r < 0.4 ? c1 : (r < 0.75 ? c3 : c2);
      g.fillRect(x, y, cell, cell);
    }
  }
  g.globalAlpha = 1;

  (TEX[th.id] || texCave)(g, c1, c2, c3, R);

  W = savedW; H = savedH; cell = savedCell;
  tex = c; texSig = sig; pat = null; patSig = '';
  return c;
}

/* застелить всё окно плиткой: узор с повтором и сдвигом по камере */
function backdrop(rm) {
  var tile = texture(rm);
  var k = cell / BASE;
  if (patSig !== texSig + '|' + cell) {
    pat = null;
    try {
      pat = cx.createPattern(tile, 'repeat');
      if (pat && pat.setTransform && window.DOMMatrix) pat.setTransform(new DOMMatrix([k, 0, 0, k, 0, 0]));
    } catch (e) { pat = null; }
    patSig = texSig + '|' + cell;
  }
  if (pat) {
    cx.fillStyle = pat;
    cx.fillRect(cam.x - 1, cam.y - 1, VW + 2, VH + 2);
    return;
  }
  var s = TILE * k, x0 = Math.floor(cam.x / s) * s, y0 = Math.floor(cam.y / s) * s;
  for (var y = y0; y < cam.y + VH; y += s)
    for (var x = x0; x < cam.x + VW; x += s) cx.drawImage(tile, x, y, s, s);
}

/* ---------- отрисовка поля ---------- */

function drawGrid(rm) {
  var ink = D.cssv('--map-ink'), ink2 = D.cssv('--map-ink2');
  var x, y;
  var i0 = Math.floor(cam.x / cell), i1 = Math.ceil((cam.x + VW) / cell);
  var j0 = Math.floor(cam.y / cell), j1 = Math.ceil((cam.y + VH) / cell);

  if (cell >= 7) {
    cx.strokeStyle = ink; cx.lineWidth = 1;
    cx.beginPath();
    for (x = i0; x <= i1; x++) {
      if (x % 5 === 0) continue;
      cx.moveTo(Math.round(x * cell) + 0.5, cam.y); cx.lineTo(Math.round(x * cell) + 0.5, cam.y + VH);
    }
    for (y = j0; y <= j1; y++) {
      if (y % 5 === 0) continue;
      cx.moveTo(cam.x, Math.round(y * cell) + 0.5); cx.lineTo(cam.x + VW, Math.round(y * cell) + 0.5);
    }
    cx.stroke();
  }

  if (cell * 5 < 14) return;
  cx.strokeStyle = ink2;
  cx.beginPath();
  for (x = i0 - (((i0 % 5) + 5) % 5); x <= i1; x += 5) {
    cx.moveTo(Math.round(x * cell) + 0.5, cam.y); cx.lineTo(Math.round(x * cell) + 0.5, cam.y + VH);
  }
  for (y = j0 - (((j0 % 5) + 5) % 5); y <= j1; y += 5) {
    cx.moveTo(cam.x, Math.round(y * cell) + 0.5); cx.lineTo(cam.x + VW, Math.round(y * cell) + 0.5);
  }
  cx.stroke();
}

function drawTerrain(rm) {
  var wall = D.cssv('--wall'), wall2 = D.cssv('--wall2');
  var pit = D.cssv('--pit'), pit2 = D.cssv('--pit2'), gas = D.cssv('--gas');
  var s = Math.max(1, cell * 0.07);

  for (var key in rm.cells) {
    if (!Object.prototype.hasOwnProperty.call(rm.cells, key)) continue;
    var p = key.split(','), i = +p[0], j = +p[1], v = rm.cells[key];
    if (i < 0 || j < 0 || i >= rm.cols || j >= rm.rows) continue;
    var x = i * cell, y = j * cell;

    if (v === 'wall') {
      cx.fillStyle = wall; cx.fillRect(x, y, cell, cell);
      cx.strokeStyle = wall2; cx.lineWidth = s;
      cx.strokeRect(x + s * 0.5, y + s * 0.5, cell - s, cell - s);
      cx.globalAlpha = 0.45;
      var hh = cell / 2;
      cx.beginPath();
      cx.moveTo(x, y + hh); cx.lineTo(x + cell, y + hh);
      cx.moveTo(x + cell * 0.38, y); cx.lineTo(x + cell * 0.38, y + hh);
      cx.moveTo(x + cell * 0.68, y + hh); cx.lineTo(x + cell * 0.68, y + cell);
      cx.stroke();
      cx.globalAlpha = 1;
    } else if (v === 'pit') {
      var g = cx.createRadialGradient(x + cell / 2, y + cell / 2, cell * 0.08, x + cell / 2, y + cell / 2, cell * 0.74);
      g.addColorStop(0, pit); g.addColorStop(1, pit2);
      cx.fillStyle = g; cx.fillRect(x, y, cell, cell);
      cx.strokeStyle = pit2; cx.lineWidth = Math.max(1, s * 1.3);
      cx.strokeRect(x + s * 0.7, y + s * 0.7, cell - s * 1.4, cell - s * 1.4);
    } else if (v === 'gas') {
      cx.save();
      cx.globalAlpha = 0.4; cx.fillStyle = gas;
      cx.fillRect(x, y, cell, cell);
      cx.globalAlpha = 0.55;
      cx.beginPath(); cx.arc(x + cell * 0.35, y + cell * 0.4, cell * 0.3, 0, 6.2832); cx.fill();
      cx.beginPath(); cx.arc(x + cell * 0.7, y + cell * 0.66, cell * 0.22, 0, 6.2832); cx.fill();
      cx.restore();
    }
  }
}

/* ребро: {i, j, s} — «e» вертикальная черта в точке x = i, «n» — горизонтальная в y = j */
function drawEdges(rm) {
  var wall = D.cssv('--wall2'), ink = D.cssv('--wall'), door = D.cssv('--door');
  var w = Math.max(2, cell * 0.14);
  cx.lineCap = 'round';
  for (var e = 0; e < rm.edges.length; e++) {
    var ed = rm.edges[e];
    var ax, ay, bx, by;
    if (ed.s === 'e') { ax = ed.i * cell; ay = ed.j * cell; bx = ax; by = ay + cell; }
    else { ax = ed.i * cell; ay = ed.j * cell; bx = ax + cell; by = ay; }

    var dx = bx - ax, dy = by - ay;
    var len = Math.sqrt(dx * dx + dy * dy) || 1;
    var ux = dx / len, uy = dy / len;

    if (ed.t === 'door') {
      var g = Math.min(len * 0.22, cell * 0.22);
      cx.strokeStyle = wall; cx.lineWidth = w;
      cx.beginPath(); cx.moveTo(ax, ay); cx.lineTo(ax + ux * g, ay + uy * g); cx.stroke();
      cx.beginPath(); cx.moveTo(bx, by); cx.lineTo(bx - ux * g, by - uy * g); cx.stroke();

      var ex = ax + ux * g, ey = ay + uy * g;
      var nl = len - g * 2;
      var lx = -uy, ly = ux;
      cx.strokeStyle = door;
      cx.lineWidth = Math.max(1.6, w * 0.55);
      cx.beginPath(); cx.moveTo(ex, ey); cx.lineTo(ex + lx * nl, ey + ly * nl); cx.stroke();
      cx.globalAlpha = 0.6;
      cx.beginPath();
      cx.arc(ex, ey, nl, Math.atan2(ly, lx), Math.atan2(uy, ux), true);
      cx.stroke();
      cx.globalAlpha = 1;
    } else {
      cx.strokeStyle = ink;
      cx.lineWidth = w * 1.5;
      cx.beginPath(); cx.moveTo(ax, ay); cx.lineTo(bx, by); cx.stroke();
      cx.strokeStyle = wall;
      cx.lineWidth = w * 0.7;
      cx.beginPath(); cx.moveTo(ax, ay); cx.lineTo(bx, by); cx.stroke();
    }
  }
  cx.lineCap = 'butt';
}

/* ---------- фишки: место, размер, картинка ---------- */

var QUAD = [[0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]];

function isSmall(c) { return c && c.w <= 0.25 && c.h <= 0.25; }

function smallIndex(t) {
  var rm = cur(), n = 0;
  for (var i = 0; i < rm.objs.length; i++) {
    var o = rm.objs[i];
    if (o === t) break;
    var c = creById(o.c);
    if (isSmall(c) && o.x === t.x && o.y === t.y) n++;
  }
  return n;
}

function tokenGeom(t) {
  var c = creById(t.c);
  var d = D.effDims(c);                 /* повёрнутая мебель занимает другие клетки */
  var box = { x: t.x * cell, y: t.y * cell, w: d.w * cell, h: d.h * cell };
  if (isSmall(c)) {
    var q = QUAD[smallIndex(t) % 4];
    return { c: c, box: box, x: (t.x + q[0]) * cell, y: (t.y + q[1]) * cell, r: cell * 0.16, small: true };
  }
  return { c: c, box: box, x: box.x + box.w / 2, y: box.y + box.h / 2, r: Math.min(box.w, box.h) / 2 * 0.94, small: false };
}

function imgFor(src) {
  var im = imgs[src];
  if (!im) {
    im = imgs[src] = new Image();
    im.onload = function () { draw(); };
    im.src = src;
  }
  return im;
}

function drawToken(t, sel) {
  var g = tokenGeom(t), c = g.c;
  if (!c) return;
  var fill = D.cssv(KIND_VAR[c.kind] || '--tok-o');
  var ink = D.cssv('--ink'), paper = D.cssv('--panel');

  /* четверть клетки — маленькая круглая фишка в углу клетки */
  if (g.small) {
    cx.save();
    cx.shadowColor = 'rgba(0,0,0,.45)';
    cx.shadowBlur = Math.max(3, cell * 0.14);
    cx.shadowOffsetY = Math.max(1, cell * 0.06);
    cx.fillStyle = fill;
    cx.beginPath(); cx.arc(g.x, g.y, g.r, 0, 6.2832); cx.fill();
    cx.restore();
    if (c.icon) {
      var ims = imgFor(c.icon);
      if (ims.complete && ims.naturalWidth) {
        cx.save();
        cx.beginPath(); cx.arc(g.x, g.y, g.r, 0, 6.2832); cx.clip();
        cx.drawImage(ims, g.x - g.r, g.y - g.r, g.r * 2, g.r * 2);
        cx.restore();
      }
    } else {
      cx.fillStyle = paper;
      cx.font = '600 ' + Math.round(Math.max(8, g.r * 1.4)) + 'px Georgia, "Times New Roman", serif';
      cx.textAlign = 'center'; cx.textBaseline = 'middle';
      cx.fillText(markOf(c), g.x, g.y + 1);
    }
    return;
  }

  var isF = c.kind === 'furn';
  var cw = c.w * cell, ch = c.h * cell;      /* размер до поворота */
  var rot = (((+c.rot || 0) % 360) + 360) % 360;
  var rr = Math.min(cell * 0.18, Math.min(cw, ch) * 0.3);
  var r = Math.min(cw, ch) / 2 * 0.94;
  var hw = cw / 2, hh = ch / 2;

  cx.save();
  cx.translate(g.box.x + g.box.w / 2, g.box.y + g.box.h / 2);
  if (rot) cx.rotate(rot * Math.PI / 180);

  cx.save();
  cx.shadowColor = 'rgba(0,0,0,.45)';
  cx.shadowBlur = Math.max(3, cell * 0.14);
  cx.shadowOffsetY = Math.max(1, cell * 0.06);
  cx.fillStyle = fill;
  if (isF) { roundRect(cx, -hw + 2, -hh + 2, cw - 4, ch - 4, rr); cx.fill(); }
  else { cx.beginPath(); cx.arc(0, 0, r, 0, 6.2832); cx.fill(); }
  cx.restore();

  if (c.icon) {
    cx.save();
    if (isF) roundRect(cx, -hw + 2, -hh + 2, cw - 4, ch - 4, rr);
    else { cx.beginPath(); cx.arc(0, 0, r, 0, 6.2832); }
    cx.clip();
    var im = imgFor(c.icon);
    if (im.complete && im.naturalWidth) {
      if (isF) cx.drawImage(im, -hw + 2, -hh + 2, cw - 4, ch - 4);
      else cx.drawImage(im, -r, -r, r * 2, r * 2);
    }
    cx.restore();
  } else {
    cx.fillStyle = paper;
    cx.font = '600 ' + Math.round(Math.max(9, Math.min(cw, ch) * 0.5)) + 'px Georgia, "Times New Roman", serif';
    cx.textAlign = 'center';
    cx.textBaseline = 'middle';
    cx.fillText(markOf(c), 0, Math.max(0, Math.min(cw, ch) * 0.02));
  }

  cx.lineWidth = Math.max(1, cell * 0.045);
  cx.strokeStyle = ink;
  cx.globalAlpha = 0.55;
  if (isF) { roundRect(cx, -hw + 2, -hh + 2, cw - 4, ch - 4, rr); cx.stroke(); }
  else { cx.beginPath(); cx.arc(0, 0, r, 0, 6.2832); cx.stroke(); }
  cx.globalAlpha = 1;

  cx.restore();

  if (sel) {
    var b = g.box;
    cx.save();
    cx.setLineDash([Math.max(3, cell * 0.12), Math.max(2, cell * 0.08)]);
    cx.strokeStyle = D.cssv('--gold');
    cx.lineWidth = Math.max(1.5, cell * 0.07);
    cx.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);
    cx.restore();
  }
}

function draw() {
  if (!cx) return;
  var rm = cur();
  if (!rm) return;
  cx.setTransform(dpr, 0, 0, dpr, -cam.x * dpr, -cam.y * dpr);
  cx.clearRect(cam.x, cam.y, VW, VH);
  backdrop(rm);
  drawTerrain(rm);
  if (st().grid !== false) drawGrid(rm);
  drawEdges(rm);

  var order = rm.objs.slice();
  order.sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
  for (var i = 0; i < order.length; i++) drawToken(order[i], order[i] === rm.objs[rm.sel]);
}

/* ---------- вид: окно, масштаб, сдвиг ---------- */

function setZoom(z) {
  cam.z = clamp(z, ZMIN, ZMAX);
  cell = Math.max(6, Math.round(BASE * cam.z));
}

/* масштаб вокруг точки окна (sx, sy — пиксели от левого верхнего угла) */
function zoomAt(z, sx, sy) {
  var wx = (sx + cam.x) / cell, wy = (sy + cam.y) / cell;
  setZoom(z);
  cam.x = wx * cell - sx;
  cam.y = wy * cell - sy;
}

function syncZoom() {
  var lab = document.getElementById('zoomLab');
  if (lab) lab.textContent = Math.round(cam.z * 100) + '%';
}

/* комната целиком в окно: по её содержимому, но не ближе 10×7 клеток */
function fitView(redraw) {
  var rm = cur();
  if (!rm) return;
  if (!VW || !VH) { VW = 320; VH = 240; }
  var b = D.bounds(rm) || { i0: 0, j0: 0, i1: rm.cols - 1, j1: rm.rows - 1 };
  var bw = Math.max(1, b.i1 - b.i0 + 1), bh = Math.max(1, b.j1 - b.j0 + 1);
  var cw = Math.max(bw + 2, 10), ch = Math.max(bh + 2, 7);
  var i0 = b.i0 - Math.floor((cw - bw) / 2), j0 = b.j0 - Math.floor((ch - bh) / 2);
  var z = Math.min(VW / (cw * BASE), VH / (ch * BASE)) * 0.92;
  setZoom(z);
  cam.x = (i0 + cw / 2) * cell - VW / 2;
  cam.y = (j0 + ch / 2) * cell - VH / 2;
  camRoom = rm.id;
  if (redraw !== false) { draw(); syncZoom(); }
}

function layout() {
  cv = document.getElementById('field');
  if (!cv) return;
  cx = cv.getContext('2d');
  var rm = cur();
  if (!rm) return;

  dpr = Math.min(2, window.devicePixelRatio || 1);
  var w = Math.round(cv.clientWidth || 0), h = Math.round(cv.clientHeight || 0);
  if (w < 40 || h < 40) {
    /* окно ещё не показано (вкладка в фоне) — попробуем через мгновение */
    camRoom = '';
    if (fitTry < 60) {
      fitTry++;
      setTimeout(function () { if (document.getElementById('field')) layout(); }, 250);
    }
    return;
  }
  fitTry = 0;
  VW = w; VH = h;
  cv.width = Math.round(VW * dpr);
  cv.height = Math.round(VH * dpr);
  cell = Math.max(6, Math.round(BASE * cam.z));

  if (camRoom !== rm.id) fitView(false);
  draw();
  syncZoom();
}

/* ---------- попадание ---------- */

function screenPt(ev) {
  var r = cv.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

/* точка в мировых пикселях */
function point(ev) {
  var p = screenPt(ev);
  return { x: p.x + cam.x, y: p.y + cam.y };
}

/* клетка без обрезки: за левым или верхним краем поля индексы отрицательные */
function cellAt(ev) {
  var p = point(ev);
  return { i: Math.floor(p.x / cell), j: Math.floor(p.y / cell) };
}

function objAt(ev) {
  var rm = cur(), p = point(ev);
  for (var i = rm.objs.length - 1; i >= 0; i--) {
    var t = rm.objs[i], g = tokenGeom(t);
    if (!g.c) continue;
    if (g.c.kind === 'furn') {
      if (p.x >= g.box.x && p.x <= g.box.x + g.box.w && p.y >= g.box.y && p.y <= g.box.y + g.box.h) return i;
    } else {
      var dx = p.x - g.x, dy = p.y - g.y, r = Math.max(g.r, 9);
      if (dx * dx + dy * dy <= r * r) return i;
    }
  }
  return -1;
}

function edgeAt(ev) {
  var rm = cur(), p = point(ev);
  var gi = Math.round(p.x / cell), gj = Math.round(p.y / cell);
  var dv = Math.abs(p.x - gi * cell), dh = Math.abs(p.y - gj * cell);
  var tol = Math.min(cell * 0.3, 14);
  if (Math.min(dv, dh) > tol) return null;
  if (dv <= dh) {
    if (gi < 0 || gi > rm.cols) return null;
    return { i: gi, j: clamp(Math.floor(p.y / cell), 0, rm.rows - 1), s: 'e', t: 'wall' };
  }
  if (gj < 0 || gj > rm.rows) return null;
  return { i: clamp(Math.floor(p.x / cell), 0, rm.cols - 1), j: gj, s: 'n', t: 'wall' };
}

function findEdge(e) {
  var rm = cur();
  for (var i = 0; i < rm.edges.length; i++) {
    var d = rm.edges[i];
    if (d.i === e.i && d.j === e.j && d.s === e.s) return i;
  }
  return -1;
}

/* ---------- шапка: меню комнаты ---------- */

function themeOptions(sel) {
  var out = '';
  for (var i = 0; i < SRD.themes.length; i++) {
    var th = SRD.themes[i];
    out += '<option value="' + th.id + '"' + (sel === th.id ? ' selected' : '') + '>' + esc(D.tx(th)) + '</option>';
  }
  return out;
}

function roomMenuHtml() {
  var rm = cur(), i;
  var out = '<p class="cap">' + esc(t('dn.map.room', 'Room')) + '</p>';
  out += '<label class="mfield"><span class="lbl">' + esc(t('dn.map.rname', 'Name')) + '</span>' +
    '<input class="inp" data-rm="name" value="' + esc(rm.name) + '"></label>';
  out += '<label class="mfield"><span class="lbl">' + esc(t('dn.map.rtype', 'Place')) + '</span>' +
    '<select class="sel" data-rm="type">' + themeOptions(rm.type) + '</select></label>';
  out += '<div class="mbtns"><label class="chk"><input type="checkbox" id="gridOn"' + (st().grid !== false ? ' checked' : '') + '>' +
    '<span>' + esc(t('dn.map.grid', 'Grid')) + '</span></label>' +
    '<span class="grow"></span>' +
    '<button class="btn" type="button" data-fit="1">' + esc(t('dn.map.zoomfit', 'Fit the room')) + '</button></div>';

  out += '<p class="cap">' + esc(t('dn.map.rooms', 'Rooms')) + '</p><div class="mrooms">';
  var list = rooms();
  for (i = 0; i < list.length; i++) {
    out += '<button class="rrow' + (i === st().sel ? ' on' : '') + '" type="button" data-room="' + i + '">' +
      '<span class="rnm">' + esc(list[i].name || t('dn.map.newroom', 'New room')) + '</span>' +
      '<span class="xy">' + (list[i].objs || []).length + ' \u00b7 ' + list[i].cols + '\u00d7' + list[i].rows + '</span></button>';
  }
  out += '</div>';
  out += '<div class="mbtns"><button class="btn" type="button" data-newroom="1">+ ' + esc(t('dn.map.newroombtn', 'Room')) + '</button>' +
    '<button class="btn seal" type="button" data-delroom="1">' + esc(t('dn.map.delroom', 'Delete')) + '</button></div>';
  out += '<p class="cap">' + esc(t('dn.map.file', 'File')) + '</p>';
  out += '<div class="mbtns"><button class="btn" type="button" data-export="1">' + esc(t('dn.map.export', 'Export file')) + '</button>' +
    '<button class="btn" type="button" data-exportall="1">' + esc(t('dn.map.exportall', 'All rooms')) + '</button>' +
    '<button class="btn" type="button" data-import="1">' + esc(t('dn.map.import', 'Load file')) + '</button></div>';
  out += '<input type="file" accept=".json,application/json" id="importFile" hidden>';
  return out;
}

function roomName() {
  var el = document.getElementById('roomName'), rm = cur();
  if (el && rm) el.textContent = rm.name || t('dn.map.newroom', 'New room');
}

function menuOpen(force) {
  var menu = document.getElementById('roomMenu');
  if (!menu) return;
  var show = typeof force === 'boolean' ? force : menu.hidden;
  if (show) menu.innerHTML = roomMenuHtml();
  menu.hidden = !show;
  var btn = document.getElementById('roomBtn');
  if (btn) btn.setAttribute('aria-expanded', show ? 'true' : 'false');
  if (show) D.menuAt(menu, btn);   /* меню всегда целиком в окне, и на телефоне */
}

/* ---------- инструменты ---------- */

function toolsHtml() {
  var on = !!st().edit, out = '<div class="chips">', i, x;
  out += '<button class="chip editbtn' + (on ? ' on' : '') + '" type="button" data-edit="1" aria-pressed="' +
    (on ? 'true' : 'false') + '" title="' + esc(t('dn.map.edithint', '')) + '">\u270e ' +
    esc(t('dn.map.editon', 'Editing')) + '</button>';

  if (on) {
    for (i = 0; i < TOOLS.length; i++) {
      x = TOOLS[i];
      out += '<button class="chip' + ((st().tool || 'select') === x.id ? ' on' : '') + '" type="button" data-tool="' + x.id + '">' +
        esc(t(x.k, x.id)) + '</button>';
    }
  }

  out += '<span class="grow"></span>';
  out += '<span class="zoom">' +
    '<button class="mini" type="button" data-zoom="out" aria-label="' + esc(t('dn.map.zoomout', 'Zoom out')) + '">\u2212</button>' +
    '<button class="mini zlab" type="button" data-zoom="reset" id="zoomLab" title="' + esc(t('dn.map.zoomreset', 'Original size')) + '">' +
      Math.round(cam.z * 100) + '%</button>' +
    '<button class="mini" type="button" data-zoom="in" aria-label="' + esc(t('dn.map.zoomin', 'Zoom in')) + '">+</button>' +
    '<button class="mini" type="button" data-zoom="fit" title="' + esc(t('dn.map.zoomfit', 'Fit the room')) + '">\u26F6</button>' +
    '</span>';
  return out + '</div>';
}

/* ---------- список существ под картой ---------- */

function rosterHtml() {
  var list = roster(), out = '';
  for (var i = 0; i < list.length; i++) {
    var c = list[i], sub = D.creSub(c);
    out += '<button class="cre' + (c.kind ? ' k-' + c.kind : '') + (i === st().csel ? ' on' : '') + '" type="button" data-cre="' + i + '" title="' + esc(D.creName(c) + (sub ? ' · ' + sub : '')) + '">' +
      '<span class="creic" style="background:var(' + (KIND_VAR[c.kind] || '--tok-o') + ')">' +
        (c.icon ? '<img src="' + c.icon + '" alt="">' : esc(markOf(c))) + '</span>' +
      '<span class="crenm">' + esc(D.creName(c)) + '</span>' +
      (sub ? '<span class="crerace">' + esc(sub) + '</span>' : '') + '</button>';
  }
  if (!list.length) out = '<p class="empty">' + esc(t('dn.map.nocreatures', 'Nothing created yet — press +.')) + '</p>';
  return out;
}

function creactHtml() {
  var c = selCre(), out = '';
  if (c) {
    out += '<button class="btn" type="button" data-cedit="1">' + esc(t('dn.map.edit', 'Edit')) + '</button>';
    out += '<button class="btn" type="button" data-cplace="1">' + esc(t('dn.map.place', 'Put on field')) + '</button>';
    if (c.kind !== 'pc') out += '<button class="btn" type="button" data-crot="90" title="' + esc(t('dn.map.rotate', 'Rotate')) + '">\u21bb</button>';
    out += '<button class="btn" type="button" data-ccopy="1">' + esc(t('dn.map.copy', 'Copy')) + '</button>';
    out += '<button class="btn seal" type="button" data-cdel="1">' + esc(t('dn.map.remove', 'Remove')) + '</button>';
  }
  out += '<span class="grow"></span>';
  out += '<button class="btn addcre" type="button" data-cnew="1" title="' + esc(t('dn.map.create', 'Create')) + '">+</button>';
  return out;
}

function listHtml(rm) {
  var list = rm.objs || [];
  if (!list.length) return '<li class="empty">' + esc(t('dn.map.pick', 'Nothing placed yet.')) + '</li>';
  var out = '';
  for (var i = 0; i < list.length; i++) {
    var p = list[i], c = creById(p.c);
    out += '<li><span class="dot" style="background:var(' + (KIND_VAR[c ? c.kind : 'pc'] || '--tok-p') + ')"></span>' +
      '<button class="nm2" type="button" data-goto="' + i + '">' + esc(c ? D.creName(c) : '?') + '</button>' +
      '<span class="xy">' + p.x + ':' + p.y + '</span>' +
      '<button type="button" data-del="' + i + '" aria-label="' + esc(t('dn.map.remove', 'Remove')) + '">\u2715</button></li>';
  }
  return out;
}

/* ---------- лист персонажа в накладке ---------- */

/* пол: два и пустой выбор, если ещё не решено */
function sexOpts(v) {
  return '<option value=""' + (!v ? ' selected' : '') + '>\u2014</option>' +
    '<option value="m"' + (v === 'm' ? ' selected' : '') + '>' + esc(t('dn.sex.m', 'Male')) + '</option>' +
    '<option value="f"' + (v === 'f' ? ' selected' : '') + '>' + esc(t('dn.sex.f', 'Female')) + '</option>';
}

function sizeChips(c) {
  var out = '', i, s, on, name;
  for (i = 0; i < SIZES.length; i++) {
    s = SIZES[i];
    on = c.w === s && c.h === s;
    name = s === 0.25 ? '\u00bc' : String(s);
    out += '<button class="chip' + (on ? ' on' : '') + '" type="button" data-size="' + s + '">' + name + '</button>';
  }
  return out;
}

function mfield(field, label, val, type, step) {
  return '<label class="idfield sm"><span class="lbl">' + esc(label) + '</span>' +
    '<input class="inp" type="' + (type || 'text') + '"' + (step ? ' step="' + step + '"' : '') +
    ' data-sf="' + field + '" value="' + esc(val) + '"></label>';
}

function abilityBox(c, id) {
  var ab = null;
  for (var i = 0; i < SRD.abilities.length; i++) if (SRD.abilities[i].id === id) ab = SRD.abilities[i];
  if (!ab) ab = { id: id, short: id, t: id, tEn: id };
  var sh = D.ru() ? ab.short : String(ab.tEn || '').slice(0, 3).toUpperCase();
  var v = c.sheet.ab[id] || 10;
  return '<div class="ab"><span class="nm">' + esc(sh) + '</span>' +
    '<input class="val" type="number" min="1" max="30" data-sfa="' + id + '" value="' + esc(v) + '">' +
    '<span class="modv" data-sfmod="' + id + '">' + D.sgn(D.mod(v)) + '</span></div>';
}

function rotRow(c) {
  var r = (((+c.rot || 0) % 360) + 360) % 360;
  return '<div class="szrow"><span class="lbl">' + esc(t('dn.map.rotate', 'Rotate')) + '</span>' +
    '<button class="chip mini" type="button" data-rot="-90" title="' + esc(t('dn.map.rotl', 'Turn left')) + '">\u21ba</button>' +
    '<span class="rotv">' + r + '\u00b0</span>' +
    '<button class="chip mini" type="button" data-rot="90" title="' + esc(t('dn.map.rotr', 'Turn right')) + '">\u21bb</button></div>';
}

/* мебель — отдельный род: ни имени, ни листа, ни характеристик */
function furnHtml(c) {
  var out = '<div class="ovlhead"><b class="oname">' + esc(D.creName(c)) + '</b>' +
    '<span class="lbl">' + esc(t('dn.kind.furn', 'Furniture')) + '</span><span class="grow"></span>' +
    '<button class="mini" type="button" data-close="1" aria-label="' + esc(t('dn.map.close', 'Close')) + '">\u2715</button></div>';
  out += '<div class="icrow">' + D.iconBox(c) + '</div>';
  out += '<div class="szrow"><span class="lbl">' + esc(t('dn.map.size', 'Size')) + '</span>' + sizeChips(c) +
    '<label class="sminput"><span class="lbl">' + esc(t('dn.map.w', 'W')) + '</span>' +
      '<input class="inp" type="number" min="0.25" max="3" step="0.25" data-sw="1" value="' + c.w + '"></label>' +
    '<label class="sminput"><span class="lbl">' + esc(t('dn.map.h', 'H')) + '</span>' +
      '<input class="inp" type="number" min="0.25" max="3" step="0.25" data-sh="1" value="' + c.h + '"></label></div>';
  out += rotRow(c);
  out += '<div class="ovlfoot"><button class="btn seal" type="button" data-cdel="1">' + esc(t('dn.map.remove', 'Remove')) + '</button>' +
    '<span class="grow"></span><button class="btn" type="button" data-close="1">' + esc(t('dn.map.done', 'Done')) + '</button></div>';
  return out;
}

function sheetHtml(c) {
  var s = c.sheet, i, out = '';
  out += '<div class="ovlhead"><b class="oname">' + esc(c.name || t('dn.map.hero', 'Player')) + '</b>' +
    '<span class="lbl">' + esc(t(KIND_T[c.kind] || 'dn.map.players')) + '</span>' +
    '<span class="grow"></span>' +
    (c.ref && hasArticle(c.ref) ? '<a class="mini lnk2" href="' + D.articleUrl(c.ref) + '">' + esc(t('dn.map.stat', 'Stat block')) + '</a>' : '') +
    '<button class="mini" type="button" data-close="1" aria-label="' + esc(t('dn.map.close', 'Close')) + '">\u2715</button></div>';

  out += '<div class="icrow">' + D.iconBox(c) + '</div>';

  out += '<div class="szrow"><span class="lbl">' + esc(t('dn.map.size', 'Size')) + '</span>' + sizeChips(c) +
    '<label class="sminput"><span class="lbl">' + esc(t('dn.map.w', 'W')) + '</span>' +
      '<input class="inp" type="number" min="0.25" max="3" step="0.25" data-sw="1" value="' + c.w + '"></label>' +
    '<label class="sminput"><span class="lbl">' + esc(t('dn.map.h', 'H')) + '</span>' +
      '<input class="inp" type="number" min="0.25" max="3" step="0.25" data-sh="1" value="' + c.h + '"></label></div>';

  if (c.kind === 'mon' || c.kind === 'und') out += rotRow(c);

  out += '<div class="idline">' +
    '<label class="idfield idfull"><span class="lbl">' + esc(t('dn.map.objname', 'Name')) +
      ' <button class="mini" type="button" data-rollname="1" title="' + esc(t('dn.map.rollname', 'A name from the race')) + '">\u21bb</button></span>' +
      '<input class="inp" data-cn="1" value="' + esc(c.name) + '" placeholder="' + esc(t('dn.sheet.phname', 'a name worth remembering')) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.race', 'Race')) + '</span>' +
      '<input class="inp" data-sf="race" value="' + esc(s.race) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.sex', 'Sex')) + '</span>' +
      '<select class="sel" data-sx="1">' + sexOpts(s.sex) + '</select></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.class', 'Class')) + '</span>' +
      '<input class="inp" data-sf="cls" value="' + esc(s.cls) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.level', 'Level')) + '</span>' +
      '<input class="inp" type="number" min="1" max="20" data-sf="level" value="' + esc(s.level) + '"></label>' +
    '<label class="idfield idwide"><span class="lbl">' + esc(t('dn.map.loc', 'Location')) + '</span>' +
      '<input class="inp" data-cl="1" value="' + esc(c.loc) + '"></label></div>';

  out += '<p class="cap">' + esc(t('dn.sheet.combat', 'Combat')) + '</p><div class="stats">' +
    mfield('hp', t('dn.sheet.hp', 'Hit points'), s.hp, 'text') +
    mfield('hpmax', t('dn.sheet.hpmax', 'Maximum'), s.hpmax, 'text') +
    mfield('ac', t('dn.sheet.ac', 'Armor class'), s.ac, 'text') +
    mfield('speed', t('dn.sheet.speed', 'Speed'), s.speed, 'text') +
    mfield('init', t('dn.sheet.init', 'Initiative'), s.init, 'text') +
    '<div class="stat2"><span class="lbl">' + esc(t('dn.sheet.pb', 'Proficiency')) + '</span>' +
      '<div class="pbo">' + D.sgn(D.pb(s.level)) + '</div></div></div>';

  out += '<p class="cap">' + esc(t('dn.sheet.abilities', 'Abilities')) + '</p><div class="abgrid">';
  for (i = 0; i < SRD.abilities.length; i++) out += abilityBox(c, SRD.abilities[i].id);
  out += '</div>';

  out += '<p class="cap">' + esc(t('dn.map.sheet', 'Character sheet')) + '</p>';

  out += '<p class="lbl rowhead">' + esc(t('dn.map.props', 'Properties')) +
    '<button class="mini" type="button" data-addp="1">+</button></p><div class="rows">';
  for (i = 0; i < s.props.length; i++)
    out += '<div class="prow"><input class="inp pk" data-pk="' + i + '" value="' + esc(s.props[i].k) + '" placeholder="' + esc(t('dn.map.propkey', 'kind')) + '">' +
      '<input class="inp pv" data-pv="' + i + '" value="' + esc(s.props[i].v) + '">' +
      '<button class="mini" type="button" data-px="' + i + '">\u00d7</button></div>';
  out += '</div>';

  out += '<p class="lbl rowhead">' + esc(t('dn.map.abil', 'Abilities')) +
    '<button class="mini" type="button" data-adda="1">+</button></p><div class="rows">';
  for (i = 0; i < s.abil.length; i++)
    out += '<div class="arow"><input class="inp" data-at="' + i + '" value="' + esc(s.abil[i].t) + '" placeholder="' + esc(t('dn.map.abname', 'name')) + '">' +
      '<button class="mini" type="button" data-ax="' + i + '">\u00d7</button>' +
      '<textarea class="inp ad" rows="2" data-ad="' + i + '" placeholder="' + esc(t('dn.map.abdesc', 'what it does')) + '">' + esc(s.abil[i].d) + '</textarea></div>';
  out += '</div>';

  out += '<p class="lbl rowhead">' + esc(t('dn.map.items', 'Items')) +
    '<button class="mini" type="button" data-addi="1">+</button></p><div class="rows">';
  for (i = 0; i < s.items.length; i++)
    out += '<div class="prow"><input class="inp pk" data-it="' + i + '" value="' + esc(s.items[i].t) + '" placeholder="' + esc(t('dn.map.item', 'item')) + '">' +
      '<input class="inp pv" data-iq="' + i + '" value="' + esc(s.items[i].q) + '" placeholder="' + esc(t('dn.map.qty', 'qty')) + '">' +
      '<button class="mini" type="button" data-ix="' + i + '">\u00d7</button></div>';
  out += '</div>';

  out += '<label class="txb"><span class="lbl">' + esc(t('dn.sheet.notes', 'Notes')) + '</span>' +
    '<textarea class="inp" data-sfnotes="1">' + esc(s.notes) + '</textarea></label>';

  out += '<div class="ovlfoot"><button class="btn seal" type="button" data-cdel="1">' + esc(t('dn.map.remove', 'Remove')) + '</button>' +
    '<span class="grow"></span><button class="btn" type="button" data-close="1">' + esc(t('dn.map.done', 'Done')) + '</button></div>';
  return out;
}

/* ---------- присесты: создать существо ---------- */

function openSheet(id) {
  var c = creById(id);
  if (!c) return;
  editing = id;
  var ovl = document.getElementById('ovl'), top = ovl ? ovl.scrollTop : 0;
  showOvl(c.kind === 'furn' ? furnHtml(c) : sheetHtml(c));
  if (ovl) ovl.scrollTop = top;
}

function openCatalog() {
  editing = '';
  showOvl(D.catalogHtml());
}

function showOvl(html) {
  var ovl = document.getElementById('ovl'), card = document.getElementById('ovlcard');
  if (!ovl || !card) return;
  card.innerHTML = html;
  ovl.hidden = false;
}

function closeOvl() {
  var ovl = document.getElementById('ovl'), card = document.getElementById('ovlcard');
  if (ovl) ovl.hidden = true;
  if (card) card.innerHTML = '';
  editing = '';
}

/* ---------- действия ---------- */

function save() { var rm = cur(); if (rm) D.fitRoom(rm); D.save(); }

function selectToken(i) {
  var rm = cur();
  rm.sel = i;
  var t = rm.objs[i];
  if (t) {
    for (var k = 0; k < roster().length; k++) if (roster()[k].id === t.c) { st().csel = k; break; }
  }
  save();
  renderRoster();
  draw();
}

/* поставить существо на клетку; уже стоящее — передвинуть, а не двоить */
function placeOrMove(c, i, j) {
  var rm = cur(), t = null, k;
  for (k = 0; k < rm.objs.length; k++) if (rm.objs[k].c === c.id) { t = rm.objs[k]; break; }
  i = clamp(i, 0, MAX - 1);
  j = clamp(j, 0, MAX - 1);
  var d = D.effDims(c);
  growTo(i + Math.ceil(d.w) - 1, j + Math.ceil(d.h) - 1);
  if (!t) {
    t = { id: uid('o'), c: c.id, x: i, y: j };
    rm.objs.push(t);
  } else {
    t.x = i; t.y = j;
  }
  rm.sel = rm.objs.indexOf(t);
  save();
  var list = document.getElementById('toklist');
  if (list) list.innerHTML = listHtml(rm);
  draw();
}

/* где это существо стоит в комнате (индекс в objs) или -1 */
function placedAt(c) {
  var rm = cur();
  for (var k = 0; k < rm.objs.length; k++) if (rm.objs[k].c === c.id) return k;
  return -1;
}

function freeCell(c) {
  var rm = cur(), i, j, k;
  for (j = 0; j < rm.rows; j++) {
    for (i = 0; i < rm.cols; i++) {
      var busy = false;
      for (k = 0; k < rm.objs.length; k++) {
        var t = rm.objs[k], tc = creById(t.c), td = D.effDims(tc);
        if (!tc) continue;
        if (i >= t.x && i < t.x + Math.ceil(td.w) && j >= t.y && j < t.y + Math.ceil(td.h)) { busy = true; break; }
      }
      if (!busy) return { i: i, j: j };
    }
  }
  return { i: 0, j: 0 };
}

function addCreature(c) {
  roster().push(c);
  st().csel = roster().length - 1;
  save();
  closeOvl();
  renderAll();
  openSheet(c.id);
}

function createFrom(kind, id) {
  var it = catItem(kind, id) || {};
  var c = creatureFrom(kind, it, false);
  if (!c.name) c.name = D.tx(it) || it.t || '';
  addCreature(c);
}

function createBlank() {
  var c = creatureFrom('pc', {}, true);
  addCreature(c);
}

function askDel(c) {
  if (!window.confirm(t('dn.map.delcre.confirm', 'Remove this creature and all its tokens?'))) return;
  delCreature(c);
  save();
  closeOvl();
  renderAll();
}

function syncSize(c) {
  var card = document.getElementById('ovlcard');
  if (!card) return;
  var chips = card.querySelectorAll('[data-size]'), i;
  for (i = 0; i < chips.length; i++) {
    var v = +chips[i].getAttribute('data-size');
    chips[i].classList.toggle('on', c.w === v && c.h === v);
  }
  var w = card.querySelector('[data-sw]'), h = card.querySelector('[data-sh]');
  if (w) w.value = c.w;
  if (h) h.value = c.h;
}

/* ---------- картинка ---------- */

function setIcon(file, c) {
  D.setIcon(file, function (url) {
    c.icon = url;
    save();
    renderRoster();
    draw();
    openSheet(c.id);
  });
}

/* ---------- архив ---------- */

function slug(s) {
  return String(s || 'room').toLowerCase().replace(/[^\w\u0400-\u04ff-]+/g, '-').replace(/^-+|-+$/g, '') || 'room';
}

function exportJson(all) {
  var rm = ensure();
  var data = {
    app: 'dnd', kind: 'dnd.rooms', v: V, at: new Date().toISOString(),
    rooms: all ? rooms() : [rm], roster: roster()
  };
  var name = 'dnd-' + (all ? 'rooms' : slug(rm.name)) + '.json';
  var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
}

var normSheet = D.normSheet;

function normCreature(raw) {
  raw = raw || {};
  return {
    id: uid('c'),
    v: V,
    kind: D.KINDS.indexOf(raw.kind) >= 0 ? raw.kind : 'pc',
    cat: String(raw.cat || ''),
    name: String(raw.name || ''),
    mark: String(raw.mark || '?'),
    icon: typeof raw.icon === 'string' && /^data:image\//.test(raw.icon) ? raw.icon : null,
    loc: String(raw.loc || ''),
    ref: String(raw.ref || ''),
    w: sizeCell(raw.w), h: sizeCell(raw.h),
    rot: (((Math.round(+raw.rot || 0) % 360) + 360) % 360),
    sheet: normSheet(raw.sheet)
  };
}

function normRoom(raw, mapId) {
  raw = raw || {};
  var out = newRoom(String(raw.name || t('dn.map.newroom', 'New room')), raw.type);
  out.id = uid('r');
  out.cols = clamp(Math.round(raw.cols || 20), MIN, MAX);
  out.rows = clamp(Math.round(raw.rows || 14), MIN, MAX);
  var key, i;
  if (raw.cells && typeof raw.cells === 'object') {
    for (key in raw.cells) {
      if (!Object.prototype.hasOwnProperty.call(raw.cells, key)) continue;
      if (['wall', 'pit', 'gas'].indexOf(raw.cells[key]) < 0) continue;
      out.cells[key] = raw.cells[key];
    }
  }
  if (Array.isArray(raw.edges)) {
    for (i = 0; i < raw.edges.length; i++) {
      var e = raw.edges[i];
      if (!e) continue;
      out.edges.push({
        i: clamp(e.i, 0, out.cols), j: clamp(e.j, 0, out.rows),
        s: e.s === 'n' ? 'n' : 'e', t: e.t === 'door' ? 'door' : 'wall'
      });
    }
  }
  var objs = Array.isArray(raw.objs) ? raw.objs : [];
  for (i = 0; i < objs.length; i++) {
    var o = objs[i];
    if (!o) continue;
    var cid = null, legacy = false;
    if (o.c) cid = mapId[o.c] || (creById(o.c) ? o.c : null);
    if (!cid && o.sheet) {
      var c = creatureFrom(BACK[o.k] || 'pc', {}, false);
      c.name = String(o.name || '');
      c.mark = String(o.mark || '?');
      c.ref = String(o.ref || '');
      c.loc = String(o.loc || '');
      c.icon = typeof o.icon === 'string' && /^data:image\//.test(o.icon) ? o.icon : null;
      c.w = sizeCell(o.w); c.h = sizeCell(o.h);
      c.sheet = oldSheet(o.sheet);
      roster().push(c);
      cid = c.id; legacy = true;
    }
    if (!cid) continue;
    var cr = creById(cid), ax = +o.x || 0, ay = +o.y || 0;
    if (legacy) { ax -= cr.w / 2; ay -= cr.h / 2; }
    out.objs.push({
      id: uid('o'), c: cid,
      x: clamp(Math.round(ax), 0, Math.max(0, out.cols - 1)),
      y: clamp(Math.round(ay), 0, Math.max(0, out.rows - 1))
    });
  }
  if (!/^[a-z]+$/.test(String(out.type))) out.type = 'cave';
  return out;
}

function importData(data) {
  var list = data && Array.isArray(data.rooms) ? data.rooms : (data && data.cols ? [data] : null);
  if (!list || !list.length) { window.alert(t('dn.map.badfile', 'This is not a room file.')); return; }
  var mapId = {}, crs = Array.isArray(data.roster) ? data.roster : [], i;
  for (i = 0; i < crs.length; i++) {
    var c = normCreature(crs[i]);
    roster().push(c);
    if (crs[i] && crs[i].id) mapId[crs[i].id] = c.id;
  }
  for (i = 0; i < list.length; i++) rooms().push(normRoom(list[i], mapId));
  st().sel = rooms().length - 1;
  save();
  tex = null;
  renderAll();
  menuOpen(false);
}

function importFile(file) {
  var fr = new FileReader();
  fr.onload = function () {
    var data = null;
    try { data = JSON.parse(String(fr.result)); } catch (e) { data = null; }
    importData(data);
  };
  fr.readAsText(file);
}

/* ---------- отрисовка страницы ---------- */

function renderRoster() {
  var box = document.getElementById('roster');
  if (box) box.innerHTML = rosterHtml();
  var act = document.getElementById('creact');
  if (act) act.innerHTML = creactHtml();
}

function renderAll() {
  var rm = ensure();
  roomName();
  var tb = document.getElementById('tools');
  if (tb) tb.innerHTML = toolsHtml();
  renderRoster();
  var list = document.getElementById('toklist');
  if (list) list.innerHTML = listHtml(rm);
  layout();
  syncZoom();
  applyCursor();
  bind();
}

D.pages = D.pages || {};
D.pages.map = renderAll;

/* ---------- события ---------- */

function attr(el, name) {
  while (el && el !== document) {
    if (el.getAttribute) {
      var v = el.getAttribute(name);
      if (v !== null) return v;
    }
    el = el.parentNode;
  }
  return null;
}

function applyCursor() {
  if (!cv) return;
  if (pan) { cv.style.cursor = 'grabbing'; return; }
  if (!st().edit) { cv.style.cursor = 'grab'; return; }
  var tool = st().tool || 'select';
  cv.style.cursor = tool === 'select' ? 'move' : (tool === 'erase' ? 'not-allowed' : 'crosshair');
}

function removeToken(i) {
  var rm = cur();
  if (i < 0 || !rm.objs[i]) return;
  rm.objs.splice(i, 1);
  if (rm.sel >= rm.objs.length) rm.sel = rm.objs.length - 1;
  save();
  var list = document.getElementById('toklist');
  if (list) list.innerHTML = listHtml(rm);
  draw();
}

function paintCell(ev, v) {
  var rm = cur(), c = cellAt(ev);
  if (c.i < 0 || c.j < 0 || c.i >= MAX || c.j >= MAX) return;
  growTo(c.i, c.j);
  var key = c.i + ',' + c.j;
  if (rm.cells[key] === v) return;
  rm.cells[key] = v;
  save();
  draw();
}

function toggleEdge(e, ty) {
  var rm = cur(), at = findEdge(e);
  if (at >= 0) {
    if (rm.edges[at].t === ty) rm.edges.splice(at, 1);
    else rm.edges[at].t = ty;
  } else {
    rm.edges.push({ i: e.i, j: e.j, s: e.s, t: ty });
  }
  save();
  draw();
}

function eraseAt(ev) {
  var oi = objAt(ev);
  if (oi >= 0) { removeToken(oi); return; }
  var rm = cur(), e = edgeAt(ev);
  if (e) {
    var at = findEdge(e);
    if (at >= 0) { rm.edges.splice(at, 1); save(); draw(); return; }
  }
  var c = cellAt(ev), key = c.i + ',' + c.j;
  if (rm.cells[key]) { delete rm.cells[key]; save(); draw(); }
}

/* размер поля считается сам: по крайним клеткам, стенам и существам */
function fit(rm) { D.fitRoom(rm); }

function bind() {
  if (bound) return;
  var btn = document.getElementById('roomBtn');
  var menu = document.getElementById('roomMenu');
  var tb = document.getElementById('tools');
  var rosterBox = document.getElementById('roster');
  var act = document.getElementById('creact');
  var listBox = document.getElementById('toklist');
  var ovl = document.getElementById('ovl');
  var card = document.getElementById('ovlcard');
  cv = document.getElementById('field');
  if (!cv || !btn || !menu || !tb || !rosterBox || !act || !listBox || !ovl || !card) return;
  bound = true;

  /* ---- шапка: комнаты ---- */
  btn.addEventListener('click', function (ev) {
    ev.stopPropagation();
    menuOpen();
  });

  document.addEventListener('click', function (ev) {
    if (menu.hidden) return;
    if (menu.contains(ev.target) || btn.contains(ev.target)) return;
    menuOpen(false);
  });

  menu.addEventListener('click', function (ev) {
    var el = ev.target;
    var room = attr(el, 'data-room');
    if (room !== null) {
      st().sel = clamp(+room, 0, rooms().length - 1);
      save(); tex = null; renderAll(); menuOpen(false);
      return;
    }
    if (attr(el, 'data-newroom') !== null) {
      rooms().push(newRoom());
      st().sel = rooms().length - 1;
      save(); tex = null; renderAll(); menuOpen(true);
      return;
    }
    if (attr(el, 'data-delroom') !== null) {
      if (rooms().length < 2) return;
      if (!window.confirm(t('dn.map.delroom.confirm', 'Delete this room?'))) return;
      rooms().splice(st().sel, 1);
      st().sel = Math.max(0, st().sel - 1);
      save(); tex = null; renderAll(); menuOpen(true);
      return;
    }
    if (attr(el, 'data-fit') !== null) { camRoom = ''; fit(cur()); save(); tex = null; renderAll(); menuOpen(false); return; }
    if (attr(el, 'data-export') !== null) { exportJson(false); return; }
    if (attr(el, 'data-exportall') !== null) { exportJson(true); return; }
    if (attr(el, 'data-import') !== null) {
      var f = document.getElementById('importFile');
      if (f) f.click();
    }
  });

  menu.addEventListener('change', function (ev) {
    var el = ev.target, rm = cur();
    if (!rm) return;
    if (el.id === 'gridOn') { st().grid = !!el.checked; save(); draw(); return; }
    if (el.id === 'importFile') {
      if (el.files && el.files[0]) importFile(el.files[0]);
      el.value = '';
      return;
    }
    if (attr(el, 'data-rm') === 'type') {
      rm.type = el.value;
      save(); tex = null; layout();
    }
  });

  menu.addEventListener('input', function (ev) {
    var el = ev.target, rm = cur(), key = attr(el, 'data-rm');
    if (!rm || !key) return;
    if (key === 'name') {
      rm.name = el.value;
      roomName();
      save();
    }
  });

  /* ---- инструменты: режим правки и масштаб ---- */
  tb.addEventListener('click', function (ev) {
    var z = attr(ev.target, 'data-zoom');
    if (z !== null) {
      if (z === 'in') { zoomAt(cam.z * 1.25, VW / 2, VH / 2); draw(); syncZoom(); }
      else if (z === 'out') { zoomAt(cam.z / 1.25, VW / 2, VH / 2); draw(); syncZoom(); }
      else if (z === 'reset') { zoomAt(1, VW / 2, VH / 2); draw(); syncZoom(); }
      else fitView(true);
      return;
    }
    if (attr(ev.target, 'data-edit') !== null) {
      st().edit = !st().edit;
      if (!st().edit) st().tool = 'select';
      save();
      tb.innerHTML = toolsHtml();
      applyCursor();
      return;
    }
    var id = attr(ev.target, 'data-tool');
    if (!id) return;
    st().tool = id;
    save();
    tb.innerHTML = toolsHtml();
    applyCursor();
  });

  /* ---- список существ: выбор и перетаскивание на поле ---- */
  rosterBox.addEventListener('pointerdown', function (ev) {
    var el = ev.target;
    while (el && el !== rosterBox && !el.getAttribute('data-cre')) el = el.parentNode;
    if (!el || el === rosterBox) return;
    var idx = +el.getAttribute('data-cre');
    if (!roster()[idx]) return;
    press = { idx: idx, x: ev.clientX, y: ev.clientY, moved: false };
    if (rosterBox.setPointerCapture) { try { rosterBox.setPointerCapture(ev.pointerId); } catch (e) {} }
  });

  rosterBox.addEventListener('pointermove', function (ev) {
    if (!press) return;
    if (!press.moved && Math.abs(ev.clientX - press.x) + Math.abs(ev.clientY - press.y) > 8) {
      press.moved = true;
      var c = roster()[press.idx];
      ghost = document.createElement('div');
      ghost.className = 'ghost';
      ghost.innerHTML = '<span class="creic" style="background:var(' + (KIND_VAR[c.kind] || '--tok-o') + ')">' +
        (c.icon ? '<img src="' + c.icon + '" alt="">' : esc(markOf(c))) + '</span>';
      document.body.appendChild(ghost);
    }
    if (ghost) {
      ghost.style.left = (ev.clientX + 14) + 'px';
      ghost.style.top = (ev.clientY + 14) + 'px';
    }
  });

  rosterBox.addEventListener('pointerup', function (ev) {
    if (!press) return;
    var p = press;
    press = null;
    if (ghost) { if (ghost.parentNode) ghost.parentNode.removeChild(ghost); ghost = null; }
    var c = roster()[p.idx];
    if (!c) return;
    if (!p.moved) {
      st().csel = p.idx;
      save();
      renderRoster();
      return;
    }
    var r = cv.getBoundingClientRect();
    if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) return;
    var px = (ev.clientX - r.left) + cam.x, py = (ev.clientY - r.top) + cam.y;
    st().csel = p.idx;
    placeOrMove(c, Math.floor(px / cell), Math.floor(py / cell));
    renderRoster();
  });

  rosterBox.addEventListener('pointercancel', function () {
    press = null;
    if (ghost) { if (ghost.parentNode) ghost.parentNode.removeChild(ghost); ghost = null; }
  });

  /* ---- кнопки под списком ---- */
  act.addEventListener('click', function (ev) {
    var el = ev.target;
    if (attr(el, 'data-cnew') !== null) { openCatalog(); return; }
    var c = selCre();
    if (attr(el, 'data-cedit') !== null) { if (c) openSheet(c.id); return; }
    if (attr(el, 'data-cplace') !== null) {
      if (!c) return;
      var f = freeCell(c);
      placeOrMove(c, f.i, f.j);
      renderRoster();
      return;
    }
    if (attr(el, 'data-ccopy') !== null) {
      if (!c) return;
      roster().push(cloneCreature(c));
      st().csel = roster().length - 1;
      save(); renderRoster();
      return;
    }
    if (attr(el, 'data-crot') !== null) {
      if (!c) return;
      c.rot = ((((+c.rot || 0) + (+attr(el, 'data-crot') || 90)) % 360) + 360) % 360;
      save(); draw(); renderRoster();
      return;
    }
    if (attr(el, 'data-cdel') !== null) { if (c) askDel(c); }
  });

  /* ---- «На поле» ---- */
  listBox.addEventListener('click', function (ev) {
    var d = attr(ev.target, 'data-del'), g = attr(ev.target, 'data-goto');
    if (d !== null) { removeToken(+d); return; }
    if (g !== null) selectToken(+g);
  });

  /* ---- накладка: лист и присесты ---- */
  ovl.addEventListener('click', function (ev) {
    var el = ev.target;
    if (el === ovl) { closeOvl(); return; }
    if (attr(el, 'data-close') !== null) { closeOvl(); return; }
    if (attr(el, 'data-newblank') !== null) { createBlank(); return; }
    var nw = attr(el, 'data-new');
    if (nw) {
      var cut = nw.indexOf('|');
      createFrom(nw.slice(0, cut), nw.slice(cut + 1));
      return;
    }

    var c = creById(editing);
    if (!c) return;
    var s = c.sheet, i;
    if (attr(el, 'data-cdel') !== null) { askDel(c); return; }
    if (attr(el, 'data-rollname') !== null) { rollName(c); return; }
    if (attr(el, 'data-iconclear') !== null) { c.icon = null; save(); renderRoster(); draw(); openSheet(c.id); return; }

    /* знак из набора или поворот */
    var sym = attr(el, 'data-sym');
    if (sym !== null) {
      c.mark = sym; c.icon = null;
      save(); renderRoster(); draw(); openSheet(c.id);
      return;
    }
    var rt = attr(el, 'data-rot');
    if (rt !== null) {
      c.rot = ((((+c.rot || 0) + (+rt || 0)) % 360) + 360) % 360;
      save(); draw(); openSheet(c.id);
      return;
    }

    var sz = attr(el, 'data-size');
    if (sz !== null) {
      var v = sizeCell(sz);
      c.w = v; c.h = v;
      save(); syncSize(c); draw();
      return;
    }
    if (attr(el, 'data-addp') !== null) { s.props.push({ k: '', v: '' }); save(); openSheet(c.id); return; }
    i = attr(el, 'data-px'); if (i !== null) { s.props.splice(+i, 1); save(); openSheet(c.id); return; }
    if (attr(el, 'data-adda') !== null) { s.abil.push({ t: '', d: '' }); save(); openSheet(c.id); return; }
    i = attr(el, 'data-ax'); if (i !== null) { s.abil.splice(+i, 1); save(); openSheet(c.id); return; }
    if (attr(el, 'data-addi') !== null) { s.items.push({ t: '', q: '' }); save(); openSheet(c.id); return; }
    i = attr(el, 'data-ix'); if (i !== null) { s.items.splice(+i, 1); save(); openSheet(c.id); }
  });

  ovl.addEventListener('change', function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var c = creById(editing);
    if (c && attr(el, 'data-sx') !== null) {
      c.sheet.sex = el.value === 'm' || el.value === 'f' ? el.value : '';
      save();
      return;
    }
    if (el.getAttribute('data-icon') !== null) {
      if (c && el.files && el.files[0]) setIcon(el.files[0], c);
      el.value = '';
    }
  });

  ovl.addEventListener('input', function (ev) {
    var el = ev.target, c = creById(editing);
    if (!c) return;
    var s = c.sheet, i;

    if (attr(el, 'data-cn') !== null) {
      c.name = el.value;
      var nm = card.querySelector('.oname');
      if (nm) nm.textContent = el.value || t('dn.map.hero', 'Player');
      save(); renderRoster();
      return;
    }
    if (attr(el, 'data-cl') !== null) { c.loc = el.value; save(); return; }
    if (attr(el, 'data-sfnotes') !== null) { s.notes = el.value; save(); return; }

    var sf = attr(el, 'data-sf');
    if (sf) {
      s[sf] = sf === 'level' ? clamp(Math.round(+el.value || 1), 1, 20) : el.value;
      if (sf === 'level') {
        var pbo = card.querySelector('.pbo');
        if (pbo) pbo.textContent = D.sgn(D.pb(s.level));
      }
      save();
      return;
    }

    var sa = attr(el, 'data-sfa');
    if (sa) {
      s.ab[sa] = clamp(Math.round(+el.value || 10), 1, 30);
      var mo = card.querySelector('[data-sfmod="' + sa + '"]');
      if (mo) mo.textContent = D.sgn(D.mod(s.ab[sa]));
      save();
      return;
    }

    if (attr(el, 'data-sw') !== null) { c.w = sizeCell(el.value); save(); syncSize(c); draw(); return; }
    if (attr(el, 'data-sh') !== null) { c.h = sizeCell(el.value); save(); syncSize(c); draw(); return; }

    i = attr(el, 'data-pk'); if (i !== null) { s.props[+i].k = el.value; save(); return; }
    i = attr(el, 'data-pv'); if (i !== null) { s.props[+i].v = el.value; save(); return; }
    i = attr(el, 'data-at'); if (i !== null) { s.abil[+i].t = el.value; save(); return; }
    i = attr(el, 'data-ad'); if (i !== null) { s.abil[+i].d = el.value; save(); return; }
    i = attr(el, 'data-it'); if (i !== null) { s.items[+i].t = el.value; save(); return; }
    i = attr(el, 'data-iq'); if (i !== null) { s.items[+i].q = el.value; save(); }
  });

  /* ---- поле: сдвиг, масштаб, правка ---- */
  function ptrCount() {
    var n = 0;
    for (var k in ptrs) if (Object.prototype.hasOwnProperty.call(ptrs, k)) n++;
    return n;
  }

  function startPan(ev) {
    pan = { x: ev.clientX, y: ev.clientY, cx: cam.x, cy: cam.y };
    applyCursor();
  }

  function startDrag(ev, oi) {
    var rm = cur(), g = tokenGeom(rm.objs[oi]), p = point(ev);
    drag = { i: oi, ox: p.x / cell - g.box.x / cell, oy: p.y / cell - g.box.y / cell };
    if (cv.setPointerCapture) { try { cv.setPointerCapture(ev.pointerId); } catch (e) {} }
  }

  /* два пальца: щипок — масштаб, вместе — сдвиг */
  function startPinch() {
    var ids = [], k;
    for (k in ptrs) if (Object.prototype.hasOwnProperty.call(ptrs, k)) ids.push(k);
    var a = ptrs[ids[0]], b = ptrs[ids[1]];
    var dx = a.x - b.x, dy = a.y - b.y;
    var d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
    var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    pinch = { d: d, z: cam.z, wx: (mx + cam.x) / cell, wy: (my + cam.y) / cell };
    drag = null; paint = null; pan = null;
    applyCursor();
  }

  function movePinch() {
    var ids = [], k;
    for (k in ptrs) if (Object.prototype.hasOwnProperty.call(ptrs, k)) ids.push(k);
    var a = ptrs[ids[0]], b = ptrs[ids[1]];
    var dx = a.x - b.x, dy = a.y - b.y;
    var d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
    var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    setZoom(pinch.z * d / pinch.d);
    cam.x = pinch.wx * cell - mx;
    cam.y = pinch.wy * cell - my;
    draw();
    syncZoom();
  }

  function endPtr(ev) {
    if (ptrs[ev.pointerId]) delete ptrs[ev.pointerId];
    if (ptrCount() < 2) pinch = null;
    if (ptrCount() > 0) return;
    if (drag || paint || pan) {
      drag = null; paint = null; pan = null;
      save();
      applyCursor();
      var list = document.getElementById('toklist');
      if (list) list.innerHTML = listHtml(cur());
    }
  }

  cv.addEventListener('pointerdown', function (ev) {
    var rm = cur();
    if (!rm) return;
    if (ev.button === 2) return;                 /* правая кнопка — своё меню */
    ev.preventDefault();
    ptrs[ev.pointerId] = screenPt(ev);
    if (ptrCount() >= 2) { startPinch(); return; }

    if (ev.button === 1) { startPan(ev); return; }

    var tool = st().tool || 'select';
    var edit = !!st().edit;
    var oi = objAt(ev);
    var o = oi >= 0 ? rm.objs[oi] : null;
    var cr = o ? creById(o.c) : null;
    var furn = !!(cr && cr.kind === 'furn');

    if (!edit) {
      /* без правки двигаются только существа, остальное тянет карту */
      if (oi >= 0 && cr) {
        selectToken(oi);
        if (furn) startPan(ev); else startDrag(ev, oi);
        return;
      }
      selectToken(-1);
      startPan(ev);
      return;
    }

    if (tool === 'select') {
      if (oi >= 0) {
        selectToken(oi);
        if (furn) startDrag(ev, oi);    /* существа в правке стоят на месте */
        return;
      }
      selectToken(-1);
      startPan(ev);
      return;
    }

    if (tool === 'erase') { paint = { erase: true }; eraseAt(ev); return; }

    if (tool === 'ewall' || tool === 'edoor') {
      var e = edgeAt(ev);
      if (e) toggleEdge(e, tool === 'edoor' ? 'door' : 'wall');
      return;
    }

    paint = { v: tool };
    paintCell(ev, tool);
  });

  cv.addEventListener('pointermove', function (ev) {
    var rm = cur();
    if (!rm) return;
    if (ptrs[ev.pointerId]) ptrs[ev.pointerId] = screenPt(ev);

    if (pinch) {
      if (ptrCount() >= 2) movePinch();
      return;
    }
    if (pan) {
      cam.x = pan.cx - (ev.clientX - pan.x);
      cam.y = pan.cy - (ev.clientY - pan.y);
      draw();
      return;
    }
    if (drag) {
      var t = rm.objs[drag.i];
      if (!t) { drag = null; return; }
      var c = creById(t.c);
      if (!c) { drag = null; return; }
      var p = point(ev);
      growTo(Math.floor(p.x / cell), Math.floor(p.y / cell));
      t.x = clamp(Math.round(p.x / cell - drag.ox), 0, MAX - 1);
      t.y = clamp(Math.round(p.y / cell - drag.oy), 0, MAX - 1);
      draw();
      return;
    }
    if (paint) {
      if (paint.erase) eraseAt(ev);
      else paintCell(ev, paint.v);
    }
  });

  cv.addEventListener('pointerup', endPtr);
  cv.addEventListener('pointercancel', endPtr);

  /* колесо мыши и щипок на тачпаде — масштаб вокруг указателя */
  cv.addEventListener('wheel', function (ev) {
    ev.preventDefault();
    var p = screenPt(ev);
    var step = ev.deltaMode === 1 ? 0.06 : 0.0015;
    zoomAt(cam.z * Math.exp(-ev.deltaY * step), p.x, p.y);
    draw();
    syncZoom();
  }, { passive: false });

  /* двойной щелчок по фишке открывает её лист */
  cv.addEventListener('dblclick', function (ev) {
    var oi = objAt(ev);
    if (oi < 0) return;
    var t = cur().objs[oi], c = t ? creById(t.c) : null;
    if (c) { selectToken(oi); openSheet(c.id); }
  });

  cv.addEventListener('contextmenu', function (ev) {
    ev.preventDefault();
    if (!st().edit) return;
    var oi = objAt(ev);
    if (oi >= 0) removeToken(oi);
  });

  /* ---- клавиши ---- */
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if (!ovl.hidden) { closeOvl(); return; }
      if (!menu.hidden) { menuOpen(false); return; }
    }
    if (ev.key !== 'Delete' && ev.key !== 'Backspace') return;
    var tag = (ev.target && ev.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    var rm = cur();
    if (rm && rm.sel >= 0) { removeToken(rm.sel); ev.preventDefault(); }
  });

  var rt = null;
  window.addEventListener('resize', function () {
    clearTimeout(rt);
    rt = setTimeout(function () { if (document.getElementById('field')) layout(); }, 120);
  });

  applyCursor();
}

/* вид поля наружу — пригодится при отладке в консоли */
D.mapView = function () { return { cam: cam, cell: cell, vw: VW, vh: VH }; };

})();
