/* Правила: вики над базой data/srd.js — отдельная страница rules.html.
 *
 * Статья выбирается адресом: rules.html#checks. Сюда же ведут ссылки с листа
 * персонажа (навыки и характеристики) и с карты (фишки чудовищ) — адрес статьи
 * тот же, что и ключ записи в базе.
 *
 * «Открывается из» считается по данным: лист персонажа ссылается на навыки и
 * характеристики, карта — на статблоки.
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var SRD = window.SRD;

var cur = 'checks', q = '', bound = false;
var USED = null;

function esc(s) { return D.esc(s); }
function t(k, fb) { return D.t(k, fb); }

function byId(id) {
  for (var i = 0; i < SRD.articles.length; i++) if (SRD.articles[i].id === id) return SRD.articles[i];
  return null;
}

/* Тексты правил — по-русски, поэтому и названия статей русские при любом языке
   интерфейса: английская шапка над русским абзацем читалась бы странно. */
function title(a) { return a.t || a.tEn || ''; }

function catName(id) {
  for (var i = 0; i < SRD.categories.length; i++) if (SRD.categories[i].id === id) return D.tx(SRD.categories[i]);
  return id;
}

/* кто ссылается на статью: лист персонажа или карта */
function usedMap() {
  if (USED) return USED;
  USED = {};
  function add(id, tag) {
    if (!id) return;
    var list = USED[id] = USED[id] || [];
    if (list.indexOf(tag) < 0) list.push(tag);
  }
  var i;
  for (i = 0; i < SRD.abilities.length; i++) add(SRD.abilities[i].rules, 'sheet');
  for (i = 0; i < SRD.skills.length; i++) add(SRD.skills[i].rules, 'sheet');
  for (var g in SRD.tokens) {
    if (!Object.prototype.hasOwnProperty.call(SRD.tokens, g)) continue;
    var list = SRD.tokens[g];
    for (i = 0; i < list.length; i++) if (list[i].ref) add(list[i].ref, 'map');
  }
  return USED;
}

/* ---------- поиск и навигация ---------- */

function match(a) {
  if (!q) return true;
  var s = (a.t + ' ' + (a.tEn || '') + ' ' + (a.lead || '') + ' ' + (a.body || []).join(' ') + ' ' + a.cat).toLowerCase();
  var parts = q.toLowerCase().split(/\s+/);
  for (var i = 0; i < parts.length; i++) if (parts[i] && s.indexOf(parts[i]) < 0) return false;
  return true;
}

function link(id, label, cls) {
  return '<a href="#' + encodeURIComponent(id) + '" data-art="' + id + '"' +
    (cls ? ' class="' + cls + '"' : '') + '>' + esc(label) + '</a>';
}

function navHtml() {
  var out = '', found = 0;
  for (var c = 0; c < SRD.categories.length; c++) {
    var cat = SRD.categories[c], inner = '';
    for (var i = 0; i < SRD.articles.length; i++) {
      var a = SRD.articles[i];
      if (a.cat !== cat.id || !match(a)) continue;
      inner += link(a.id, title(a), a.id === cur ? 'on' : '');
      found++;
    }
    if (inner) out += '<h3>' + esc(D.tx(cat)) + '</h3>' + inner;
  }
  if (!found) return '<p class="empty">' + esc(t('dn.rules.none', 'Nothing found.')) + '</p>';
  return out;
}

function tableHtml(tb) {
  if (!tb) return '';
  var out = '<table><thead><tr>';
  for (var h = 0; h < tb.head.length; h++) out += '<th>' + esc(tb.head[h]) + '</th>';
  out += '</tr></thead><tbody>';
  for (var r = 0; r < tb.rows.length; r++) {
    out += '<tr>';
    for (var c = 0; c < tb.rows[r].length; c++) out += '<td>' + esc(tb.rows[r][c]) + '</td>';
    out += '</tr>';
  }
  return out + '</tbody></table>';
}

function statHtml(a) {
  var s = a.stat;
  if (!s) return '';
  var out = '<div class="statblk">' +
    '<div class="nm3">' + esc(title(a)) + '</div>' +
    '<div class="ty">' + esc([s.size, s.type, s.align].filter(Boolean).join(', ')) + '</div>' +
    '<div class="kv">' +
      '<b>' + esc(t('dn.stat.ac', 'Armor class')) + '</b><span>' + esc(s.ac) + '</span>' +
      '<b>' + esc(t('dn.stat.hp', 'Hit points')) + '</b><span>' + esc(s.hp) + '</span>' +
      '<b>' + esc(t('dn.stat.speed', 'Speed')) + '</b><span>' + esc(s.speed) + '</span>' +
      (s.skills ? '<b>' + esc(t('dn.stat.skills', 'Skills')) + '</b><span>' + esc(s.skills) + '</span>' : '') +
      (s.senses ? '<b>' + esc(t('dn.stat.senses', 'Senses')) + '</b><span>' + esc(s.senses) + '</span>' : '') +
      (s.lang ? '<b>' + esc(t('dn.stat.lang', 'Languages')) + '</b><span>' + esc(s.lang) + '</span>' : '') +
      (s.cr ? '<b>' + esc(t('dn.stat.cr', 'Challenge')) + '</b><span>' + esc(s.cr) + '</span>' : '') +
    '</div>';

  if (s.ab) {
    out += '<div class="abs">';
    for (var i = 0; i < SRD.abilities.length; i++) {
      var ab = SRD.abilities[i];
      out += '<div>' + esc(D.ru() ? ab.short : String(ab.tEn || '').slice(0, 3).toUpperCase()) +
        '<b>' + esc(s.ab[i]) + '</b></div>';
    }
    out += '</div>';
  }

  if (s.traits && s.traits.length) {
    out += '<h4>' + esc(t('dn.stat.traits', 'Traits')) + '</h4>';
    for (var j = 0; j < s.traits.length; j++) out += '<p><b>' + esc(s.traits[j].t) + '.</b> ' + esc(s.traits[j].d) + '</p>';
  }
  if (s.actions && s.actions.length) {
    out += '<h4>' + esc(t('dn.stat.actions', 'Actions')) + '</h4>';
    for (var k = 0; k < s.actions.length; k++) out += '<p><b>' + esc(s.actions[k].t) + '.</b> ' + esc(s.actions[k].d) + '</p>';
  }
  return out + '</div>';
}

function artHtml(id) {
  var a = byId(id);
  if (!a) return '<p class="empty">' + esc(t('dn.rules.none', 'Nothing found.')) + '</p>';

  var out = '<h2>' + esc(title(a)) + '</h2>';
  out += '<p class="used">' + esc(catName(a.cat)) + '</p>';
  if (a.lead) out += '<p class="lead">' + esc(a.lead) + '</p>';
  out += '<div class="orn">\u2766</div>';

  var body = a.body || [];
  for (var i = 0; i < body.length; i++)
    out += '<p' + (i === 0 ? ' class="first"' : '') + '>' + esc(body[i]) + '</p>';

  out += tableHtml(a.table);

  if (a.list && a.list.length) {
    out += '<dl>';
    for (var l = 0; l < a.list.length; l++)
      out += '<dt>' + esc(a.list[l].t) + '</dt><dd>' + esc(a.list[l].d) + '</dd>';
    out += '</dl>';
  }

  out += statHtml(a);

  if (a.see && a.see.length) {
    out += '<p class="used" style="margin-top:12px">' + esc(t('dn.rules.see', 'See also')) + '</p><div class="refs">';
    for (var s = 0; s < a.see.length; s++) {
      var to = byId(a.see[s]);
      if (to) out += link(to.id, title(to));
    }
    out += '</div>';
  }

  var used = usedMap()[a.id];
  if (used && used.length) {
    var names = [];
    for (var u = 0; u < used.length; u++) {
      if (used[u] === 'sheet')
        names.push('<a href="index.html">' + esc(t('dn.rules.sheet', 'character sheet')) + '</a>');
      else
        names.push('<a href="map.html">' + esc(t('dn.rules.map', 'the map')) + '</a>');
    }
    out += '<p class="used" style="margin-top:12px">' + esc(t('dn.rules.used', 'Opened from')) + ': ' + names.join(', ') + '</p>';
  }

  if (a.src) out += '<p class="src">' + esc(t('dn.rules.src', 'Source')) + ': ' + esc(a.src) + '</p>';
  return out;
}

/* ---------- отрисовка и события ---------- */

function renderNav() {
  var nav = document.getElementById('cats');
  if (nav) nav.innerHTML = navHtml();
}

function renderArt() {
  var el = document.getElementById('ruleArt');
  if (el) el.innerHTML = artHtml(cur);
}

function fromHash() {
  var h = (location.hash || '').replace(/^#/, '');
  try { h = decodeURIComponent(h); } catch (e) {}
  return h;
}

D.rules = {
  open: function (id, quiet) {
    if (!byId(id)) return false;
    cur = id;
    if (location.hash !== '#' + encodeURIComponent(id)) history.replaceState(null, '', '#' + encodeURIComponent(id));
    if (!quiet) {
      q = '';
      var find = document.getElementById('find');
      if (find) find.value = '';
      renderNav();
      renderArt();
      var box = document.getElementById('ruleArt');
      if (box && box.scrollIntoView) box.scrollIntoView({ block: 'start' });
    }
    return true;
  },
  current: function () { return cur; }
};

function bind() {
  if (bound) return;
  bound = true;

  var find = document.getElementById('find');
  if (find) find.addEventListener('input', function () {
    q = find.value.trim();
    renderNav();
  });

  /* ссылки на статьи: в разметке они настоящие <a href="#…"> — щелчок
     перехватываем, чтобы страница не прыгала, а статья менялась на месте */
  document.addEventListener('click', function (ev) {
    var el = ev.target;
    while (el && el !== document && el.tagName !== 'A') el = el.parentNode;
    if (!el || el === document) return;
    var id = el.getAttribute('data-art');
    if (!id) return;
    ev.preventDefault();
    D.rules.open(id);
  });

  window.addEventListener('hashchange', function () {
    var h = fromHash();
    if (h && h !== cur && byId(h)) D.rules.open(h);
  });
}

D.pages = D.pages || {};
var firstRun = true;
D.pages.rules = function () {
  var h = fromHash(), deep = !!(h && byId(h));
  if (deep) cur = h;
  renderNav();
  renderArt();
  bind();
  /* пришли по ссылке из листа или с карты — сразу к статье, а не к списку */
  if (deep && firstRun) {
    var box = document.getElementById('ruleArt');
    if (box && box.scrollIntoView) setTimeout(function () { box.scrollIntoView({ block: 'start' }); }, 0);
  }
  firstRun = false;
};

})();
