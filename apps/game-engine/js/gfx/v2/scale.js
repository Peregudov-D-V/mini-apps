/* scale.js — шкала ёмкостей движка v2: тир = «k на k».

   Однородное дерево: k ветвей в узле и k уровней в глубину. Тогда
     листьев в дереве   k^k,
     проверок коробки на луч в худшем случае  k на уровень × k уровней = k².
   Отсюда и «4 на 4»: 256 листьев за 16 шагов.

   У каждого тира свой диапазон числа объектов, и соседние диапазоны
   ПЕРЕКРЫВАЮТСЯ — это гистерезис: поднялись на тир выше при выходе за
   верхнюю границу, а опускаемся только когда упали ниже его нижней границы,
   поэтому на границе тир не дёргается туда-сюда.

     уровень  ветвей  листьев (k^k)   шагов (k²)   диапазон объектов
        2        2            4              4       0 … 4
        3        3           27              9       2 … 20
        4        4          256             16      20 … 256
        5        5        3 125             25     200 … 3 125
        6        6       46 656             36   2 500 … 46 656
        7        7      823 543             49  39 000 … 823 543
        8        8   16 777 216             64 700 000 … 16 777 216

   Часто на сцене меньше 10 объектов (тир 3), но бывают и тысячи (тир 5–6).
   Тиры 7–8 нужны бенчмарку «куб сфер» (262k и 1M).

   Менять число выделяемой памяти в рантайме нельзя, поэтому тир выбирается
   ДО сборки шейдера и входит в ключ варианта: переполнение — повод собрать
   следующий вариант в фоне, продолжая рисовать старым. */
(function (GE) {
  'use strict';

  function ipow(a, b) {
    var r = 1;
    for (var i = 0; i < b; i++) r *= a;
    return r;
  }

  var LIST = [
    { level: 2, low: 0, high: 4 },
    { level: 3, low: 2, high: 20 },
    { level: 4, low: 20, high: 256 },
    { level: 5, low: 200, high: 3125 },
    { level: 6, low: 2500, high: 46656 },
    { level: 7, low: 39000, high: 823543 },
    { level: 8, low: 700000, high: 16777216 }
  ].map(function (t) {
    return {
      level: t.level,
      branch: t.level,
      depth: t.level,
      leaves: ipow(t.level, t.level),
      steps: t.level * t.level,
      low: t.low,
      high: t.high
    };
  });

  var BY_LEVEL = {};
  LIST.forEach(function (t) { BY_LEVEL[t.level] = t; });

  // Какой тир взять для count объектов. cur — текущий тир (для гистерезиса):
  // пока count внутри его диапазона, тир не меняется; иначе берём ближайший
  // подходящий тир (можно перескочить через несколько, если сцена резко выросла
  // или усохла), не выходя из таблицы.
  function choose(count, cur) {
    count = Math.max(0, count | 0);
    var i;
    if (cur && BY_LEVEL[cur]) {
      var c = BY_LEVEL[cur];
      if (count >= c.low && count <= c.high) return cur;
      if (count > c.high) {
        for (i = 0; i < LIST.length; i++) {
          if (LIST[i].level > cur && count <= LIST[i].high) return LIST[i].level;
        }
        return LIST[LIST.length - 1].level;
      }
      for (i = LIST.length - 1; i >= 0; i--) {
        if (LIST[i].level < cur && count >= LIST[i].low && count <= LIST[i].high) return LIST[i].level;
      }
      for (i = 0; i < LIST.length; i++) {
        if (count <= LIST[i].high) return LIST[i].level;
      }
    }
    for (i = 0; i < LIST.length; i++) {
      if (count <= LIST[i].high) return LIST[i].level;
    }
    return LIST[LIST.length - 1].level;
  }

  // шкала строкой для схемы и отладки: «4×4 · 256 листьев · 16 шагов · 20…256»
  function describe(level) {
    var t = BY_LEVEL[level] || BY_LEVEL[4];
    return {
      level: t.level,
      text: t.level + '×' + t.level + ' · ' + t.leaves + ' · ' + t.steps + ' · ' +
        t.low + '…' + t.high
    };
  }

  GE.V2Scale = {
    list: LIST,
    byLevel: BY_LEVEL,
    choose: choose,
    describe: describe,
    max: LIST[LIST.length - 1].level,
    min: LIST[0].level
  };
})(window.GE = window.GE || {});
