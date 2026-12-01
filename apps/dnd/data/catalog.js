/* catalog.js — присесты (каталоги) для комнаты: существа, нежить и мебель.
 *
 * Существа не переписываются руками: расы берутся из статьи «Расы», чудовища —
 * из статблоков бестиария той же базы data/srd.js. Поэтому каталог всегда
 * совпадает с правилами, а не расходится с ними.
 *
 * Нежить — отдельный подкласс чудовищ: существо с расой и именем и со свойством
 * «Нежить». Раса такого существа пишется двумя словами: «Эльф зомби», имя —
 * из базы той расы, какой мертвец был при жизни.
 *
 * Мебель — отдельный список: у каждой вещи размер в клетках (w, h). Никаких
 * характеристик у мебели нет: только место, размер и поворот.
 *
 * Запись каталога:
 *   id, t, tEn   — ключ и названия
 *   mark         — знак на фишке, если нет своей картинки
 *   size / w, h  — сторона или стороны в клетках
 *   raceKey      — английское имя расы, по нему берётся имя из data/names.js
 *   ref          — статья правил (статблок)
 *   props        — [{ k: 'ключ', v: 'значение' }] (у чудовищ и мебели-ловушек)
 */
window.CAT = (function () {
'use strict';

var SRD = window.SRD || { articles: [] };

function art(id) {
  for (var i = 0; i < SRD.articles.length; i++) if (SRD.articles[i].id === id) return SRD.articles[i];
  return null;
}

/* размер существа в клетках: крошечное делит клетку, огромное занимает 3×3 */
var SIZES = { 'Крошечный': 0.5, 'Маленький': 1, 'Средний': 1, 'Большой': 2, 'Огромный': 3, 'Громадный': 3 };

function mark(t) {
  var s = String(t || '?').replace(/^\s+/, '');
  return s.charAt(0).toUpperCase() || '?';
}

/* ---------- расы: из таблицы статьи «Расы» ---------- */

var RACE_EN = {
  'Человек': 'Human', 'Эльф': 'Elf', 'Дварф': 'Dwarf', 'Полурослик': 'Halfling',
  'Драконорождённый': 'Dragonborn', 'Гном': 'Gnome', 'Полуэльф': 'Half-elf',
  'Полуорк': 'Half-orc', 'Тифлинг': 'Tiefling',
  'Гоблин': 'Goblin', 'Орк': 'Orc', 'Дроу': 'Drow', 'Аасимар': 'Aasimar',
  'Голиаф': 'Goliath', 'Табакси': 'Tabaxi', 'Кобольд': 'Kobold'
};

var races = [];
(function () {
  var r = art('races');
  var rows = (r && r.table && r.table.rows) || [];
  for (var i = 0; i < rows.length; i++) {
    var name = rows[i][0], bonus = rows[i][1] || '', speed = rows[i][2] || '';
    var small = /Полурослик|Гном/.test(name);
    races.push({
      id: 'race' + i,
      t: name,
      tEn: RACE_EN[name] || name,
      mark: mark(name),
      size: 1,
      race: true,
      ref: 'races',
      speed: speed,
      props: [
        { k: 'Повышение', v: bonus },
        { k: 'Размер', v: small ? 'Маленький' : 'Средний' }
      ]
    });
  }
})();

/* ---------- чудовища: из статблоков бестиария ---------- */

/* чьё имя носит чудовище: гоблин — гоблинское, волк — звериное, бандит — людское */
var MON_RACE = {
  goblin: 'Goblin', orc: 'Orc', drow: 'Drow', bandit: 'Human', ogre: 'Goliath',
  wolf: 'Beast', spider: 'Beast', dragon: 'Dragonborn'
};

/* скелет и зомби ушли в подкласс «Нежить» — здесь их больше нет */
var UNDEAD_IDS = { skeleton: 1, zombie: 1 };

var monsters = [];
(function () {
  var list = (SRD.tokens && SRD.tokens.monsters) || [];
  for (var i = 0; i < list.length; i++) {
    var tok = list[i];
    if (UNDEAD_IDS[tok.id]) continue;
    var a = art(tok.ref), s = (a && a.stat) || {};
    var props = [];
    if (s.cr) props.push({ k: 'Опасность', v: s.cr });
    if (s.senses) props.push({ k: 'Чувства', v: s.senses });
    if (s.lang) props.push({ k: 'Языки', v: s.lang });
    if (s.type) props.push({ k: 'Тип', v: s.type + (s.size ? ', ' + s.size : '') });

    var abil = [];
    var tr = (s.traits || []).concat(s.actions || []);
    for (var j = 0; j < tr.length; j++) abil.push({ t: tr[j].t, d: tr[j].d });

    monsters.push({
      id: tok.id,
      t: tok.t,
      tEn: tok.tEn || tok.t,
      mark: tok.mark || mark(tok.t),
      size: SIZES[s.size] || (tok.big ? 2 : 1),
      monster: true,
      raceKey: MON_RACE[tok.id] || 'Human',
      ref: tok.ref,
      ac: s.ac,
      hp: s.hp,
      speed: s.speed,
      props: props,
      abil: abil
    });
  }
})();

/* ---------- нежить: отдельный подкласс ---------- */
/* Вид нежити — второе слово расы: «Эльф зомби», «Дварф скелет». Первое слово
   выбирается случайно из народов — мертвец помнит, кем был при жизни. */
var undead = [
  { id: 'zombie', t: 'Зомби', tEn: 'Zombie', mark: 'З', size: 1, ref: 'monster-zombie' },
  { id: 'skeleton', t: 'Скелет', tEn: 'Skeleton', mark: 'С', size: 1, ref: 'monster-skeleton' },
  { id: 'ghost', t: 'Призрак', tEn: 'Ghost', mark: 'П', size: 1 },
  { id: 'ghoul', t: 'Упырь', tEn: 'Ghoul', mark: 'У', size: 1 },
  { id: 'wight', t: 'Умертвие', tEn: 'Wight', mark: 'Ум', size: 1 },
  { id: 'mummy', t: 'Мумия', tEn: 'Mummy', mark: 'М', size: 1 },
  { id: 'wraith', t: 'Тень', tEn: 'Wraith', mark: 'Т', size: 1 },
  { id: 'vampire', t: 'Вампир', tEn: 'Vampire', mark: 'В', size: 1 },
  { id: 'lich', t: 'Лич', tEn: 'Lich', mark: 'Л', size: 1 },
  { id: 'revenant', t: 'Ревенант', tEn: 'Revenant', mark: 'Р', size: 1 }
];
(function () {
  for (var i = 0; i < undead.length; i++) undead[i].undead = true;
})();

/* ---------- NPC: люди, у них людские имена ---------- */

var npcs = [];
(function () {
  var list = (SRD.tokens && SRD.tokens.npcs) || [];
  for (var i = 0; i < list.length; i++) {
    var tok = list[i];
    npcs.push({
      id: tok.id,
      t: tok.t,
      tEn: tok.tEn || tok.t,
      mark: tok.mark || mark(tok.t),
      size: 1,
      npc: true,
      raceKey: 'Human'
    });
  }
})();

/* ---------- мебель ---------- */
/* у мебели нет ни листа, ни характеристик: только размер в клетках */

var furniture = [
  { id: 'table', t: 'Стол', tEn: 'Table', mark: '▤', w: 2, h: 1 },
  { id: 'spike-trap', t: 'Ловушка с шипами', tEn: 'Spike trap', mark: '✕', w: 1, h: 1 },
  { id: 'magic-circle', t: 'Магический круг', tEn: 'Magic circle', mark: '◎', w: 2, h: 2 },
  { id: 'chest', t: 'Сундук', tEn: 'Chest', mark: '▭', w: 1, h: 1 },
  { id: 'barrel', t: 'Бочка', tEn: 'Barrel', mark: '◔', w: 1, h: 1 },
  { id: 'crate', t: 'Ящик', tEn: 'Crate', mark: '▢', w: 1, h: 1 },
  { id: 'campfire', t: 'Костёр', tEn: 'Campfire', mark: '✳', w: 1, h: 1 },
  { id: 'altar', t: 'Алтарь', tEn: 'Altar', mark: '⛨', w: 2, h: 1 },
  { id: 'shelf', t: 'Стеллаж', tEn: 'Shelf', mark: '▥', w: 1, h: 2 },
  { id: 'bed', t: 'Кровать', tEn: 'Bed', mark: '▬', w: 1, h: 2 }
];

return {
  races: races,
  monsters: monsters,
  undead: undead,
  npcs: npcs,
  furniture: furniture,
  sizes: SIZES
};

})();
