/* D&D table — ядро: общее состояние, надписи, ссылки между страницами.
 *
 * Приложение разделено на три страницы, по одной на раздел:
 *     index.html — лист персонажа (sheet.js)
 *     map.html   — карта           (map.js)
 *     rules.html — правила         (rules.js)
 * Каждая страница грузит это ядро, базу data/srd.js и свой модуль; раздел
 * определяется атрибутом data-page на <body>.
 *
 * Всё, что вписал игрок, лежит в браузере под одним ключом miniapps.dnd.state —
 * страницы читают и пишут его сообща, сети нет.
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var KEY = 'miniapps.dnd.state';
var PAGE = 'sheet';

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
    map: {
      theme: 'forest', grid: true, tool: 'select', edit: false,
      v: 2,
      rooms: [],         /* комнаты: поле, клетки, рёбра и расстановка существ (см. map.js) */
      sel: 0,            /* выбранная комната */
      roster: [],        /* созданные существа: листы, размеры, картинки */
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

/* ---------- запуск ---------- */

D.init = function () {
  PAGE = (document.body && document.body.getAttribute('data-page')) || 'sheet';
  D.state = patch(defaults(), load());
  D.render();
  if (window.UI) {
    UI.onLang = function () { D.render(); };
    UI.onChange = function () { D.render(); };
  }
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', D.init);
else D.init();

})();
