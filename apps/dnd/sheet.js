/* Лист персонажа: у каждого существа свой лист.
 *
 * При заходе на вкладку человек сначала выбирает, кем играет: существа этой
 * комнаты, все прочие или новый персонаж из присестов. Выбранный запоминается
 * (state.me) и виден значком в шапке на всех трёх страницах.
 *
 * Числа не хранятся готовыми — они считаются из значения характеристики,
 * уровня и отметок владения. Меняется характеристика или уровень — пересчитываются
 * модификаторы, спасброски, навыки, пассивная Внимательность.
 *
 * Каждое название (характеристика, навык, заклинания) — ссылка в правила (data-art).
 */
(function () {
'use strict';

var D = window.DND = window.DND || {};
var SRD = window.SRD;

var AB = ['str', 'dex', 'con', 'int', 'wis', 'cha'];

var choosing = false;     /* открыт выбор персонажа поверх листа */

function me() { return D.me(); }
function st() { var c = me(); return c ? c.sheet : D.blankSheet(); }
function tb() { return st().tx; }
function pb() { return D.pb(st().level); }
function ab(id) { return D.mod(st().ab[id]); }

function t(k, fb) { return D.t(k, fb); }
function esc(s) { return D.esc(s); }

function skillVal(sk) {
  var p = st().prof[sk.id] || 0;
  return ab(sk.ab) + (p ? pb() * (p === 2 ? 2 : 1) : 0);
}
function saveVal(id) { return ab(id) + (st().saveProf[id] ? pb() : 0); }

function abShort(a) { return D.ru() ? a.short : String(a.tEn || '').slice(0, 3).toUpperCase(); }
function abName(a) { return D.tx(a); }

function ability(id) {
  for (var i = 0; i < SRD.abilities.length; i++) if (SRD.abilities[i].id === id) return SRD.abilities[i];
  return { id: id, t: id, tEn: id, short: id };
}
function skill(id) {
  for (var i = 0; i < SRD.skills.length; i++) if (SRD.skills[i].id === id) return SRD.skills[i];
  return null;
}

function chipInner(c) {
  if (!c) return '?';
  return c.icon ? '<img src="' + c.icon + '" alt="">' : esc(D.markOf(c));
}

/* ---------- выбор персонажа ---------- */

function pickGrid(list) {
  var out = '<div class="pickgrid">';
  for (var i = 0; i < list.length; i++) {
    var c = list[i], sub = D.creSub(c);
    out += '<button class="pick" type="button" data-pickone="' + esc(c.id) + '">' +
      '<span class="creic" style="background:var(' + (D.KIND_VAR[c.kind] || '--tok-p') + ')">' + chipInner(c) + '</span>' +
      '<span class="pnm">' + esc(D.creName(c)) + '</span>' +
      (sub ? '<span class="prc">' + esc(sub) + '</span>' : '') + '</button>';
  }
  return out + '</div>';
}

function pickerHtml() {
  var chars = [], list = D.roster(), i;
  for (i = 0; i < list.length; i++) if (list[i] && list[i].kind !== 'furn') chars.push(list[i]);

  var rm = D.curRoom(), placed = {};
  if (rm) for (i = 0; i < rm.objs.length; i++) placed[rm.objs[i].c] = 1;

  var here = [], other = [];
  for (i = 0; i < chars.length; i++) (placed[chars[i].id] ? here : other).push(chars[i]);

  var out = '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.pick', 'Choose a character')) + '</p>' +
    '<p class="hint">' + esc(t('dn.sheet.pickhint', 'You play one of the creatures: choose it here, or make a new one from the presets.')) + '</p>' +
    '<div class="mbtns pickbtns">' +
      '<button class="btn gold" type="button" data-cnew="1">+ ' + esc(t('dn.sheet.frompresets', 'From presets')) + '</button>' +
      '<button class="btn" type="button" data-newblank="1">+ ' + esc(t('dn.map.blank', 'A sheet of one\u2019s own')) + '</button>' +
    '</div>';
  if (here.length) out += '<p class="cap">' + esc(t('dn.sheet.inroom', 'In this room')) + '</p>' + pickGrid(here);
  if (other.length) out += '<p class="cap">' + esc(t('dn.sheet.all', 'All creatures')) + '</p>' + pickGrid(other);
  if (!chars.length) out += '<p class="empty">' + esc(t('dn.sheet.nobody', 'No creatures yet.')) + '</p>';
  return out + '</div>';
}

/* ---------- кто это ---------- */

function whoHtml(c) {
  var s = c.sheet, out = '';
  out += '<div class="leaf who"><p class="cap">' + esc(t('dn.sheet.who', 'The character')) + '</p>';
  out += '<div class="whorow">' +
    '<div class="meicon" style="background:var(' + (D.KIND_VAR[c.kind] || '--tok-p') + ')">' + chipInner(c) + '</div>' +
    '<div class="whoname"><input class="inp big" data-set="name" value="' + esc(c.name) + '" placeholder="' + esc(t('dn.sheet.phname', 'a name worth remembering')) + '">' +
      '<span class="hint">' + esc(D.creSub(c) || t(D.KIND_T[c.kind] || 'dn.map.hero', 'Creature')) + '</span></div>' +
    '<span class="grow"></span>' +
    '<button class="btn" type="button" data-pick="1">' + esc(t('dn.sheet.change', 'Change character')) + '</button>' +
  '</div>';

  out += '<div class="idline">' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.race', 'Race')) +
      ' <button class="mini" type="button" data-rollname="1" title="' + esc(t('dn.map.rollname', 'A name from the race')) + '">\u21bb</button></span>' +
      '<input class="inp" data-set="race" value="' + esc(s.race) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.sex', 'Sex')) + '</span>' +
      '<select class="sel" data-set="sex">' +
        '<option value=""' + (!s.sex ? ' selected' : '') + '>\u2014</option>' +
        '<option value="m"' + (s.sex === 'm' ? ' selected' : '') + '>' + esc(t('dn.sex.m', 'Male')) + '</option>' +
        '<option value="f"' + (s.sex === 'f' ? ' selected' : '') + '>' + esc(t('dn.sex.f', 'Female')) + '</option>' +
      '</select></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.class', 'Class')) + '</span>' +
      '<input class="inp" data-set="cls" value="' + esc(s.cls) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.level', 'Level')) + '</span>' +
      '<input class="inp" type="number" min="1" max="20" data-set="level" value="' + esc(s.level) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.bg', 'Background')) + '</span>' +
      '<input class="inp" data-set="bg" value="' + esc(s.bg) + '"></label>' +
    '<label class="idfield"><span class="lbl">' + esc(t('dn.sheet.align', 'Alignment')) + '</span>' +
      '<input class="inp" data-set="align" value="' + esc(s.align) + '"></label>' +
  '</div>';

  out += '<p class="cap">' + esc(t('dn.sheet.icon', 'The sign')) + '</p><div class="icrow">' + D.iconBox(c) + '</div>';
  return out + '</div>';
}

/* ---------- разметка ---------- */

function abilityBox(a) {
  var v = st().ab[a.id], m = D.mod(v);
  return '<div class="ab">' +
    '<a class="nm" href="' + D.articleUrl(a.rules) + '">' + esc(abShort(a)) + '</a>' +
    '<input class="val" type="number" min="1" max="30" value="' + esc(v) + '" data-abval="' + a.id + '" aria-label="' + esc(abName(a)) + '">' +
    '<button class="mod" type="button" data-roll="' + a.id + '" title="d20">' +
      '<span data-modout="' + a.id + '">' + D.sgn(m) + '</span></button>' +
    '<label class="save"><input class="diam" type="checkbox" data-save="' + a.id + '"' +
      (st().saveProf[a.id] ? ' checked' : '') + '>' +
      '<span data-saveout="' + a.id + '">' + D.sgn(saveVal(a.id)) + '</span></label>' +
  '</div>';
}

function skillRow(sk) {
  var p = st().prof[sk.id] || 0;
  return '<div class="sk">' +
    '<input class="diam' + (p === 2 ? ' ex' : '') + '" type="checkbox"' + (p ? ' checked' : '') +
      ' data-sk="' + sk.id + '" aria-label="' + esc(t('dn.sheet.prof', 'proficient')) + '">' +
    '<a class="nm" href="' + D.articleUrl(sk.rules) + '">' + esc(D.tx(sk)) + '</a>' +
    '<a class="ab" href="' + D.articleUrl('abilities') + '">' + esc(abShort(ability(sk.ab))) + '</a>' +
    '<button class="rollx vv" type="button" data-skl="' + sk.id + '">' + D.sgn(skillVal(sk)) + '</button>' +
  '</div>';
}

function attackRow(i, a) {
  return '<tr>' +
    '<td><input class="inp" data-atk="' + i + '.n" value="' + esc(a.n) + '" placeholder="' + esc(t('dn.sheet.atk', 'Attack')) + '"></td>' +
    '<td><input class="inp" data-atk="' + i + '.m" value="' + esc(a.m) + '" placeholder="+5" inputmode="numeric"></td>' +
    '<td><input class="inp" data-atk="' + i + '.d" value="' + esc(a.d) + '" placeholder="1d8+3"></td>' +
    '<td><button class="rollx" type="button" data-atkr="' + i + '">d20</button></td>' +
  '</tr>';
}

function logHtml() {
  var log = D.state.log;
  if (!log.length) return '<p class="empty">' + esc(t('dn.sheet.norolls', 'No rolls yet.')) + '</p>';
  var out = '<ul class="log">';
  for (var i = 0; i < log.length; i++) {
    var e = log[i];
    out += '<li><span>' + esc(e.n) + '</span><b>' + e.t + '</b>' +
      '<span class="d">d20 ' + e.d + ' ' + D.sgn(e.m) + '</span></li>';
  }
  return out + '</ul>';
}

function html() {
  var c = me();
  if (!c || choosing) return pickerHtml();

  var s = c.sheet, last = D.last();
  var out = whoHtml(c);

  /* две колонки */
  out += '<div class="sheet-grid"><div>';

  /* характеристики */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.abilities', 'Abilities')) +
    ' <a class="lnk" href="' + D.articleUrl('abilities') + '">' + esc(t('dn.sheet.rule', 'rule')) + '</a></p>' +
    '<div class="abgrid">';
  for (var i = 0; i < SRD.abilities.length; i++) out += abilityBox(SRD.abilities[i]);
  out += '</div><p class="hint">' + esc(t('dn.sheet.abclue', 'd20 rolls the check; the diamond marks a saving throw.')) + '</p></div>';

  /* бой */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.combat', 'Combat')) +
    ' <a class="lnk" href="' + D.articleUrl('attack') + '">' + esc(t('dn.sheet.rule', 'rule')) + '</a></p>' +
    '<div class="stats">' +
      statBox('hp', t('dn.sheet.hp', 'Hit points'), 'number') +
      statBox('hpmax', t('dn.sheet.hpmax', 'Maximum'), 'number') +
      statBox('ac', t('dn.sheet.ac', 'Armor class'), 'number') +
      statBox('init', t('dn.sheet.init', 'Initiative'), 'number') +
      statBox('speed', t('dn.sheet.speed', 'Speed'), 'text') +
      statBox('hd', t('dn.sheet.hd', 'Hit dice'), 'text') +
      '<div class="stat2"><span class="lbl">' + esc(t('dn.sheet.pb', 'Proficiency')) + '</span>' +
        '<div id="pbout">' + D.sgn(pb()) + '</div></div>' +
      '<div class="stat2"><span class="lbl">' + esc(t('dn.sheet.pp', 'Passive Perception')) + '</span>' +
        '<div id="ppout">' + (10 + skillVal(skill('percept'))) + '</div></div>' +
    '</div>' +
    '<p class="cap" style="margin-top:14px">' + esc(t('dn.sheet.attacks', 'Attacks')) + '</p>' +
    '<table class="attacks"><thead><tr>' +
      '<th>' + esc(t('dn.sheet.atk', 'Attack')) + '</th>' +
      '<th>' + esc(t('dn.sheet.atkhit', 'To hit')) + '</th>' +
      '<th>' + esc(t('dn.sheet.atkdmg', 'Damage')) + '</th><th></th>' +
    '</tr></thead><tbody>';
  for (var j = 0; j < s.attacks.length; j++) out += attackRow(j, s.attacks[j]);
  out += '</tbody></table></div>';

  out += '</div><div>';

  /* навыки */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.skills', 'Skills')) +
    ' <a class="lnk" href="' + D.articleUrl('skills') + '">' + esc(t('dn.sheet.rule', 'rule')) + '</a></p><div class="skills">';
  for (var k = 0; k < SRD.skills.length; k++) out += skillRow(SRD.skills[k]);
  out += '</div></div>';

  /* броски */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.log', 'Rolls')) +
    '<button class="btn" type="button" data-clearlog="1">' + esc(t('dn.sheet.clear', 'clear')) + '</button></p>' +
    '<div class="rowline" style="margin-bottom:8px">' +
      '<span class="lognum" id="lognum">' + (last ? last.t : '\u2014') + '</span>' +
      '<span class="hint">' + esc(t('dn.sheet.last', 'last total')) + '</span>' +
      '<span class="grow"></span>' +
      '<button class="btn" type="button" data-roll="plain">d20</button>' +
    '</div>' + logHtml() + '</div>';

  out += '</div></div>';

  /* заметки */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.notesblock', 'Records')) + '</p>' +
    '<div class="txgrid">' +
      txBox('equip', t('dn.sheet.equip', 'Equipment')) +
      txBox('feats', t('dn.sheet.feats', 'Features and traits')) +
      txBox('spells', t('dn.sheet.spells', 'Spells')) +
      '<label class="txb"><span class="lbl">' + esc(t('dn.sheet.notes', 'Notes')) + '</span>' +
        '<textarea class="inp" data-notes="1">' + esc(s.notes) + '</textarea></label>' +
    '</div></div>';

  /* очистка листа — в конце, чтобы случайно не нажать */
  out += '<div class="leaf"><p class="cap">' + esc(t('dn.sheet.newchar', 'New character')) + '</p>' +
    '<button class="btn seal" type="button" data-clearsheet="1">' +
      esc(t('dn.sheet.clearsheet', 'Clear the sheet')) + '</button>' +
    '<p class="hint">' + esc(t('dn.sheet.clearhint', 'Erases the name, the scores, the marks and the notes. The roll log stays.')) + '</p></div>';

  return out;
}

function statBox(key, label, type) {
  return '<div class="stat2"><span class="lbl">' + esc(label) + '</span>' +
    '<input class="inp" type="' + type + '" data-st="' + key + '" value="' + esc(st()[key]) + '"></div>';
}

function txBox(key, label) {
  return '<label class="txb"><span class="lbl">' + esc(label) + '</span>' +
    '<textarea class="inp" data-tx="' + key + '">' + esc(tb()[key]) + '</textarea></label>';
}

/* ---------- пересчёт без перерисовки ---------- */

function refresh() {
  var s = st(), p = pb();
  for (var i = 0; i < AB.length; i++) {
    var id = AB[i], m = D.mod(s.ab[id]);
    var mo = document.querySelector('[data-modout="' + id + '"]');
    if (mo) mo.textContent = D.sgn(m);
    var so = document.querySelector('[data-saveout="' + id + '"]');
    if (so) so.textContent = D.sgn(m + (s.saveProf[id] ? p : 0));
  }
  for (var k = 0; k < SRD.skills.length; k++) {
    var sk = SRD.skills[k];
    var el = document.querySelector('[data-skl="' + sk.id + '"]');
    if (el) el.textContent = D.sgn(skillVal(sk));
  }
  var pbe = document.getElementById('pbout');
  if (pbe) pbe.textContent = D.sgn(p);
  var ppe = document.getElementById('ppout');
  if (ppe) ppe.textContent = 10 + skillVal(skill('percept'));
}

/* ---------- накладка с присестами ---------- */

function ovl() { return document.getElementById('ovl'); }
function card() { return document.getElementById('ovlcard'); }

function openCatalog() {
  var o = ovl(), k = card();
  if (!o || !k) return;
  k.innerHTML = D.catalogHtml(true);
  o.hidden = false;
}

function closeOvl() {
  var o = ovl(), k = card();
  if (o) o.hidden = true;
  if (k) k.innerHTML = '';
}

/* ---------- события ---------- */

/* ищет атрибут на элементе и выше (кнопки-значки содержат вложенные span) */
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

var bound = false;

function bind() {
  var el = document.getElementById('sheet');
  if (!el || bound) return;
  bound = true;

  /* ---- накладка: создать персонажа ---- */
  var o = ovl();
  if (o) {
    o.addEventListener('click', function (ev) {
      var target = ev.target;
      if (target === o) { closeOvl(); return; }
      if (attr(target, 'data-close') !== null) { closeOvl(); return; }
      var nw = attr(target, 'data-new');
      if (nw) {
        var cut = nw.indexOf('|');
        var c = D.createFrom(nw.slice(0, cut), nw.slice(cut + 1));
        D.setMe(c.id);
        choosing = false;
        closeOvl();
        D.save();
        render();
        return;
      }
      if (attr(target, 'data-newblank') !== null) {
        var nb = D.createBlank();
        D.setMe(nb.id);
        choosing = false;
        closeOvl();
        D.save();
        render();
      }
    });
  }

  el.addEventListener('click', function (ev) {
    var target = ev.target, c = me();

    /* выбор персонажа */
    var one = attr(target, 'data-pickone');
    if (one !== null) {
      D.setMe(one);
      choosing = false;
      D.save();
      render();
      return;
    }
    if (attr(target, 'data-pick') !== null) { choosing = true; render(); return; }
    if (attr(target, 'data-cnew') !== null) { openCatalog(); return; }
    if (attr(target, 'data-newblank') !== null) {
      var nb = D.createBlank();
      D.setMe(nb.id);
      choosing = false;
      D.save();
      render();
      return;
    }

    if (!c) return;

    /* значок */
    var sym = attr(target, 'data-sym');
    if (sym !== null) { c.mark = sym; c.icon = null; D.save(); D.head(); render(); return; }
    if (attr(target, 'data-iconclear') !== null) { c.icon = null; D.save(); D.head(); render(); return; }
    if (attr(target, 'data-rollname') !== null) {
      D.newName(c);
      D.save(); D.head(); render();
      return;
    }

    var r = attr(target, 'data-roll') || attr(target, 'data-skl');
    var ar = attr(target, 'data-atkr');
    var cl = attr(target, 'data-clearlog');
    var label = '';

    if (r === 'plain') { D.roll('d20', 0); return; }
    if (r) {
      var a = ability(r);
      if (SRD.abilities.some(function (x) { return x.id === r; })) {
        label = abName(a) + ' ' + D.sgn(ab(r));
        D.roll(label, ab(r));
        return;
      }
      var sk2 = skill(r);
      if (sk2) {
        label = D.tx(sk2) + ' ' + D.sgn(skillVal(sk2));
        D.roll(label, skillVal(sk2));
      }
      return;
    }
    if (ar !== null) {
      var row = c.sheet.attacks[+ar] || { n: '', m: '' };
      var m = parseInt(String(row.m).replace(/[^0-9+-]/g, ''), 10);
      if (isNaN(m)) m = 0;
      D.roll(row.n || t('dn.sheet.atk', 'Attack'), m);
      return;
    }
    if (attr(target, 'data-clearsheet') !== null) {
      if (!window.confirm(t('dn.sheet.confirm', 'Erase everything written in the sheet?'))) return;
      c.sheet = D.blankSheet();
      D.save();
      render();
      return;
    }
    if (cl) { D.state.log = []; D.save(); render(); }
  });

  el.addEventListener('input', function (ev) {
    var target = ev.target, s = st(), c = me();
    if (!c) return;
    var key = target.getAttribute && target.getAttribute('data-set');
    if (key) {
      if (key === 'name') {
        c.name = target.value;
        D.save();
        D.head();
        return;
      }
      s[key] = key === 'level' ? (Math.max(1, Math.min(20, +target.value || 1))) : target.value;
      if (key === 'race') {
        var it = D.raceItem(target.value);
        s.raceEn = it ? (it.tEn || '') : '';
      }
      refresh();
      D.save();
      return;
    }
    var a = target.getAttribute && target.getAttribute('data-abval');
    if (a) { s.ab[a] = +target.value || 1; refresh(); D.save(); return; }
    var f = target.getAttribute && target.getAttribute('data-st');
    if (f) { s[f] = target.value; D.save(); return; }
    if (target.getAttribute && target.getAttribute('data-notes') !== null) { s.notes = target.value; D.save(); return; }
    var at = target.getAttribute && target.getAttribute('data-atk');
    if (at) {
      var parts = at.split('.'), row = s.attacks[+parts[0]];
      if (row) row[parts[1]] = target.value;
      D.save();
      return;
    }
    var tx = target.getAttribute && target.getAttribute('data-tx');
    if (tx) { tb()[tx] = target.value; D.save(); }
  });

  el.addEventListener('change', function (ev) {
    var target = ev.target, s = st(), c = me();
    if (target.getAttribute && target.getAttribute('data-icon') !== null) {
      if (c && target.files && target.files[0]) {
        D.setIcon(target.files[0], function (url) {
          c.icon = url;
          D.save(); D.head(); render();
        });
      }
      target.value = '';
      return;
    }
    if (!c) return;
    var sk = target.getAttribute && target.getAttribute('data-sk');
    if (sk) {
      if (!target.checked) delete s.prof[sk];
      else s.prof[sk] = s.prof[sk] === 2 ? 2 : 1;
      D.save(); refresh(); return;
    }
    var sv = target.getAttribute && target.getAttribute('data-save');
    if (sv) { s.saveProf[sv] = !!target.checked; if (!target.checked) delete s.saveProf[sv]; D.save(); refresh(); }
  });

  /* компетентность: второй щелчок по ромбу делает владение двойным */
  el.addEventListener('dblclick', function (ev) {
    var target = ev.target;
    var sk = target.getAttribute && target.getAttribute('data-sk');
    if (!sk) return;
    ev.preventDefault();
    var s = st();
    s.prof[sk] = s.prof[sk] === 2 ? 1 : 2;
    D.save();
    render();
  });
}

/* ---------- отрисовка ---------- */

function render() {
  var el = document.getElementById('sheet');
  if (!el) return;
  el.innerHTML = html();
  bind();
}

D.pages = D.pages || {};
D.pages.sheet = render;

})();
