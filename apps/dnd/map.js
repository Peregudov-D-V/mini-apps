/* Карта: клетчатое поле с несколькими видами местности и фишками.
 *
 * Текстуры рисуются на canvas по правилам самого приложения — никаких внешних
 * картинок и сетевых запросов (по правилам мини-приложений всё должно работать
 * с диска). Цвета берутся из палитры app.css, поэтому поле меняется вместе с темой.
 *
 * Фишки: игроки, чудовища, NPC и предметы. Щелчок по чудовищу открывает его
 * статблок в разделе «Правила» — карта и правила читают одну базу (data/srd.js).
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var SRD = window.SRD;

var COLS = 20, ROWS = 14;

var cv, cx, W = 0, H = 0, cell = 40, dpr = 1;
var tex = null, texSig = '';
var pending = null, drag = null, bound = false;

var GROUPS = [
  { key: 'players', k: 'pl', t: 'dn.map.players' },
  { key: 'monsters', k: 'mo', t: 'dn.map.monsters' },
  { key: 'npcs', k: 'np', t: 'dn.map.npcs' },
  { key: 'objects', k: 'ob', t: 'dn.map.objects' }
];

var KIND_NAME = { pl: 'dn.map.players', mo: 'dn.map.monsters', np: 'dn.map.npcs', ob: 'dn.map.objects' };
var KIND_VAR = { pl: '--tok-p', mo: '--tok-m', np: '--tok-n', ob: '--tok-o' };

function m() { return D.state.map; }

/* ---------- справочник фишек ---------- */

function items(groupKey) { return (SRD.tokens && SRD.tokens[groupKey]) || []; }

function findItem(k, pid) {
  for (var g = 0; g < GROUPS.length; g++) {
    if (GROUPS[g].k !== k) continue;
    var list = items(GROUPS[g].key);
    for (var i = 0; i < list.length; i++) if (list[i].id === pid) return list[i];
  }
  return null;
}

function tokenName(t) {
  var it = findItem(t.k, t.p);
  return it ? D.tx(it) : String(t.p || '');
}

/* ---------- случайные числа с зерном: текстура одна и та же после перезагрузки ---------- */

function seedOf(s) {
  var h = 2166136261;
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

  /* поляны и прогалины */
  for (var p = 0; p < COLS * ROWS * 0.35; p++)
    blob(g, R() * W, R() * H, cell * (0.5 + R() * 0.9), c3, 0.08 + R() * 0.12);

  /* кроны: тёмные кластеры из нескольких кругов */
  var trees = Math.round(COLS * ROWS * 0.55);
  for (var i = 0; i < trees; i++) {
    var x = R() * W, y = R() * H, r = cell * (0.18 + R() * 0.26);
    for (var k = 0; k < 4; k++)
      blob(g, x + (R() - 0.5) * r * 1.7, y + (R() - 0.5) * r * 1.7, r * (0.55 + R() * 0.6), c1, 0.16 + R() * 0.20);
  }

  /* листва и трава */
  for (var j = 0; j < COLS * ROWS * 0.8; j++)
    blob(g, R() * W, R() * H, cell * (0.06 + R() * 0.14), c3, 0.16 + R() * 0.22);

  /* стволы */
  g.globalAlpha = 0.28;
  g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.06);
  for (var s = 0; s < COLS * ROWS * 0.22; s++) {
    var tx = R() * W, ty = R() * H;
    g.beginPath(); g.moveTo(tx, ty); g.lineTo(tx + (R() - 0.5) * cell * 0.5, ty - cell * (0.5 + R() * 0.8)); g.stroke();
  }
  g.globalAlpha = 1;
}

function texCave(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var n = Math.round(COLS * ROWS * 1.1);
  for (var i = 0; i < n; i++)
    blob(g, R() * W, R() * H, cell * (0.18 + R() * 0.6), R() < 0.55 ? c2 : c3, 0.14 + R() * 0.22);
  /* трещины */
  g.globalAlpha = 0.5; g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.05);
  for (var k = 0; k < COLS * ROWS * 0.3; k++) {
    var x = R() * W, y = R() * H;
    g.beginPath(); g.moveTo(x, y);
    for (var s = 0; s < 3; s++) { x += (R() - 0.5) * cell * 0.8; y += (R() - 0.5) * cell * 0.8; g.lineTo(x, y); }
    g.stroke();
  }
  /* камешки */
  for (var p = 0; p < COLS * ROWS * 0.5; p++)
    blob(g, R() * W, R() * H, cell * (0.03 + R() * 0.05), c3, 0.35 + R() * 0.3);
  g.globalAlpha = 1;
}

function texCity(g, c1, c2, c3, R) {
  g.fillStyle = c1; g.fillRect(0, 0, W, H);
  var h = cell * 0.34, w = cell * 0.68;
  var row = 0;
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
  for (var y = 0; y < ROWS; y++) {
    for (var x = 0; x < COLS; x++) {
      g.globalAlpha = 0.35 + R() * 0.35;
      g.fillStyle = R() < 0.5 ? c2 : c3;
      g.fillRect(x * cell + 1.5, y * cell + 1.5, cell - 3, cell - 3);
      g.globalAlpha = 0.20;
      g.fillStyle = c1;
      g.fillRect(x * cell + 2, y * cell + cell * 0.5, cell - 4, 1);
    }
  }
  /* пыль и трещины */
  for (var i = 0; i < COLS * ROWS * 0.6; i++)
    blob(g, R() * W, R() * H, cell * 0.05 + R() * cell * 0.09, c3, 0.2 + R() * 0.25);
  g.globalAlpha = 0.35; g.strokeStyle = c1; g.lineWidth = Math.max(1, cell * 0.045);
  for (var k = 0; k < COLS * ROWS * 0.2; k++) {
    var px = R() * W, py = R() * H;
    g.beginPath(); g.moveTo(px, py);
    g.lineTo(px + (R() - 0.5) * cell, py + (R() - 0.5) * cell);
    g.stroke();
  }
  g.globalAlpha = 1;
}

function texCoast(g, c1, c2, c3, R) {
  g.fillStyle = c2; g.fillRect(0, 0, W, H);
  for (var i = 0; i < COLS * ROWS * 0.35; i++)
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
  return SRD.themes[0];
}

function texture() {
  var th = themeOf(m().theme);
  var v = th.vars;
  var c1 = D.cssv('--' + v[0]), c2 = D.cssv('--' + v[1]), c3 = D.cssv('--' + v[2]);
  var sig = [W, H, cell, th.id, c1, c2, c3].join('|');
  if (tex && texSig === sig) return tex;

  var t = document.createElement('canvas');
  t.width = W; t.height = H;
  var g = t.getContext('2d');
  var R = rng(seedOf(th.id));

  /* лёгкая разница оттенков по клеткам — чтобы поле не было плоским */
  g.fillStyle = c2; g.fillRect(0, 0, W, H);
  for (var y = 0; y < ROWS; y++) {
    for (var x = 0; x < COLS; x++) {
      var r = R();
      g.globalAlpha = 0.05 + r * 0.09;
      g.fillStyle = r < 0.4 ? c1 : (r < 0.75 ? c3 : c2);
      g.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  g.globalAlpha = 1;

  (TEX[th.id] || texForest)(g, c1, c2, c3, R);

  tex = t; texSig = sig;
  return t;
}

/* ---------- отрисовка ---------- */

function drawGrid() {
  var ink = D.cssv('--map-ink'), ink2 = D.cssv('--map-ink2');
  var x, y;
  cx.strokeStyle = ink; cx.lineWidth = 1;
  cx.beginPath();
  for (x = 0; x <= COLS; x++) { cx.moveTo(Math.round(x * cell) + 0.5, 0); cx.lineTo(Math.round(x * cell) + 0.5, H); }
  for (y = 0; y <= ROWS; y++) { cx.moveTo(0, Math.round(y * cell) + 0.5); cx.lineTo(W, Math.round(y * cell) + 0.5); }
  cx.stroke();

  cx.strokeStyle = ink2; cx.beginPath();
  for (x = 0; x <= COLS; x += 5) { cx.moveTo(Math.round(x * cell) + 0.5, 0); cx.lineTo(Math.round(x * cell) + 0.5, H); }
  for (y = 0; y <= ROWS; y += 5) { cx.moveTo(0, Math.round(y * cell) + 0.5); cx.lineTo(W, Math.round(y * cell) + 0.5); }
  cx.stroke();
}

function tokenRadius(t) {
  var it = findItem(t.k, t.p);
  return cell * (it && it.big ? 0.62 : 0.44);
}

function drawToken(t, selected) {
  var x = t.x * cell + cell / 2, y = t.y * cell + cell / 2;
  var r = tokenRadius(t);
  var fill = D.cssv(KIND_VAR[t.k] || '--tok-o');
  var ink = D.cssv('--ink');
  var paper = D.cssv('--panel');

  cx.save();
  cx.shadowColor = 'rgba(0,0,0,.45)';
  cx.shadowBlur = Math.max(3, cell * 0.14);
  cx.shadowOffsetY = Math.max(1, cell * 0.06);

  cx.fillStyle = fill;
  if (t.k === 'ob') {
    roundRect(cx, x - r, y - r, r * 2, r * 2, Math.max(2, r * 0.28));
    cx.fill();
  } else {
    cx.beginPath(); cx.arc(x, y, r, 0, 6.2832); cx.fill();
  }
  cx.restore();

  /* ободок и подпись */
  cx.lineWidth = Math.max(1, cell * 0.045);
  cx.strokeStyle = ink;
  cx.globalAlpha = 0.55;
  if (t.k === 'ob') {
    roundRect(cx, x - r, y - r, r * 2, r * 2, Math.max(2, r * 0.28));
    cx.stroke();
  } else {
    cx.beginPath(); cx.arc(x, y, r, 0, 6.2832); cx.stroke();
  }
  cx.globalAlpha = 1;

  var it = findItem(t.k, t.p);
  var mark = it && it.mark ? it.mark : '?';
  cx.fillStyle = paper;
  cx.font = '600 ' + Math.round(r * 1.1) + 'px Georgia, "Times New Roman", serif';
  cx.textAlign = 'center';
  cx.textBaseline = 'middle';
  cx.fillText(mark, x, y + r * 0.06);

  if (selected) {
    cx.save();
    cx.setLineDash([Math.max(3, cell * 0.12), Math.max(2, cell * 0.08)]);
    cx.strokeStyle = D.cssv('--gold');
    cx.lineWidth = Math.max(1.5, cell * 0.07);
    cx.beginPath();
    cx.arc(x, y, r + Math.max(2, cell * 0.09), 0, 6.2832);
    cx.stroke();
    cx.restore();
  }
}

function draw() {
  if (!cx) return;
  cx.clearRect(0, 0, W, H);
  cx.drawImage(texture(), 0, 0, W, H);
  if (m().grid) drawGrid();
  var list = m().tokens || [];
  for (var i = 0; i < list.length; i++) drawToken(list[i], i === m().sel);
}

function layout() {
  cv = document.getElementById('field');
  if (!cv) return;
  cx = cv.getContext('2d');

  var box = cv.parentNode.clientWidth || 640;
  var avail = Math.max(240, box - 18);
  cell = Math.max(16, Math.min(58, Math.floor(avail / COLS)));
  W = cell * COLS; H = cell * ROWS;
  dpr = Math.min(2, window.devicePixelRatio || 1);

  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  cv.style.width = W + 'px';
  cv.style.height = H + 'px';
  cx.setTransform(dpr, 0, 0, dpr, 0, 0);
  tex = null;
  draw();
}

/* ---------- попадание по клетке ---------- */

function point(ev) {
  var r = cv.getBoundingClientRect();
  return { x: (ev.clientX - r.left) * (W / r.width), y: (ev.clientY - r.top) * (H / r.height) };
}

function cellOf(ev) {
  var p = point(ev);
  return {
    i: Math.max(0, Math.min(COLS - 1, Math.floor(p.x / cell))),
    j: Math.max(0, Math.min(ROWS - 1, Math.floor(p.y / cell)))
  };
}

function tokenAt(ev) {
  var p = point(ev), list = m().tokens || [];
  for (var i = list.length - 1; i >= 0; i--) {
    var t = list[i];
    var cxp = t.x * cell + cell / 2, cyp = t.y * cell + cell / 2;
    var r = tokenRadius(t);
    var dx = p.x - cxp, dy = p.y - cyp;
    if (dx * dx + dy * dy <= r * r) return i;
  }
  return -1;
}

/* ---------- панель, палитра, список ---------- */

function barHtml() {
  var out = '<span class="lbl">' + D.esc(D.t('dn.map.terrain', 'Ground')) + '</span>';
  for (var i = 0; i < SRD.themes.length; i++) {
    var th = SRD.themes[i];
    out += '<button class="chip' + (m().theme === th.id ? ' on' : '') + '" type="button" data-theme="' + th.id + '">' +
      D.esc(D.tx(th)) + '</button>';
  }
  out += '<label class="chk"><input type="checkbox" id="gridOn"' + (m().grid ? ' checked' : '') + '>' +
    '<span>' + D.esc(D.t('dn.map.grid', 'Grid')) + '</span></label>' +
    '<button class="btn seal" type="button" data-clearmap="1">' + D.esc(D.t('dn.map.clear', 'Clear')) + '</button>';
  return out;
}

function paletteHtml() {
  var out = '';
  for (var g = 0; g < GROUPS.length; g++) {
    var gr = GROUPS[g], list = items(gr.key);
    out += '<p class="cap" style="margin-top:' + (g ? '12px' : '2px') + '">' + D.esc(D.t(gr.t, gr.key)) + '</p>' +
      '<div class="palette">';
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var on = pending && pending.k === gr.k && pending.p === it.id;
      out += '<button class="pch ' + gr.k + (on ? ' on' : '') + '" type="button" data-pk="' + gr.k + '" data-pid="' + it.id + '">' +
        '<span class="dot">' + D.esc(it.mark || '?') + '</span>' +
        '<span>' + D.esc(D.tx(it)) + '</span></button>';
    }
    out += '</div>';
  }
  return out;
}

function listHtml() {
  var list = m().tokens || [];
  if (!list.length) return '<li class="empty">' + D.esc(D.t('dn.map.pick', 'Nothing placed yet.')) + '</li>';
  var out = '';
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    out += '<li><span class="dot" style="background:var(' + KIND_VAR[t.k] + ')"></span>' +
      '<button class="nm2" type="button" data-goto="' + i + '" style="border:0;background:none;text-align:left;padding:0;cursor:pointer">' +
        D.esc(tokenName(t)) + '</button>' +
      '<span class="xy">' + (t.x + 1) + ':' + (t.y + 1) + '</span>' +
      '<button type="button" data-del="' + i + '" aria-label="' + D.esc(D.t('dn.map.remove', 'Remove')) + '">\u2715</button></li>';
  }
  return out;
}

function cardHtml() {
  var list = m().tokens || [], i = m().sel;
  if (i < 0 || !list[i]) return '';
  var t = list[i], it = findItem(t.k, t.p);
  var out = '<p class="cap">' + D.esc(D.t('dn.map.selected', 'Selected')) + '</p>' +
    '<p class="rowline"><b>' + D.esc(tokenName(t)) + '</b></p>' +
    '<p class="hint">' + D.esc(D.t(KIND_NAME[t.k] || 'dn.map.objects', t.k)) + ' \u00b7 ' +
      D.esc(D.t('dn.map.cell', 'cell')) + ' ' + (t.x + 1) + ':' + (t.y + 1) + '</p>';
  if (it && it.ref) {
    out += '<div class="refs"><a href="' + D.articleUrl(it.ref) + '">' +
      D.esc(D.t('dn.map.stat', 'Stat block')) + '</a>' +
      '<a href="' + D.articleUrl('bestiary') + '">' + D.esc(D.t('dn.map.bestiary', 'Bestiary')) + '</a></div>';
  }
  out += '<div class="refs"><button type="button" data-delcard="1">' + D.esc(D.t('dn.map.remove', 'Remove')) + '</button></div>';
  return out;
}

/* ---------- события ---------- */

function select(i) {
  m().sel = i;
  D.save();
  var card = document.getElementById('selCard');
  if (card) {
    var h = cardHtml();
    card.hidden = !h;
    card.innerHTML = h;
  }
  draw();
}

function refreshList() {
  var ul = document.getElementById('toklist');
  if (ul) ul.innerHTML = listHtml();
}

function renderMap() {
  var bar = document.getElementById('mapbar');
  if (bar) bar.innerHTML = barHtml();
  var pal = document.getElementById('palette');
  if (pal) pal.innerHTML = paletteHtml();
  refreshList();
  var card = document.getElementById('selCard');
  if (card) {
    var h = cardHtml();
    card.hidden = !h;
    card.innerHTML = h;
  }
  layout();
  bind();
}

function place(k, pid, c) {
  var list = m().tokens;
  for (var i = 0; i < list.length; i++)
    if (list[i].x === c.i && list[i].y === c.j && list[i].k !== 'ob') return -1;
  list.push({ k: k, p: pid, x: c.i, y: c.j });
  m().sel = list.length - 1;
  D.save();
  return m().sel;
}

function removeAt(i) {
  var list = m().tokens;
  if (i < 0 || !list[i]) return;
  list.splice(i, 1);
  if (m().sel >= list.length) m().sel = list.length - 1;
  D.save();
  refreshList();
  select(m().sel);
}

function bind() {
  if (bound) return;
  var bar = document.getElementById('mapbar');
  var pal = document.getElementById('palette');
  var aside = document.getElementById('toklist');
  cv = document.getElementById('field');
  if (!cv || !bar || !pal || !aside) return;
  bound = true;

  bar.addEventListener('click', function (ev) {
    var t = ev.target;
    var th = t.getAttribute && t.getAttribute('data-theme');
    if (th) { m().theme = th; D.save(); renderMap(); return; }
    if (t.getAttribute && t.getAttribute('data-clearmap')) {
      if (!(m().tokens || []).length) return;
      if (!window.confirm(D.t('dn.map.confirm', 'Clear the field?'))) return;
      m().tokens = []; m().sel = -1; D.save(); renderMap();
    }
  });
  bar.addEventListener('change', function (ev) {
    if (ev.target && ev.target.id === 'gridOn') { m().grid = !!ev.target.checked; D.save(); draw(); }
  });

  pal.addEventListener('click', function (ev) {
    var t = ev.target;
    var k = attr(t, 'data-pk'), pid = attr(t, 'data-pid');
    if (!k || !pid) return;
    pending = (pending && pending.k === k && pending.p === pid) ? null : { k: k, p: pid };
    pal.innerHTML = paletteHtml();
    draw();
  });

  aside.addEventListener('click', function (ev) {
    var t = ev.target;
    var d = attr(t, 'data-del'), g = attr(t, 'data-goto');
    if (d !== null) { removeAt(+d); return; }
    if (g !== null) { select(+g); }
  });

  var card = document.getElementById('selCard');
  if (card) card.addEventListener('click', function (ev) {
    if (attr(ev.target, 'data-delcard') !== null) removeAt(m().sel);
  });

  /* поле */
  cv.addEventListener('pointerdown', function (ev) {
    ev.preventDefault();
    var i = tokenAt(ev);
    if (i >= 0) {
      drag = { i: i, x: ev.clientX, y: ev.clientY, moved: false };
      select(i);
      if (cv.setPointerCapture) cv.setPointerCapture(ev.pointerId);
      return;
    }
    if (pending) {
      var c = cellOf(ev);
      if (place(pending.k, pending.p, c) >= 0) { refreshList(); select(m().sel); }
      return;
    }
    select(-1);
  });

  cv.addEventListener('pointermove', function (ev) {
    if (!drag) return;
    var c = cellOf(ev), t = m().tokens[drag.i];
    if (!t) return;
    if (t.x !== c.i || t.y !== c.j) {
      t.x = c.i; t.y = c.j; drag.moved = true;
      D.save(); refreshList(); draw();
    }
  });

  cv.addEventListener('pointerup', function () {
    if (drag) { drag = null; D.save(); }
  });

  cv.addEventListener('dblclick', function (ev) {
    var i = tokenAt(ev);
    if (i >= 0) removeAt(i);
  });

  cv.addEventListener('contextmenu', function (ev) {
    ev.preventDefault();
    var i = tokenAt(ev);
    if (i >= 0) removeAt(i);
  });

  var rt = null;
  window.addEventListener('resize', function () {
    clearTimeout(rt);
    rt = setTimeout(function () { if (document.getElementById('field')) layout(); }, 120);
  });
}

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

D.pages = D.pages || {};
D.pages.map = renderMap;

})();
