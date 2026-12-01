/* catalog.js — присесты (каталоги) для комнаты: существа и мебель.
 *
 * Существа не переписываются руками: расы берутся из статьи «Расы», чудовища —
 * из статблоков бестиария той же базы data/srd.js. Поэтому каталог всегда
 * совпадает с правилами, а не расходится с ними.
 *
 * Мебель — отдельный список: у каждой вещи размер в клетках (w, h) и заготовка
 * свойств (props), которую мастер правит уже на поле.
 *
 * Запись каталога:
 *   id, t, tEn   — ключ и названия
 *   mark         — знак на фишке, если нет своей картинки
 *   size         — сторона в клетках (существа), w/h — у мебели
 *   ref          — статья правил (статблок)
 *   props        — [{ k: 'ключ', v: 'значение' }]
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

function num(v) { var n = parseFloat(String(v).replace(',', '.')); return isNaN(n) ? '' : n; }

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

var monsters = [];
(function () {
  var list = (SRD.tokens && SRD.tokens.monsters) || [];
  for (var i = 0; i < list.length; i++) {
    var tok = list[i], a = art(tok.ref), s = (a && a.stat) || {};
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
      ref: tok.ref,
      ac: s.ac,
      hp: s.hp,
      speed: s.speed,
      props: props,
      abil: abil
    });
  }
})();

/* ---------- мебель ---------- */

var furniture = [
  {
    id: 'table', t: 'Стол', tEn: 'Table', mark: '▤', w: 2, h: 1,
    props: [{ k: 'Укрытие', v: 'половина' }, { k: 'Прочность', v: '5' }]
  },
  {
    id: 'spike-trap', t: 'Ловушка с шипами', tEn: 'Spike trap', mark: '✕', w: 1, h: 1,
    props: [
      { k: 'Урон', v: '1d6 колющего' }, { k: 'КС спасброска', v: '13 ЛОВ' },
      { k: 'Обнаружение', v: 'КС 15 МДР' }, { k: 'Состояние', v: 'взведена' }
    ]
  },
  {
    id: 'magic-circle', t: 'Магический круг', tEn: 'Magic circle', mark: '◎', w: 2, h: 2,
    props: [{ k: 'Школа', v: 'огораживание' }, { k: 'Тип', v: 'призыв' }, { k: 'Заряды', v: '1' }]
  },
  {
    id: 'chest', t: 'Сундук', tEn: 'Chest', mark: '▭', w: 1, h: 1,
    props: [{ k: 'Замок', v: 'КС 15' }]
  },
  {
    id: 'barrel', t: 'Бочка', tEn: 'Barrel', mark: '◔', w: 1, h: 1,
    props: [{ k: 'Укрытие', v: 'половина' }]
  },
  {
    id: 'crate', t: 'Ящик', tEn: 'Crate', mark: '▢', w: 1, h: 1, props: []
  },
  {
    id: 'campfire', t: 'Костёр', tEn: 'Campfire', mark: '✳', w: 1, h: 1,
    props: [{ k: 'Урон', v: '1 огнём' }, { k: 'Свет', v: 'яркий 20 фт' }]
  },
  {
    id: 'altar', t: 'Алтарь', tEn: 'Altar', mark: '⛨', w: 2, h: 1,
    props: [{ k: 'Освящение', v: '—' }]
  },
  {
    id: 'shelf', t: 'Стеллаж', tEn: 'Shelf', mark: '▥', w: 1, h: 2,
    props: [{ k: 'Укрытие', v: 'три четверти' }]
  },
  {
    id: 'bed', t: 'Кровать', tEn: 'Bed', mark: '▬', w: 1, h: 2,
    props: [{ k: 'Отдых', v: 'долгий' }]
  }
];

return {
  races: races,
  monsters: monsters,
  furniture: furniture,
  sizes: SIZES
};

})();
