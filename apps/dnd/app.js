/* D&D table — ядро: общее состояние, существа, комнаты, шапка.
 *
 * Приложение разделено на три страницы, по одной на раздел:
 *     index.html — лист персонажа (sheet.js)
 *     map.html   — карта           (map.js)
 *     rules.html — правила         (rules.js)
 * Каждая страница грузит это ядро, базу data/srd.js и свой модуль; раздел
 * определяется атрибутом data-page на <body>.
 *
 * Здесь лежит то, что нужно всем трём страницам сразу:
 *   существа — список (state.map.roster) с листами, размерами, значками и поворотом;
 *   комнаты  — поле, клетки, рёбра и расстановка (state.map.rooms);
 *   шапка    — кнопка комнаты и значок своего персонажа (одни и те же на всех страницах).
 *
 * Всё, что вписал игрок, лежит в браузере под одним ключом miniapps.dnd.state —
 * страницы читают и пишут его сообща, сети нет.
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var KEY = 'miniapps.dnd.state';
var PAGE = 'sheet';
var MAPV = 4;               /* версия данных карты и существ */
var MIN = 4, MAX = 120;     /* пределы поля комнаты в клетках */

function SRD() { return window.SRD || {}; }
function CAT() { return window.CAT || {}; }

/* ---------- надписи и мелочи ---------- */

D.t = function (k, fb) { return window.t ? window.t(k, fb) : fb; };
D.lang = function () { return (window.UI && UI.lang && UI.lang()) || 'en'; };
D.ru = function () { return D.lang() === 'ru'; };

/* пара «по-русски / по-английски» в данных */
D.tx = function (o) {
  if (!o) return '';
  return D.ru() ? (o.t || o.tEn || '') : (o.tEn || o.t || '');
};

D.esc = function (s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
  });
};

D.sgn = function (n) { n = +n || 0; return (n < 0 ? '\u2212' : '+') + Math.abs(n); };
D.mod = function (v) { return Math.floor(((+v || 10) - 10) / 2); };
D.pb = function (lv) {
  lv = Math.max(1, Math.min(20, +lv || 1));
  return Math.floor((lv - 1) / 4) + 2;
};
D.cssv = function (name) {
  var v = getComputedStyle(document.documentElement).getPropertyValue(name);
  return (v || '').trim() || '#000';
};

/* ---------- состояние ---------- */

function defaults() {
  return {
    sheet: {
      name: '', race: '', cls: '', level: 1, bg: '', align: '', sex: '',
      ab: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
      prof: {},          /* навык -> 1 (владение) или 2 (компетентность) */
      saveProf: {},      /* характеристика -> true */
      st: { hp: '', hpmax: '', ac: '', init: '', speed: '30', hd: '1d8' },
      attacks: [{ n: '', m: '', d: '' }, { n: '', m: '', d: '' }, { n: '', m: '', d: '' }],
      tx: { equip: '', feats: '', spells: '', notes: '' }
    },
    sheetImported: false,  /* старый одиночный лист уже переехал в существо */
    me: '',                /* id существа, которым играет человек */
    map: {
      theme: 'forest', grid: true, tool: 'select', edit: false,
      v: MAPV,
      rooms: [],         /* комнаты: поле, клетки, рёбра и расстановка существ */
      sel: 0,            /* выбранная комната */
      roster: [],        /* созданные существа: листы, размеры, картинки, поворот */
      csel: -1,          /* выбранное существо в списке под картой */
      tokens: []         /* старые фишки простой карты — переезжают в первую комнату */
    },
    log: []
  };
}

function patch(dst, src) {
  if (!src) return dst;
  for (var k in src) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    var v = src[k], d = dst[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && d && typeof d === 'object' && !Array.isArray(d)) patch(d, v);
    else if (Array.isArray(v) && Array.isArray(d)) dst[k] = v;
    else dst[k] = v;
  }
  return dst;
}

D.state = defaults();
D.defaults = defaults;   /* лист берёт чистый образец для кнопки «очистить» */
D.MAPV = MAPV;

D.save = function () {
  try { localStorage.setItem(KEY, JSON.stringify(D.state)); } catch (e) {}
};

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
}

/* ---------- разделы ---------- */

D.page = function () { return PAGE; };
D.pages = D.pages || {};

D.render = function () {
  var f = D.pages[PAGE];
  D.head();
  if (!f) return;
  try { f(); } catch (e) { if (window.console) console.error(e); }
};

/* ссылка на статью правил: внутри раздела — без перезагрузки, снаружи — переход */
D.articleUrl = function (id) { return 'rules.html#' + encodeURIComponent(id); };

D.openArticle = function (id) {
  if (PAGE === 'rules' && D.rules) { D.rules.open(id); return; }
  location.href = D.articleUrl(id);
};

/* ---------- броски ---------- */

D.roll = function (label, m) {
  var d = 1 + Math.floor(Math.random() * 20);
  var bonus = +m || 0;
  D.state.log.unshift({ n: label, d: d, m: bonus, t: d + bonus });
  if (D.state.log.length > 12) D.state.log.length = 12;
  D.save();
  D.render();
};

D.last = function () { return D.state.log[0] || null; };

/* ======================================================================
 *  СУЩЕСТВА: общие мелочи
 * ==================================================================== */

D.uid = function (p) {
  return (p || 'x') + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
};

D.clamp = function (v, a, b) { v = +v || 0; return v < a ? a : (v > b ? b : v); };

D.SIZES = [0.25, 1, 2, 3];

D.sizeCell = function (v) {
  v = +v || 1;
  for (var i = 0; i < D.SIZES.length; i++) if (Math.abs(D.SIZES[i] - v) < 0.01) return D.SIZES[i];
  if (v < 0.5) return 0.25;
  if (v < 1.5) return 1;
  if (v < 2.5) return 2;
  return 3;
};

/* цвета и надписи по роду существа: игрок, NPC, чудовище, нежить, мебель */
D.KIND_VAR = { pc: '--tok-p', npc: '--tok-n', mon: '--tok-m', und: '--tok-u', furn: '--tok-o' };
D.KIND_T = {
  pc: 'dn.kind.pc', npc: 'dn.kind.npc', mon: 'dn.kind.mon',
  und: 'dn.kind.und', furn: 'dn.kind.furn'
};
D.KINDS = ['pc', 'npc', 'mon', 'und', 'furn'];

/* знаки на фишке, если игрок не выбрал свою букву */
D.SYMBOLS = ['\u2694', '\uD83D\uDEE1', '\uD83C\uDFF9', '\uD83D\uDD2E', '\uD83D\uDC3A',
  '\uD83D\uDC80', '\uD83D\uDC7B', '\uD83D\uDC51', '\u26CF', '\uD83C\uDFAD', '\uD83D\uDD25', '\u269C'];

/* ---------- лист существа ---------- */

D.blankSheet = function () {
  return {
    race: '', raceEn: '', und: '', cls: '', level: 1, sex: '', bg: '', align: '',
    ab: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    prof: {}, saveProf: {},
    ac: '', hp: '', hpmax: '', speed: '', init: '', hd: '',
    props: [], abil: [], items: [], notes: '',
    attacks: [{ n: '', m: '', d: '' }, { n: '', m: '', d: '' }, { n: '', m: '', d: '' }],
    tx: { equip: '', feats: '', spells: '' }
  };
};

function str(v) { return String(v === undefined || v === null ? '' : v); }

/* лист из чего угодно: старый лист страницы (s.st, s.tx) и старый лист карты */
D.normSheet = function (s) {
  s = s || {};
  var out = D.blankSheet(), k, i;
  var st = s.st && typeof s.st === 'object' ? s.st : {};
  var tx = s.tx && typeof s.tx === 'object' ? s.tx : {};

  out.race = str(s.race);
  out.raceEn = str(s.raceEn);
  out.und = str(s.und);
  out.cls = str(s.cls);
  out.bg = str(s.bg);
  out.align = str(s.align);
  out.sex = s.sex === 'm' || s.sex === 'f' ? s.sex : '';
  out.level = D.clamp(Math.round(+s.level || 1), 1, 20);

  for (k in out.ab) {
    if (!Object.prototype.hasOwnProperty.call(out.ab, k)) continue;
    if (s.ab && s.ab[k] !== undefined) out.ab[k] = D.clamp(Math.round(+s.ab[k] || 10), 1, 30);
  }

  out.hp = str(s.hp !== undefined && s.hp !== null && s.hp !== '' ? s.hp : st.hp);
  out.hpmax = str(s.hpmax !== undefined && s.hpmax !== null && s.hpmax !== '' ? s.hpmax : st.hpmax);
  out.ac = str(s.ac !== undefined && s.ac !== null && s.ac !== '' ? s.ac : st.ac);
  out.speed = str(s.speed !== undefined && s.speed !== null && s.speed !== '' ? s.speed : st.speed);
  out.init = str(s.init !== undefined && s.init !== null && s.init !== '' ? s.init : st.init);
  out.hd = str(s.hd !== undefined && s.hd !== null && s.hd !== '' ? s.hd : st.hd);
  out.notes = str(s.notes !== undefined && s.notes !== null && s.notes !== '' ? s.notes : tx.notes);
  out.tx.equip = str(tx.equip);
  out.tx.feats = str(tx.feats);
  out.tx.spells = str(tx.spells);

  if (s.prof && typeof s.prof === 'object')
    for (k in s.prof) if (Object.prototype.hasOwnProperty.call(s.prof, k) && s.prof[k]) out.prof[k] = +s.prof[k] === 2 ? 2 : 1;
  if (s.saveProf && typeof s.saveProf === 'object')
    for (k in s.saveProf) if (Object.prototype.hasOwnProperty.call(s.saveProf, k) && s.saveProf[k]) out.saveProf[k] = true;

  if (Array.isArray(s.props)) for (i = 0; i < s.props.length; i++)
    out.props.push({ k: str(s.props[i] && s.props[i].k), v: str(s.props[i] && s.props[i].v) });
  if (Array.isArray(s.abil)) for (i = 0; i < s.abil.length; i++)
    out.abil.push({ t: str(s.abil[i] && s.abil[i].t), d: str(s.abil[i] && s.abil[i].d) });
  if (Array.isArray(s.items)) for (i = 0; i < s.items.length; i++)
    out.items.push({ t: str(s.items[i] && s.items[i].t), q: str(s.items[i] && s.items[i].q) });

  var at = Array.isArray(s.attacks) ? s.attacks : [];
  for (i = 0; i < 3; i++) {
    var row = at[i] || {};
    out.attacks[i] = { n: str(row.n), m: str(row.m), d: str(row.d) };
  }
  return out;
};

/* старый лист объекта, лежавшего прямо в комнате (до v1.1) */
D.oldSheet = function (s) {
  var out = D.blankSheet(), i;
  if (!s || typeof s !== 'object') return out;
  if (Array.isArray(s.props)) for (i = 0; i < s.props.length; i++) out.props.push({ k: str(s.props[i] && s.props[i].k), v: str(s.props[i] && s.props[i].v) });
  if (Array.isArray(s.abil)) for (i = 0; i < s.abil.length; i++) out.abil.push({ t: str(s.abil[i] && s.abil[i].t), d: str(s.abil[i] && s.abil[i].d) });
  if (Array.isArray(s.items)) for (i = 0; i < s.items.length; i++) out.items.push({ t: str(s.items[i] && s.items[i].t), q: str(s.items[i] && s.items[i].q) });
  return out;
};

/* ---------- комнаты и список существ ---------- */

D.rooms = function () {
  var m = D.state.map;
  if (!Array.isArray(m.rooms)) m.rooms = [];
  return m.rooms;
};

D.roster = function () {
  var m = D.state.map;
  if (!Array.isArray(m.roster)) m.roster = [];
  return m.roster;
};

D.newRoom = function (name, type) {
  return {
    id: D.uid('r'), name: name || D.t('dn.map.newroom', 'New room'), type: type || 'cave',
    cols: 20, rows: 14, cells: {}, edges: [], objs: [], sel: -1
  };
};

D.curRoom = function () {
  var list = D.rooms(), i = D.state.map.sel;
  if (!(i >= 0 && i < list.length)) i = 0;
  return list[i] || null;
};

D.creById = function (id) {
  if (!id) return null;
  var list = D.roster();
  for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
  return null;
};

/* мой персонаж: тот, кем играет человек (значок в шапке и лист на первой вкладке) */
D.me = function () { return D.creById(D.state.me); };

D.setMe = function (id) {
  D.state.me = D.creById(id) ? id : '';
  D.save();
  D.head();
  return D.me();
};

/* ---------- имена из базы рас (data/names.js) ---------- */

D.raceItem = function (race) {
  var list = CAT().races || [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].t === race || list[i].tEn === race || list[i].id === race) return list[i];
  }
  return null;
};

/* имя из базы: раса — по-английски, пол — m или f (пусто — любой) */
D.pickName = function (raceEn, sex) {
  var base = (window.NAMES || {})[raceEn];
  if (!base) return '';
  var sx = sex === 'f' ? 'f' : (sex === 'm' ? 'm' : (Math.random() < 0.5 ? 'm' : 'f'));
  var list = base[sx] || base.m || [], i;
  if (!list.length) return '';
  i = Math.floor(Math.random() * list.length);
  var pair = String(list[i]).split('|');
  return D.ru() ? (pair[0] || pair[1] || '') : (pair[1] || pair[0] || '');
};

D.nameFor = function (it, sex) {
  var en = (it && it.tEn) || '';
  var nm = D.pickName(en, sex);
  if (nm) return nm;
  nm = D.pickName('Human', sex);
  return nm || D.tx(it) || (it && it.t) || '';
};

/* новое имя по расе и полу существа (кнопка ↻ рядом с именем) */
D.newName = function (c) {
  if (!c) return '';
  var it = D.raceItem(c.sheet.race);
  var en = c.sheet.raceEn || (it && it.tEn) || '';
  var sex = c.sheet.sex === 'm' || c.sheet.sex === 'f' ? c.sheet.sex : (Math.random() < 0.5 ? 'm' : 'f');
  c.sheet.sex = sex;
  var nm = D.pickName(en, sex) || D.pickName('Human', sex);
  if (nm) c.name = nm;
  return c.name;
};

/* ---------- создание существ ---------- */

D.creatureFrom = function (kind, it, blank) {
  it = it || {};
  if (D.KINDS.indexOf(kind) < 0) kind = 'pc';
  var sheet = D.blankSheet();
  var c = {
    id: D.uid('c'), v: MAPV, kind: kind, cat: it.id || '',
    name: '', mark: it.mark || '?', icon: null,
    loc: '', ref: it.ref || '', w: 1, h: 1, rot: 0,
    sheet: sheet
  };
  if (it.w) { c.w = D.sizeCell(it.w); c.h = D.sizeCell(it.h || it.w); }
  else if (it.size) { c.w = c.h = D.sizeCell(it.size); }

  var i;

  if (kind === 'und') {
    /* нежить: раса из базы плюс вид мертвеца — «Эльф зомби», «Дварф скелет» */
    var list = CAT().races || [];
    var base = list.length ? list[Math.floor(Math.random() * list.length)] : null;
    var spot = D.tx(it) || it.t || '';
    if (base) {
      sheet.race = D.tx(base) + (spot ? ' ' + String(spot).toLowerCase() : '');
      sheet.raceEn = base.tEn || '';
    } else {
      sheet.race = spot;
    }
    sheet.und = it.tEn || '';
    sheet.props.push({ k: D.t('dn.prop.type', 'Type'), v: D.t('dn.undead', 'Undead') });
  } else if (kind === 'furn') {
    /* у мебели нет листа: только место, размер и поворот */
  } else if (it.race) {
    sheet.race = D.tx(it) || it.t || '';
    sheet.raceEn = it.tEn || '';
  } else if (kind === 'mon' || kind === 'npc') {
    /* чудовище носит имя своего народа: гоблин — гоблинское, волк — звериное */
    sheet.race = D.tx(it) || it.t || '';
    sheet.raceEn = it.raceKey || it.tEn || '';
  }

  if (kind === 'furn') {
    c.name = D.tx(it) || it.t || '';
  } else {
    var sx = Math.random() < 0.5 ? 'm' : 'f';
    sheet.sex = sx;
    c.mark = '?';        /* знак — первая буква имени */
    c.name = D.nameFor({ tEn: sheet.raceEn, t: sheet.race }, sx);
  }

  if (it.speed) sheet.speed = String(it.speed);
  if (it.ac !== undefined && it.ac !== null) sheet.ac = String(it.ac);
  if (it.hp !== undefined && it.hp !== null) { sheet.hp = String(it.hp); sheet.hpmax = String(it.hp); }

  var pr = it.props || [];
  for (i = 0; i < pr.length; i++) sheet.props.push({ k: str(pr[i].k), v: str(pr[i].v) });
  var ab = it.abil || [];
  for (i = 0; i < ab.length; i++) sheet.abil.push({ t: ab[i].t, d: ab[i].d });

  if (blank && !c.name && kind !== 'furn') {
    c.name = D.t('dn.map.hero', 'Player') + ' ' + (D.roster().length + 1);
  }
  return c;
};

D.cloneCreature = function (c) {
  var copy = JSON.parse(JSON.stringify(c));
  copy.id = D.uid('c');
  if (!c.name) copy.name = D.t('dn.map.hero', 'Player');
  /* номер копии: Иван 2, Иван 3 … */
  else {
    var n = 2, base = c.name;
    var m = /^(.*) (\d+)$/.exec(base);
    if (m) { base = m[1]; n = +m[2] + 1; }
    var used = {};
    for (var i = 0; i < D.roster().length; i++) used[D.roster()[i].name] = 1;
    while (used[base + ' ' + n]) n++;
    copy.name = base + ' ' + n;
  }
  return copy;
};

D.delCreature = function (c) {
  if (!c) return;
  var list = D.roster(), i;
  for (i = 0; i < list.length; i++) {
    if (list[i].id !== c.id) continue;
    list.splice(i, 1);
    break;
  }
  var rooms = D.rooms();
  for (var r = 0; r < rooms.length; r++) {
    var objs = rooms[r].objs || [], j = 0;
    while (j < objs.length) {
      if (objs[j].c === c.id) objs.splice(j, 1); else j++;
    }
  }
  if (D.state.me === c.id) D.state.me = '';
  D.state.map.csel = D.clamp(D.state.map.csel, -1, list.length - 1);
  if (!list.length) D.state.map.csel = -1;
};

D.addCreature = function (c) {
  D.roster().push(c);
  D.state.map.csel = D.roster().length - 1;
  D.save();
  return c;
};

D.catItem = function (kind, id) {
  var gs = D.groups();
  for (var g = 0; g < gs.length; g++) {
    if (gs[g].k !== kind) continue;
    var list = gs[g].list || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  }
  return null;
};

/* присесты по родам: расы, чудовища, нежить, NPC, мебель */
D.groups = function () {
  var C = CAT();
  return [
    { k: 'pc', t: 'dn.map.races', list: C.races || [] },
    { k: 'mon', t: 'dn.map.monsters', list: C.monsters || [] },
    { k: 'und', t: 'dn.map.undead', list: C.undead || [] },
    { k: 'npc', t: 'dn.map.npcs', list: C.npcs || [] },
    { k: 'furn', t: 'dn.map.furn', list: C.furniture || [] }
  ];
};

D.createFrom = function (kind, id) {
  var it = D.catItem(kind, id) || {};
  var c = D.creatureFrom(kind, it, false);
  if (!c.name && kind !== 'furn') c.name = D.tx(it) || it.t || '';
  return D.addCreature(c);
};

D.createBlank = function () { return D.addCreature(D.creatureFrom('pc', {}, true)); };

/* ---------- как существо выглядит в списках ---------- */

D.markOf = function (c) {
  if (!c) return '?';
  if (c.mark && c.mark !== '?') return c.mark;
  var n = String(c.name || '').replace(/^\s+/, '');
  return n ? n.charAt(0).toUpperCase() : '?';
};

/* имя: у мебели — название вещи, у прочих — своё имя */
D.creName = function (c) {
  if (!c) return '';
  if (c.kind === 'furn') {
    var it = D.catItem('furn', c.cat);
    return (it && D.tx(it)) || c.name || D.t('dn.kind.furn', 'Furniture');
  }
  return c.name || D.t(D.KIND_T[c.kind] || 'dn.map.hero', 'Creature');
};

/* подпись под именем: раса (у нежити — с видом: «Эльф зомби») */
D.creSub = function (c) {
  if (!c || c.kind === 'furn') return '';
  var s = c.sheet || {};
  if (s.race) return s.race;
  if (s.und) return D.t('dn.undead', 'Undead');
  return '';
};

/* размер по повороту: повёрнутая на 90° мебель занимает другие клетки */
D.effDims = function (c) {
  var w = c && c.w ? c.w : 1, h = c && c.h ? c.h : 1;
  var r = (((+c.rot || 0) % 360) + 360) % 360;
  return (r === 90 || r === 270) ? { w: h, h: w } : { w: w, h: h };
};

/* пределы содержимого комнаты в клетках (по ним задаётся размер поля) */
D.bounds = function (rm) {
  if (!rm) return null;
  var found = false, i0 = 1e9, j0 = 1e9, i1 = -1e9, j1 = -1e9;
  function add(i, j) {
    found = true;
    if (i < i0) i0 = i; if (j < j0) j0 = j;
    if (i > i1) i1 = i; if (j > j1) j1 = j;
  }
  var key, i;
  var cells = rm.cells || {};
  for (key in cells) {
    if (!Object.prototype.hasOwnProperty.call(cells, key)) continue;
    var p = key.split(',');
    add(+p[0] || 0, +p[1] || 0);
  }
  var edges = rm.edges || [];
  for (i = 0; i < edges.length; i++) {
    var e = edges[i];
    if (!e) continue;
    add(+e.i || 0, +e.j || 0);
    add((+e.i || 0) + (e.s === 'n' ? 1 : 0), (+e.j || 0) + (e.s === 'e' ? 1 : 0));
  }
  var objs = rm.objs || [];
  for (i = 0; i < objs.length; i++) {
    var o = objs[i], c = D.creById(o.c);
    var d = D.effDims(c);
    add(+o.x || 0, +o.y || 0);
    add((+o.x || 0) + Math.ceil(d.w) - 1, (+o.y || 0) + Math.ceil(d.h) - 1);
  }
  return found ? { i0: i0, j0: j0, i1: i1, j1: j1 } : null;
};

/* размер поля определяется сам: по крайним клеткам, стенам и существам */
D.fitRoom = function (rm) {
  var b = D.bounds(rm);
  if (!b) return;
  rm.cols = D.clamp(b.i1 + 2, MIN, MAX);
  rm.rows = D.clamp(b.j1 + 2, MIN, MAX);
};

/* ======================================================================
 *  ПЕРЕНЕСЕНИЕ СТАРЫХ ДАННЫХ
 * ==================================================================== */

var BACK = { pl: 'pc', np: 'npc', mo: 'mon', ob: 'furn', pc: 'pc', npc: 'npc', mon: 'mon', und: 'und', furn: 'furn' };
D.BACK = BACK;

function paintOld(k, id) {
  var g = { pl: 'players', np: 'npcs', mo: 'monsters', ob: 'objects', pc: 'players', npc: 'npcs', mon: 'monsters', furn: 'objects', und: 'monsters' }[k];
  var T = (SRD().tokens || {})[g] || [];
  for (var i = 0; i < T.length; i++) if (T[i].id === id) return T[i];
  return null;
}

function needsMigrate() {
  var m = D.state.map;
  if (Array.isArray(m.tokens) && m.tokens.length) return true;
  var rooms = D.rooms();
  for (var r = 0; r < rooms.length; r++) {
    var list = rooms[r].objs || [];
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (!o) continue;
      if (!o.c || o.sheet) return true;
    }
  }
  return false;
}

function migrate() {
  var m = D.state.map, i, j;
  if (!m.rooms.length) { m.rooms.push(D.newRoom()); m.sel = 0; }
  var rm = m.rooms[m.sel];

  /* совсем старые фишки простой карты */
  var old = m.tokens;
  if (Array.isArray(old) && old.length) {
    for (i = 0; i < old.length; i++) {
      var tk = old[i], kind = BACK[tk.k] || 'pc';
      var it = paintOld(tk.k, tk.p) || {};
      var c = D.creatureFrom(kind, it, true);
      if (!c.name) c.name = D.tx(it) || it.t || '';
      D.roster().push(c);
      rm.objs.push({ id: D.uid('o'), c: c.id, x: D.clamp(Math.round(+tk.x || 0), 0, rm.cols - 1), y: D.clamp(Math.round(+tk.y || 0), 0, rm.rows - 1) });
    }
    m.tokens = [];
  }

  /* v1.1: объекты с листами лежали прямо в комнате */
  var rooms = m.rooms;
  for (var r = 0; r < rooms.length; r++) {
    var room = rooms[r], list = room.objs || [];
    for (i = 0; i < list.length; i++) {
      var o = list[i];
      if (!o || o.c) continue;
      var kd = BACK[o.k] || 'pc';
      var cr = {
        id: D.uid('c'), v: MAPV, kind: kd, cat: str(o.cat),
        name: str(o.name), mark: str(o.mark || '?'),
        icon: typeof o.icon === 'string' && /^data:image\//.test(o.icon) ? o.icon : null,
        loc: str(o.loc), ref: str(o.ref),
        w: D.sizeCell(o.w), h: D.sizeCell(o.h), rot: 0,
        sheet: D.oldSheet(o.sheet)
      };
      D.roster().push(cr);
      var sx = Math.round((+o.x || 0) - cr.w / 2), sy = Math.round((+o.y || 0) - cr.h / 2);
      room.objs[i] = {
        id: D.uid('o'), c: cr.id,
        x: D.clamp(sx, 0, Math.max(0, room.cols - 1)),
        y: D.clamp(sy, 0, Math.max(0, room.rows - 1))
      };
    }
  }
  m.sel = D.clamp(m.sel, 0, m.rooms.length - 1);
}

/* у существ появились новые поля (поворот, пол, навыки) — дополняем на лету */
D.normRoster = function () {
  var list = D.roster();
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || typeof c !== 'object') { list.splice(i--, 1); continue; }
    if (c.v === MAPV) continue;
    c.v = MAPV;
    if (D.KINDS.indexOf(c.kind) < 0) c.kind = 'pc';
    c.cat = str(c.cat);
    c.name = str(c.name);
    c.mark = str(c.mark || '?');
    c.loc = str(c.loc);
    c.ref = str(c.ref);
    c.w = D.sizeCell(c.w);
    c.h = D.sizeCell(c.h);
    c.rot = (((Math.round(+c.rot || 0) % 360) + 360) % 360);
    c.sheet = D.normSheet(c.sheet);
    if (!c.sheet.raceEn) {
      var it = D.raceItem(c.sheet.race);
      if (it) c.sheet.raceEn = it.tEn || '';
    }
  }
};

/* старый одиночный лист (вкладка была без выбора персонажа) — в существо */
D.migrateSheet = function () {
  if (D.state.sheetImported) return;
  D.state.sheetImported = true;
  var s = D.state.sheet;
  if (!s || typeof s !== 'object') return;
  var tx = s.tx || {};
  var has = s.name || s.race || s.cls || s.bg || tx.notes || tx.equip || tx.spells || tx.feats;
  if (!has) return;
  var c = D.creatureFrom('pc', {}, true);
  c.sheet = D.normSheet(s);
  if (s.name) c.name = String(s.name);
  D.roster().push(c);
  if (!D.state.me) D.state.me = c.id;
};

/* состояние карты и существ всегда полное: комнаты, списки, поля */
D.ensure = function () {
  var m = D.state.map;
  if (!Array.isArray(m.rooms)) m.rooms = [];
  if (!m.rooms.length) { m.rooms.push(D.newRoom()); m.sel = 0; }
  if (!(m.sel >= 0 && m.sel < m.rooms.length)) m.sel = 0;
  var rm = m.rooms[m.sel];
  if (!rm.cells || typeof rm.cells !== 'object') rm.cells = {};
  if (!Array.isArray(rm.edges)) rm.edges = [];
  if (!Array.isArray(rm.objs)) rm.objs = [];
  if (typeof rm.cols !== 'number') rm.cols = 20;
  if (typeof rm.rows !== 'number') rm.rows = 14;
  if (typeof rm.sel !== 'number') rm.sel = -1;
  if (!Array.isArray(m.roster)) m.roster = [];
  if (typeof m.csel !== 'number') m.csel = -1;
  if (typeof m.edit !== 'boolean') m.edit = false;
  if (!m.tool) m.tool = 'select';
  if (needsMigrate()) migrate();
  m.v = MAPV;
  D.normRoster();
  D.migrateSheet();
  if (!D.creById(D.state.me)) D.state.me = '';
  return rm;
};

/* ======================================================================
 *  НАКЛАДКА: присесты и значок существа
 * ==================================================================== */

D.catalogHtml = function (noFurn) {
  var out = '<div class="ovlhead"><b>' + D.esc(D.t('dn.map.create', 'Create')) + '</b><span class="grow"></span>' +
    '<button class="mini" type="button" data-close="1">\u2715</button></div>';
  out += '<button class="catbtn" type="button" data-newblank="1">' +
    '<b>' + D.esc(D.t('dn.map.blank', 'A sheet of one\u2019s own')) + '</b>' +
    '<span class="hint mini2">' + D.esc(D.t('dn.map.blankhint', 'An empty sheet: fill it in yourself.')) + '</span></button>';

  var gs = D.groups();
  for (var g = 0; g < gs.length; g++) {
    var gr = gs[g], list = gr.list || [];
    if (noFurn && gr.k === 'furn') continue;
    if (!list.length) continue;
    out += '<p class="cap">' + D.esc(D.t(gr.t, gr.k)) + '</p><div class="catgrid">';
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var nm = D.tx(it) || it.t || '';
      var mk = it.mark || '?';
      /* знак из русского названия в английском виде выглядит чужим */
      if (/[\u0400-\u04ff]/.test(String(mk)) && /[A-Za-z]/.test(nm)) mk = nm.charAt(0).toUpperCase();
      out += '<button class="catbtn sm" type="button" data-new="' + gr.k + '|' + D.esc(it.id) + '">' +
        '<span class="creic" style="background:var(' + (D.KIND_VAR[gr.k] || '--tok-o') + ')">' + D.esc(mk) + '</span>' +
        '<span>' + D.esc(nm || it.id) + '</span></button>';
    }
    out += '</div>';
  }
  return out;
};

/* значок: картинка, знак из набора или буква имени */
D.iconBox = function (c) {
  var out = '<div class="icprev">' + (c.icon ? '<img src="' + c.icon + '" alt="">' : D.esc(D.markOf(c))) + '</div>';
  out += '<div class="icopts"><div class="syms">';
  for (var i = 0; i < D.SYMBOLS.length; i++)
    out += '<button class="mini sym' + (c.mark === D.SYMBOLS[i] ? ' on' : '') + '" type="button" data-sym="' + D.esc(D.SYMBOLS[i]) + '">' + D.SYMBOLS[i] + '</button>';
  out += '</div><div class="icrow">';
  out += '<label class="btn filebtn">' + D.esc(D.t('dn.map.icon', 'Sprite')) +
    '<input type="file" accept="image/*" data-icon="1" hidden></label>';
  if (c.icon) out += '<button class="btn" type="button" data-iconclear="1">' + D.esc(D.t('dn.map.iconclear', 'Remove sprite')) + '</button>';
  out += '<span class="hint mini2">' + D.esc(D.t('dn.map.iconhint', 'Your own picture: shrunk to 128 px and kept with the creature.')) + '</span>';
  return out + '</div></div>';
};

/* картинка ужимается до 128 px и хранится вместе с существом */
D.setIcon = function (file, cb) {
  var fr = new FileReader();
  fr.onload = function () {
    var im = new Image();
    im.onload = function () {
      var s = 128, cnv = document.createElement('canvas');
      cnv.width = s; cnv.height = s;
      var g = cnv.getContext('2d');
      var k = Math.min(s / im.width, s / im.height);
      var w = im.width * k, h = im.height * k;
      g.drawImage(im, (s - w) / 2, (s - h) / 2, w, h);
      if (cb) cb(cnv.toDataURL('image/png'));
    };
    im.src = String(fr.result);
  };
  fr.readAsDataURL(file);
};

/* ======================================================================
 *  ШАПКА: кнопка комнаты и значок своего персонажа
 * ==================================================================== */

/* меню прижимается к кнопке, но всегда целиком в окне — и на телефоне */
D.menuAt = function (menu, btn) {
  if (!menu || !btn) return;
  var r = btn.getBoundingClientRect();
  var vw = Math.max(240, window.innerWidth || 320), vh = window.innerHeight || 500;
  var w = Math.min(340, vw - 16);
  var left = Math.min(Math.max(8, r.left), Math.max(8, vw - w - 8));
  var top = Math.min(Math.max(8, r.bottom + 6), Math.max(8, vh - 120));
  menu.style.position = 'fixed';
  menu.style.left = left + 'px';
  menu.style.right = 'auto';
  menu.style.top = top + 'px';
  menu.style.width = w + 'px';
  menu.style.maxHeight = Math.max(140, vh - top - 12) + 'px';
  menu.style.overflowY = 'auto';
};

function chipInner(c) {
  if (!c) return '?';
  return c.icon ? '<img src="' + c.icon + '" alt="">' : D.esc(D.markOf(c));
}

function roomsMenuHtml() {
  var out = '<p class="cap">' + D.esc(D.t('dn.map.rooms', 'Rooms')) + '</p><div class="mrooms">';
  var list = D.rooms();
  for (var i = 0; i < list.length; i++) {
    var rm = list[i];
    out += '<button class="rrow' + (i === D.state.map.sel ? ' on' : '') + '" type="button" data-room="' + i + '">' +
      '<span class="rnm">' + D.esc(rm.name || D.t('dn.map.newroom', 'New room')) + '</span>' +
      '<span class="xy">' + (rm.objs || []).length + ' \u00b7 ' + (rm.cols || 0) + '\u00d7' + (rm.rows || 0) + '</span></button>';
  }
  out += '</div><div class="mbtns"><button class="btn" type="button" data-newroom="1">+ ' +
    D.esc(D.t('dn.map.newroombtn', 'Room')) + '</button>' +
    '<a class="btn" href="map.html">' + D.esc(D.t('dn.head.map', 'Open the map')) + '</a></div>';
  return out;
}

function meMenuHtml() {
  var list = D.roster(), out = '', i, any = false;
  out += '<p class="cap">' + D.esc(D.t('dn.sheet.mine', 'My character')) + '</p><div class="mrooms">';
  for (i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c || c.kind === 'furn') continue;
    any = true;
    out += '<button class="rrow' + (c.id === D.state.me ? ' on' : '') + '" type="button" data-me="' + D.esc(c.id) + '">' +
      '<span class="creic sm" style="background:var(' + (D.KIND_VAR[c.kind] || '--tok-p') + ')">' + chipInner(c) + '</span>' +
      '<span class="rnm">' + D.esc(D.creName(c)) + '</span>' +
      '<span class="xy">' + D.esc(D.creSub(c)) + '</span></button>';
  }
  if (!any) out += '<p class="empty">' + D.esc(D.t('dn.sheet.nobody', 'No creatures yet.')) + '</p>';
  out += '</div><div class="mbtns"><a class="btn" href="index.html">' +
    D.esc(D.t('dn.tab.sheet', 'Character sheet')) + '</a>' +
    '<a class="btn" href="map.html">' + D.esc(D.t('dn.tab.map', 'Map')) + '</a></div>';
  return out;
}

function paintHead() {
  var el = document.getElementById('roomName'), rm = D.curRoom();
  if (el) el.textContent = rm ? (rm.name || D.t('dn.map.newroom', 'New room')) : '\u2014';

  var ic = document.getElementById('meIcon'), nm = document.getElementById('meName');
  var c = D.me();
  if (ic) {
    ic.style.background = c ? 'var(' + (D.KIND_VAR[c.kind] || '--tok-p') + ')' : 'var(--panel3)';
    ic.innerHTML = c ? chipInner(c) : '\uFF0B';
  }
  if (nm) nm.textContent = c ? D.creName(c) : D.t('dn.sheet.pick', 'Choose a character');
  var btn = document.getElementById('meBtn');
  if (btn) btn.title = c ? D.creName(c) + (D.creSub(c) ? ' \u00b7 ' + D.creSub(c) : '') : D.t('dn.sheet.pick', 'Choose a character');
}

function headMenuClick(ev) {
  var el = ev.target;
  while (el && el !== document && !el.getAttribute) el = el.parentNode;
  var rid = attrUp(el, 'data-room');
  if (rid !== null) {
    D.state.map.sel = D.clamp(+rid, 0, D.rooms().length - 1);
    D.save();
    closeHeads();
    D.render();
    return;
  }
  if (attrUp(el, 'data-newroom') !== null) {
    D.rooms().push(D.newRoom());
    D.state.map.sel = D.rooms().length - 1;
    D.save();
    closeHeads();
    D.render();
    return;
  }
  var mid = attrUp(el, 'data-me');
  if (mid !== null) {
    D.setMe(mid);
    closeHeads();
    D.render();
  }
}

function attrUp(el, name) {
  while (el && el !== document) {
    if (el.getAttribute) {
      var v = el.getAttribute(name);
      if (v !== null) return v;
    }
    el = el.parentNode;
  }
  return null;
}

function closeHeads() {
  var rm = document.getElementById('roomMenu'), mm = document.getElementById('meMenu');
  if (rm) rm.hidden = true;
  if (mm) mm.hidden = true;
  var b1 = document.getElementById('roomBtn'), b2 = document.getElementById('meBtn');
  if (b1) b1.setAttribute('aria-expanded', 'false');
  if (b2) b2.setAttribute('aria-expanded', 'false');
}

var headBound = false;

function bindHead(box) {
  if (headBound) return;
  headBound = true;
  var roomBtn = document.getElementById('roomBtn');
  var roomMenu = document.getElementById('roomMenu');
  var meBtn = document.getElementById('meBtn');
  var meMenu = document.getElementById('meMenu');

  if (meBtn && meMenu) {
    meBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var show = meMenu.hidden;
      closeHeads();
      if (!show) return;
      meMenu.innerHTML = meMenuHtml();
      meMenu.hidden = false;
      meBtn.setAttribute('aria-expanded', 'true');
      D.menuAt(meMenu, meBtn);
    });
    meMenu.addEventListener('click', headMenuClick);
  }

  /* на карте меню комнаты ведёт map.js — там своё, полное; на прочих страницах — простое */
  if (roomBtn && roomMenu && PAGE !== 'map') {
    roomBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var show = roomMenu.hidden;
      closeHeads();
      if (!show) return;
      roomMenu.innerHTML = roomsMenuHtml();
      roomMenu.hidden = false;
      roomBtn.setAttribute('aria-expanded', 'true');
      D.menuAt(roomMenu, roomBtn);
    });
    roomMenu.addEventListener('click', headMenuClick);
  }

  document.addEventListener('click', function (ev) {
    var mm = document.getElementById('meMenu'), rm = document.getElementById('roomMenu');
    if (mm && !mm.hidden && !mm.contains(ev.target) && ev.target !== meBtn) {
      mm.hidden = true;
      if (meBtn) meBtn.setAttribute('aria-expanded', 'false');
    }
    if (rm && !rm.hidden && !rm.contains(ev.target) && ev.target !== roomBtn) {
      rm.hidden = true;
      if (roomBtn) roomBtn.setAttribute('aria-expanded', 'false');
    }
  });
}

/* шапка строится один раз, дальше только обновляются подписи: карта держит обработчики */
D.head = function () {
  var box = document.getElementById('dndhead');
  if (!box) return;
  if (!document.getElementById('roomBtn')) {
    box.innerHTML =
      '<div class="roombox">' +
        '<button class="roombtn" id="roomBtn" type="button" aria-expanded="false">' +
          '<span id="roomName">\u2014</span><i class="caret"></i></button>' +
        '<div class="roommenu" id="roomMenu" hidden></div>' +
      '</div>' +
      '<div class="mebox">' +
        '<button class="mebtn" id="meBtn" type="button" aria-expanded="false">' +
          '<span class="meic" id="meIcon"></span><span class="menm" id="meName">\u2014</span><i class="caret"></i></button>' +
        '<div class="roommenu memenu" id="meMenu" hidden></div>' +
      '</div>';
  }
  bindHead(box);
  paintHead();
};

/* ---------- запуск ---------- */

D.init = function () {
  PAGE = (document.body && document.body.getAttribute('data-page')) || 'sheet';
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { saved = null; }
  D.state = patch(defaults(), load());
  D.ensure();
  if (!saved) D.save();      /* первый заход: комната и списки ложатся в память сразу */
  D.head();
  D.render();
  if (window.UI) {
    UI.onLang = function () { D.render(); };
    UI.onChange = function () { D.render(); };
  }
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', D.init);
else D.init();

})();
