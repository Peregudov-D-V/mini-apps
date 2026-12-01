/* Лист персонажа: характеристики, спасброски, навыки, бой, заметки и бросок d20.
 *
 * Логика: числа не хранятся готовыми — они считаются из значения характеристики,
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

function st() { return D.state.sheet; }
function tb() { return D.state.sheet.tx; }
function pb() { return D.pb(st().level); }
function ab(id) { return D.mod(st().ab[id]); }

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

/* ---------- разметка ---------- */

function abilityBox(a) {
  var v = st().ab[a.id], m = D.mod(v);
  return '<div class="ab">' +
    '<a class="nm" href="' + D.articleUrl(a.rules) + '">' + D.esc(abShort(a)) + '</a>' +
    '<input class="val" type="number" min="1" max="30" value="' + D.esc(v) + '" data-abval="' + a.id + '" aria-label="' + D.esc(abName(a)) + '">' +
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
      ' data-sk="' + sk.id + '" aria-label="' + D.esc(D.t('dn.sheet.prof', 'proficient')) + '">' +
    '<a class="nm" href="' + D.articleUrl(sk.rules) + '">' + D.esc(D.tx(sk)) + '</a>' +
    '<a class="ab" href="' + D.articleUrl('abilities') + '">' + D.esc(abShort(ability(sk.ab))) + '</a>' +
    '<button class="rollx vv" type="button" data-skl="' + sk.id + '">' + D.sgn(skillVal(sk)) + '</button>' +
  '</div>';
}

function attackRow(i, a) {
  return '<tr>' +
    '<td><input class="inp" data-atk="' + i + '.n" value="' + D.esc(a.n) + '" placeholder="' + D.esc(D.t('dn.sheet.atk', 'Attack')) + '"></td>' +
    '<td><input class="inp" data-atk="' + i + '.m" value="' + D.esc(a.m) + '" placeholder="+5" inputmode="numeric"></td>' +
    '<td><input class="inp" data-atk="' + i + '.d" value="' + D.esc(a.d) + '" placeholder="1d8+3"></td>' +
    '<td><button class="rollx" type="button" data-atkr="' + i + '">d20</button></td>' +
  '</tr>';
}

function logHtml() {
  var log = D.state.log;
  if (!log.length) return '<p class="empty">' + D.esc(D.t('dn.sheet.norolls', 'No rolls yet.')) + '</p>';
  var out = '<ul class="log">';
  for (var i = 0; i < log.length; i++) {
    var e = log[i];
    out += '<li><span>' + D.esc(e.n) + '</span><b>' + e.t + '</b>' +
      '<span class="d">d20 ' + e.d + ' ' + D.sgn(e.m) + '</span></li>';
  }
  return out + '</ul>';
}

function html() {
  var s = st(), last = D.last();
  var out = '';

  /* кто это */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.who', 'The character')) + '</p>' +
    '<div class="idline">' +
      '<label class="idfield idfull"><span class="lbl">' + D.esc(D.t('dn.sheet.name', 'Name')) + '</span>' +
        '<input class="inp" data-set="name" value="' + D.esc(s.name) + '" placeholder="' + D.esc(D.t('dn.sheet.phname', 'a name worth remembering')) + '"></label>' +
      '<label class="idfield"><span class="lbl">' + D.esc(D.t('dn.sheet.race', 'Race')) + '</span>' +
        '<input class="inp" data-set="race" value="' + D.esc(s.race) + '"></label>' +
      '<label class="idfield"><span class="lbl">' + D.esc(D.t('dn.sheet.sex', 'Sex')) + '</span>' +
        '<select class="sel" data-set="sex">' +
          '<option value=""' + (!s.sex ? ' selected' : '') + '>\u2014</option>' +
          '<option value="m"' + (s.sex === 'm' ? ' selected' : '') + '>' + D.esc(D.t('dn.sex.m', 'Male')) + '</option>' +
          '<option value="f"' + (s.sex === 'f' ? ' selected' : '') + '>' + D.esc(D.t('dn.sex.f', 'Female')) + '</option>' +
        '</select></label>' +
      '<label class="idfield"><span class="lbl">' + D.esc(D.t('dn.sheet.class', 'Class')) + '</span>' +
        '<input class="inp" data-set="cls" value="' + D.esc(s.cls) + '"></label>' +
      '<label class="idfield"><span class="lbl">' + D.esc(D.t('dn.sheet.level', 'Level')) + '</span>' +
        '<input class="inp" type="number" min="1" max="20" data-set="level" value="' + D.esc(s.level) + '"></label>' +
      '<label class="idfield idwide"><span class="lbl">' + D.esc(D.t('dn.sheet.bg', 'Background')) + '</span>' +
        '<input class="inp" data-set="bg" value="' + D.esc(s.bg) + '"></label>' +
      '<label class="idfield"><span class="lbl">' + D.esc(D.t('dn.sheet.align', 'Alignment')) + '</span>' +
        '<input class="inp" data-set="align" value="' + D.esc(s.align) + '"></label>' +
    '</div></div>';

  /* две колонки */
  out += '<div class="sheet-grid"><div>';

  /* характеристики */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.abilities', 'Abilities')) +
    ' <a class="lnk" href="' + D.articleUrl('abilities') + '">' + D.esc(D.t('dn.sheet.rule', 'rule')) + '</a></p>' +
    '<div class="abgrid">';
  for (var i = 0; i < SRD.abilities.length; i++) out += abilityBox(SRD.abilities[i]);
  out += '</div><p class="hint">' + D.esc(D.t('dn.sheet.abclue', 'd20 rolls the check; the diamond marks a saving throw.')) + '</p></div>';

  /* бой */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.combat', 'Combat')) +
    ' <a class="lnk" href="' + D.articleUrl('attack') + '">' + D.esc(D.t('dn.sheet.rule', 'rule')) + '</a></p>' +
    '<div class="stats">' +
      statBox('hp', D.t('dn.sheet.hp', 'Hit points'), 'hp', 'number') +
      statBox('hpmax', D.t('dn.sheet.hpmax', 'Maximum'), 'hpmax', 'number') +
      statBox('ac', D.t('dn.sheet.ac', 'Armor class'), 'ac', 'number') +
      statBox('init', D.t('dn.sheet.init', 'Initiative'), 'init', 'number') +
      statBox('speed', D.t('dn.sheet.speed', 'Speed'), 'speed', 'text') +
      statBox('hd', D.t('dn.sheet.hd', 'Hit dice'), 'hd', 'text') +
      '<div class="stat2"><span class="lbl">' + D.esc(D.t('dn.sheet.pb', 'Proficiency')) + '</span>' +
        '<div id="pbout">' + D.sgn(pb()) + '</div></div>' +
      '<div class="stat2"><span class="lbl">' + D.esc(D.t('dn.sheet.pp', 'Passive Perception')) + '</span>' +
        '<div id="ppout">' + (10 + skillVal(skill('percept'))) + '</div></div>' +
    '</div>' +
    '<p class="cap" style="margin-top:14px">' + D.esc(D.t('dn.sheet.attacks', 'Attacks')) + '</p>' +
    '<table class="attacks"><thead><tr>' +
      '<th>' + D.esc(D.t('dn.sheet.atk', 'Attack')) + '</th>' +
      '<th>' + D.esc(D.t('dn.sheet.atkhit', 'To hit')) + '</th>' +
      '<th>' + D.esc(D.t('dn.sheet.atkdmg', 'Damage')) + '</th><th></th>' +
    '</tr></thead><tbody>';
  for (var j = 0; j < s.attacks.length; j++) out += attackRow(j, s.attacks[j]);
  out += '</tbody></table></div>';

  out += '</div><div>';

  /* навыки */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.skills', 'Skills')) +
    ' <a class="lnk" href="' + D.articleUrl('skills') + '">' + D.esc(D.t('dn.sheet.rule', 'rule')) + '</a></p><div class="skills">';
  for (var k = 0; k < SRD.skills.length; k++) out += skillRow(SRD.skills[k]);
  out += '</div></div>';

  /* броски */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.log', 'Rolls')) +
    '<button class="btn" type="button" data-clearlog="1">' + D.esc(D.t('dn.sheet.clear', 'clear')) + '</button></p>' +
    '<div class="rowline" style="margin-bottom:8px">' +
      '<span class="lognum" id="lognum">' + (last ? last.t : '\u2014') + '</span>' +
      '<span class="hint">' + D.esc(D.t('dn.sheet.last', 'last total')) + '</span>' +
      '<span class="grow"></span>' +
      '<button class="btn" type="button" data-roll="plain">d20</button>' +
    '</div>' + logHtml() + '</div>';

  out += '</div></div>';

  /* заметки */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.notesblock', 'Records')) + '</p>' +
    '<div class="txgrid">' +
      txBox('equip', D.t('dn.sheet.equip', 'Equipment')) +
      txBox('feats', D.t('dn.sheet.feats', 'Features and traits')) +
      txBox('spells', D.t('dn.sheet.spells', 'Spells')) +
      txBox('notes', D.t('dn.sheet.notes', 'Notes')) +
    '</div></div>';

  /* очистка листа — в конце, чтобы случайно не нажать */
  out += '<div class="leaf"><p class="cap">' + D.esc(D.t('dn.sheet.newchar', 'New character')) + '</p>' +
    '<button class="btn seal" type="button" data-clearsheet="1">' +
      D.esc(D.t('dn.sheet.clearsheet', 'Clear the sheet')) + '</button>' +
    '<p class="hint">' + D.esc(D.t('dn.sheet.clearhint', 'Erases the name, the scores, the marks and the notes. The roll log stays.')) + '</p></div>';

  return out;
}

function statBox(key, label, field, type) {
  return '<div class="stat2"><span class="lbl">' + D.esc(label) + '</span>' +
    '<input class="inp" type="' + type + '" data-st="' + field + '" value="' + D.esc(st().st[field]) + '"></div>';
}

function txBox(key, label) {
  return '<label class="txb"><span class="lbl">' + D.esc(label) + '</span>' +
    '<textarea class="inp" data-tx="' + key + '">' + D.esc(tb()[key]) + '</textarea></label>';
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

  el.addEventListener('input', function (ev) {
    var t = ev.target, s = st();
    var key = t.getAttribute && t.getAttribute('data-set');
    if (key) {
      s[key] = key === 'level' ? (Math.max(1, Math.min(20, +t.value || 1))) : t.value;
      refresh();
      D.save();
      return;
    }
    var a = t.getAttribute && t.getAttribute('data-abval');
    if (a) { s.ab[a] = +t.value || 1; refresh(); D.save(); return; }
    var f = t.getAttribute && t.getAttribute('data-st');
    if (f) { s.st[f] = t.value; D.save(); return; }
    var at = t.getAttribute && t.getAttribute('data-atk');
    if (at) {
      var parts = at.split('.'), row = s.attacks[+parts[0]];
      if (row) row[parts[1]] = t.value;
      D.save();
      return;
    }
    var tx = t.getAttribute && t.getAttribute('data-tx');
    if (tx) { tb()[tx] = t.value; D.save(); }
  });

  el.addEventListener('change', function (ev) {
    var t = ev.target, s = st();
    var sk = t.getAttribute && t.getAttribute('data-sk');
    if (sk) {
      if (!t.checked) delete s.prof[sk];
      else s.prof[sk] = s.prof[sk] === 2 ? 2 : 1;
      D.save(); refresh(); return;
    }
    var sv = t.getAttribute && t.getAttribute('data-save');
    if (sv) { s.saveProf[sv] = !!t.checked; if (!t.checked) delete s.saveProf[sv]; D.save(); refresh(); }
  });

  /* компетентность: второй щелчок по ромбу делает владение двойным */
  el.addEventListener('dblclick', function (ev) {
    var t = ev.target;
    var sk = t.getAttribute && t.getAttribute('data-sk');
    if (!sk) return;
    ev.preventDefault();
    var s = st();
    s.prof[sk] = s.prof[sk] === 2 ? 1 : 2;
    D.save();
    render();
  });

  el.addEventListener('click', function (ev) {
    var t = ev.target;
    var r = attr(t, 'data-roll') || attr(t, 'data-skl');
    var ar = attr(t, 'data-atkr');
    var cl = attr(t, 'data-clearlog');
    var label = '';

    if (r === 'plain') {
      D.roll('d20', 0);
      return;
    }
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
      var row = st().attacks[+ar] || { n: '', m: '' };
      var m = parseInt(String(row.m).replace(/[^0-9+-]/g, ''), 10);
      if (isNaN(m)) m = 0;
      D.roll(row.n || D.t('dn.sheet.atk', 'Attack'), m);
      return;
    }
    if (attr(t, 'data-clearsheet') !== null) {
      if (!window.confirm(D.t('dn.sheet.confirm', 'Erase everything written in the sheet?'))) return;
      D.state.sheet = D.defaults().sheet;
      D.save();
      render();
      return;
    }
    if (cl) { D.state.log = []; D.save(); render(); }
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
