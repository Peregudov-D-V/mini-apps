/* Журнал изменений как мини-приложение.
 *
 * Данные — те же, что у страницы /changes/: changes.json в репозитории главной
 * и его части из поля parts (например, apps/game-engine.json — события движка).
 * Адрес абсолютный (/changes/changes.json), потому что приложение живёт на том же
 * домене, что и сайт: в репозитории мини-приложений этих данных нет.
 *
 * Как устроен выбор (по умолчанию всё свёрнуто):
 *   ничего → виден только список файлов, столбцов-дат нет;
 *   файл   → столбцы = даты, когда он менялся;
 *   дата   → строки = файлы, изменённые в этот день (столбец один);
 *   ячейка → то же, что дата, и выбранная строка подсвечена.
 */
(function () {
'use strict';

var $ = function (id) { return document.getElementById(id); };
var SYM = { add: '\u271A', edit: '\u270E', del: '\u2716', move: '\u21C4' };
var W = { small: 0, big: 1, core: 2 };

var ALL = [], BYID = {}, REV = {}, EV = [];
var PATHS = [], HIT = {}, DATA = null;
var COLL = {}, MODE = '', FILE = '', EVSEL = '', CELL = '';
var FILTER = 'all', RAW = true;

function L() { return (window.UI && UI.lang && UI.lang()) || 'en'; }
function T(k, fb) { return (window.t ? window.t(k, fb) : fb); }
function tr(o, b) { var ru = L() === 'ru'; return (ru && o[b + 'Ru']) || o[b] || ''; }
function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
  });
}
function dshort(d) { var p = String(d).split('-'); return p.length === 3 ? p[2] + '.' + p[1] : d; }
function dfull(d) { var p = String(d).split('-'); return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : d; }
function wOf(e) { return W[e.w] === undefined ? 'big' : e.w; }
function wName(w) { return T('jn.imp.' + w, w); }
function areaName(a) { return T('jn.area.' + a, a); }

function sortEvents(list) {
  return list.map(function (e, i) { return { e: e, i: i }; })
    .sort(function (a, b) {
      if (a.e.date !== b.e.date) return a.e.date < b.e.date ? -1 : 1;
      return a.i - b.i;
    }).map(function (x) { return x.e; });
}

/* ---------- индексы ---------- */
function init(src) {
  DATA = src;
  ALL = sortEvents((src && src.events) || []);
  ALL.forEach(function (e) { BYID[e.id] = e; REV[e.id] = []; });
  ALL.forEach(function (e) {
    (e.depends || []).forEach(function (id) { if (REV[id] && REV[id].indexOf(e) < 0) REV[id].push(e); });
  });
  rebuild();
}

function shown(e) {
  if (e.raw && !RAW) return false;
  var w = wOf(e);
  if (FILTER === 'core') return w === 'core';
  if (FILTER === 'big') return w !== 'small';
  return true;
}

function rebuild() {
  EV = ALL.filter(shown);
  PATHS = []; HIT = {};
  EV.forEach(function (e) {
    (e.files || []).forEach(function (f) {
      if (!HIT[f.p]) { HIT[f.p] = {}; PATHS.push(f.p); }
      HIT[f.p][e.id] = f;
    });
  });
  PATHS.sort();
  draw();
}

/* ---------- выбор ---------- */
function pickFile(p) {
  MODE = 'file'; FILE = p; EVSEL = ''; CELL = '';
  openAncestors([p]);
  draw();
}
function pickDate(id) {
  var ev = BYID[id];
  if (!ev) return;
  MODE = 'date'; EVSEL = id; CELL = '';
  openAncestors((ev.files || []).map(function (f) { return f.p; }));
  draw();
}
function pickCell(p, id) {
  if (!BYID[id]) return;
  MODE = 'date'; EVSEL = id; CELL = p;
  openAncestors([p]);
  draw();
  if ($('det').scrollIntoView) $('det').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function resetPick() { MODE = ''; FILE = ''; EVSEL = ''; CELL = ''; draw(); }

function scope() {
  var ev = MODE === 'date' ? BYID[EVSEL] : null;
  if (ev && EV.indexOf(ev) < 0) { MODE = ''; FILE = ''; EVSEL = ''; CELL = ''; ev = null; }
  if (MODE === 'file') {
    var cols = EV.filter(function (e) { return HIT[FILE] && HIT[FILE][e.id]; });
    return { mode: 'file', ev: null, cols: cols, rows: [FILE] };
  }
  if (MODE === 'date' && ev) {
    return { mode: 'date', ev: ev, cols: [ev], rows: (ev.files || []).map(function (f) { return f.p; }).sort() };
  }
  return { mode: '', ev: null, cols: [], rows: PATHS.slice() };
}

/* ---------- рисование ---------- */
function draw() {
  if (!DATA) return;
  var sc = scope();
  var head = '<th class="corner">' + esc(sc.cols.length ? T('jn.files', 'files \\ time') : T('jn.col.filesonly', 'files')) + '</th>';
  sc.cols.forEach(function (e) {
    var on = sc.mode === 'date' && sc.ev.id === e.id ? ' on' : '';
    head += '<th class="ev w-' + wOf(e) + on + '" data-id="' + esc(e.id) + '">' +
      '<button type="button" data-id="' + esc(e.id) + '"><b>' + dshort(e.date) + '<i class="wk"></i></b>' +
      '<span>' + esc(tr(e, 'title')) + '</span></button></th>';
  });
  $('hrow').innerHTML = head;
  $('tbody').innerHTML = rows(sc);
  $('board').hidden = false;
  applyFolds();
  summary(sc);
  hint(sc);
  crumbs(sc);
  if (sc.mode === 'date') renderEvent(sc.ev);
  else { $('det').hidden = true; $('det').innerHTML = ''; }
}

function summary(sc) {
  var s = $('sum');
  if (!DATA) { s.textContent = T('jn.loading', 'loading events…'); return; }
  if (!EV.length) { s.textContent = T('jn.empty', 'nothing matches'); return; }
  var txt = T('jn.sum', '{0} events · {1} files · {2}–{3}')
    .replace('{0}', EV.length).replace('{1}', PATHS.length)
    .replace('{2}', dshort(ALL[0].date)).replace('{3}', dshort(ALL[ALL.length - 1].date));
  s.textContent = txt;
}

function hint(sc) {
  var h = $('hint');
  if (!EV.length) h.textContent = '';
  else if (sc.mode === 'date') h.textContent = '';
  else if (sc.mode === 'file') h.textContent = sc.cols.length ? '' : T('jn.hint.nodates', 'no visible changes for this file');
  else h.textContent = T('jn.hint.file', 'pick a file — its dates will appear');
  h.hidden = !h.textContent;
}

function crumbs(sc) {
  var box = $('crumbs');
  if (!sc.mode) { box.innerHTML = ''; box.hidden = true; return; }
  var html = '<button class="crb" type="button" data-reset="1">' + esc(T('jn.crumb.all', 'all files')) + '</button>' +
    '<span class="csep">\u203A</span>';
  if (sc.mode === 'file') html += '<span class="cnow">' + esc(FILE) + '</span>';
  else html += '<span class="cnow">' + dshort(sc.ev.date) + ' · ' + esc(tr(sc.ev, 'title')) + '</span>';
  html += '<button class="crx" type="button" data-reset="1" aria-label="' + esc(T('jn.reset', 'reset')) + '">\u2715</button>';
  box.innerHTML = html;
  box.hidden = false;
}

function buildTree(paths) {
  var root = { n: '', p: '', dir: true, kids: [] };
  paths.forEach(function (path) {
    var parts = path.split('/'), cur = root, seg = '';
    for (var i = 0; i < parts.length; i++) {
      seg = seg ? seg + '/' + parts[i] : parts[i];
      var last = i === parts.length - 1, kid = null;
      for (var j = 0; j < cur.kids.length; j++) if (cur.kids[j].n === parts[i]) { kid = cur.kids[j]; break; }
      if (!kid) { kid = { n: parts[i], p: seg, dir: !last, kids: [] }; cur.kids.push(kid); }
      cur = kid;
    }
  });
  (function sort(node) {
    node.kids.sort(function (a, b) {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      var x = a.n.toLowerCase(), y = b.n.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    node.kids.forEach(sort);
  })(root);
  return root;
}

function rows(sc) {
  var out = [];
  (function walk(node, depth) {
    node.kids.forEach(function (k) {
      var cells = '';
      sc.cols.forEach(function (e) {
        var hit = HIT[k.p] && HIT[k.p][e.id];
        var on = hit && CELL && k.p === CELL && sc.ev && e.id === sc.ev.id ? ' on' : '';
        cells += '<td class="c' + (hit ? ' k ' + hit.k : '') + on + '"' +
          (hit ? ' data-id="' + esc(e.id) + '" data-path="' + esc(k.p) + '" title="' + esc(dfull(e.date) + ' · ' + tr(e, 'title')) + '"' : '') + '>' +
          (hit ? (SYM[hit.k] || '') : '') + '</td>';
      });
      var th = '<th style="padding-left:' + (6 + depth * 11) + 'px">';
      if (k.dir) {
        th += '<button class="fold" type="button" data-fold="' + esc(k.p) + '">\u25BE</button>' +
          '<span class="fn">' + esc(k.n) + '/</span>';
      } else {
        th += '<button class="fname" type="button" data-file="' + esc(k.p) + '" title="' + esc(k.p) + '">' + esc(k.n) + '</button>';
      }
      out.push('<tr class="' + (k.dir ? 'dir' : 'file') + '" data-' + (k.dir ? 'dir' : 'path') + '="' + esc(k.p) + '">' +
        th + '</th>' + cells + '</tr>');
      if (k.dir) walk(k, depth + 1);
    });
  })(buildTree(sc.rows), 0);
  return out.join('');
}

/* ---------- сворачивание папок ---------- */
function openAncestors(paths) {
  paths.forEach(function (p) {
    var parts = p.split('/');
    for (var i = 1; i < parts.length; i++) COLL[parts.slice(0, i).join('/')] = false;
  });
}
function applyFolds() {
  var list = $('tbody').getElementsByTagName('tr');
  for (var i = 0; i < list.length; i++) {
    var tr2 = list[i];
    var p = tr2.getAttribute('data-dir') || tr2.getAttribute('data-path') || '';
    var parts = p.split('/'), hide = false;
    for (var j = 1; j < parts.length; j++) {
      if (COLL[parts.slice(0, j).join('/')]) { hide = true; break; }
    }
    var base = tr2.getAttribute('data-dir') ? 'dir' : 'file';
    var sel = (MODE === 'file' && p === FILE) || (MODE === 'date' && !!CELL && p === CELL);
    tr2.className = base + (sel ? ' sel' : '') + (hide ? ' hide' : '');
    var fold = tr2.querySelector('.fold');
    if (fold) fold.textContent = COLL[p] ? '\u25B8' : '\u25BE';
  }
}

/* ---------- подробности события ---------- */
function renderEvent(e) {
  var h = '<div class="dd">' + dfull(e.date) + ' · ' + esc(areaName(e.area)) +
    '<span class="wchip ' + wOf(e) + '">' + esc(wName(wOf(e))) + '</span>' +
    (e.raw ? '<span class="wchip raw">' + esc(T('jn.raw', 'raw')) + '</span>' : '') + '</div>';
  h += '<h2>' + esc(tr(e, 'title')) + '</h2>';
  if (tr(e, 'note')) h += '<p class="nt">' + esc(tr(e, 'note')) + '</p>';
  h += '<h3>' + esc(T('jn.detail.files', 'Files')) + ' · ' + ((e.files || []).length) + '</h3><ul class="flist">';
  (e.files || []).forEach(function (f) {
    h += '<li class="fl" data-file="' + esc(f.p) + '"><i class="mk ' + f.k + '"></i><code>' + esc(f.p) + '</code>' +
      (tr(f, 'n') ? '<span class="fn">' + esc(tr(f, 'n')) + '</span>' : '') + '</li>';
  });
  h += '</ul>';

  var deps = (e.depends || []).map(function (id) { return BYID[id]; }).filter(Boolean);
  h += '<h3>' + esc(T('jn.detail.deps', 'Rests on')) + (deps.length ? ' · ' + deps.length : '') + '</h3>';
  if (!deps.length) h += '<p class="nt">' + esc(T('jn.first', 'nothing — the first link')) + '</p>';
  deps.forEach(function (d) {
    h += '<button class="lnk" type="button" data-goto="' + esc(d.id) + '">' + dshort(d.date) + ' · ' + esc(tr(d, 'title')) + '</button><br>';
  });

  var rev = REV[e.id] || [];
  h += '<h3>' + esc(T('jn.detail.used', 'Used by')) + (rev.length ? ' · ' + rev.length : '') + '</h3>';
  if (!rev.length) h += '<p class="nt">' + esc(T('jn.last', 'nothing yet — the newest')) + '</p>';
  rev.forEach(function (r) {
    h += '<button class="lnk" type="button" data-goto="' + esc(r.id) + '">' + dshort(r.date) + ' · ' + esc(tr(r, 'title')) + '</button><br>';
  });

  $('det').innerHTML = h;
  $('det').hidden = false;
}

/* ---------- события интерфейса ---------- */
function closest(el, attr) {
  while (el && el !== document) {
    if (el.hasAttribute && el.hasAttribute(attr)) return el;
    el = el.parentNode;
  }
  return null;
}

$('board').addEventListener('click', function (ev) {
  var t = closest(ev.target, 'data-fold');
  if (t) { var p = t.getAttribute('data-fold'); COLL[p] = !COLL[p]; draw(); return; }
  t = closest(ev.target, 'data-file');
  if (t) { pickFile(t.getAttribute('data-file')); return; }
  t = closest(ev.target, 'data-path');
  if (t && t.getAttribute('data-id')) { pickCell(t.getAttribute('data-path'), t.getAttribute('data-id')); return; }
  t = closest(ev.target, 'data-id');
  if (t) { pickDate(t.getAttribute('data-id')); }
});

$('det').addEventListener('click', function (ev) {
  var t = closest(ev.target, 'data-file');
  if (t) { pickFile(t.getAttribute('data-file')); return; }
  t = closest(ev.target, 'data-goto');
  if (t) { pickDate(t.getAttribute('data-goto')); }
});

$('crumbs').addEventListener('click', function (ev) {
  if (closest(ev.target, 'data-reset')) resetPick();
});

$('flt').addEventListener('click', function (ev) {
  var b = closest(ev.target, 'data-f');
  if (!b) return;
  FILTER = b.getAttribute('data-f');
  var list = $('flt').getElementsByTagName('button');
  for (var i = 0; i < list.length; i++) {
    var on = list[i] === b;
    list[i].className = 'seg' + (on ? ' on' : '');
    list[i].setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  resetPick();
});

$('raw').addEventListener('change', function () {
  RAW = this.checked;
  resetPick();
});

if (window.UI) {
  UI.onLang = function () {
    if (!DATA) return;
    draw();
  };
}

/* ---------- загрузка данных ---------- */
/* части журнала (parts основного файла; пути от /changes/) */
function loadParts(data) {
  var parts = (data && data.parts) || [];
  if (!parts.length) return data;
  return Promise.all(parts.map(function (p) {
    return fetch('/changes/' + p, { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (x) { return (x && x.events) || []; });
  })).then(function (lists) {
    data.events = (data.events || []).concat.apply(data.events || [], lists);
    return data;
  });
}

if (!window.fetch) {
  $('sum').textContent = T('jn.failed', 'the journal did not load');
} else {
  $('sum').textContent = T('jn.loading', 'loading events…');
  fetch('/changes/changes.json', { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(loadParts)
    .then(function (data) { init(data); })
    .catch(function () {
      $('sum').innerHTML = esc(T('jn.failed', 'the journal did not load')) + ' · ' +
        esc(T('jn.offline', 'Opened from disk? The journal is data on the site.'));
      $('board').hidden = true;
    });
}
})();
