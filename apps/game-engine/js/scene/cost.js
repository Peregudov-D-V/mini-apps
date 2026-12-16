/* cost.js — во сколько кадру обходится одно тело.
   Числа здесь не секунды, а условная цена: сколько работы шейдеру на луч, который
   в это тело упёрся. Они взяты из подсчёта операций в shaders/primitives.wgsl и
   нужны для двух вещей:

     1) укладка в дерево: тело ценой выше HEAVY уносится в свой узел (его коробка
        обтягивает только его, и лучи, проходящие мимо, не платят за его программу),
        а дешёвое поддерево делить дальше незачем — лишний узел это лишний шаг
        обхода для каждого луча;
     2) счёт кадра: «13 тел» — плохая мера, если 12 из них сферы, а одно — сетка
        на 20 тыс. треугольников. Кадр считается суммой цен (см. js/scene/pack.js).

   Порядок важнее точных дробей: сфера — самый дешёвый лист, конус и цилиндр
   дороже куба, сетка дороже всего и растёт с числом треугольников, а булева
   операция сверху платит за интерпретатор интервалов. */
(function (GE) {
  'use strict';

  var KIND = {
    sphere: 1,      // дискриминант, корень, две нормали
    plane: 0.5,     // одно деление и dot: пол проверяется всегда
    rect: 1.5,      // плоскость + две проекции + границы
    box: 2,         // три проекции на базис, деление, выбор двух нормалей по граням
    cone: 3,        // боковая поверхность (два корня) + два среза + нормали
    cylinder: 3,
    model: 3        // куб с моделью: спуск по её BVH + треугольники (см. ниже)
  };

  // Модель: тысяча треугольников — ещё единица. Потолок в 16 — чтобы одна
  // миллионополигональная модель не задавила всё дерево одной цифрой.
  var MESH_PER_TRI = 0.001;
  var MESH_MAX = 16;

  // Инструкция интерпретатора CSG: лист + операция + слияние. Это массивы
  // интервалов с динамической индексацией, то есть локальная память на вызов.
  var CSG_OP = 2;

  // Пороги укладки в дерево (см. js/scene/tree.js). Оба — «на глаз», их место
  // в замерах: HEAVY понижают, если тяжёлое тело хочется изолировать раньше,
  // SPLIT_STOP повышают, если дерево стало слишком глубоким.
  var HEAVY = 6;        // группа дороже этого получает свой узел
  var SPLIT_STOP = 2.5; // поддерево дешевле этого дальше не делим

  function of(obj) {
    // невидимый (тип 1) гранями не рисуется — в цену кадра не входит
    if ((obj.type || 0) === 1) return 0;
    var c = KIND[obj.kind];
    if (c == null) c = 1;                 // незнакомый вид — как сфера
    if (obj.kind === 'model' && obj.model && obj.model.tris > 0) {
      c += Math.min(MESH_MAX, obj.model.tris * MESH_PER_TRI);
    }
    return c;
  }

  // Стоимость набора объектов. Участники булевых операций считаются внутри
  // своего корня: они не рисуются сами и в сумму кадра второй раз не входят.
  // Возвращает { total, per } — per[i] цена программы объекта i (с его ref'ами),
  // total — сумма корней, то есть цена кадра в этих единицах.
  function scene(objects) {
    var n = objects.length;
    var byId = {}, i, j;
    for (i = 0; i < n; i++) byId[objects[i].id != null ? objects[i].id : 'obj' + i] = i;

    // кто на кого ссылается: у таких объектов своей строки в сумме нет
    var refBy = {};
    for (i = 0; i < n; i++) {
      var ops0 = objects[i].ops;
      if (!ops0) continue;
      for (j = 0; j < ops0.length; j++) {
        var rr = byId[ops0[j].ref];
        if (rr != null) refBy[rr] = i;
      }
    }

    var per = new Float64Array(n);
    var memo = new Float64Array(n);
    var busy = new Uint8Array(n);

    function costOf(idx, depth) {
      if (depth > 32) return 0;            // зациклились ссылками — не падаем
      if (memo[idx] > 0) return memo[idx];
      if (busy[idx]) return 0;
      busy[idx] = 1;
      var obj = objects[idx];
      var c = of(obj);
      var ops = obj.ops;
      if (ops) {
        for (var k = 0; k < ops.length; k++) {
          var r = byId[ops[k].ref];
          if (r == null) continue;
          c += costOf(r, depth + 1) + CSG_OP;
        }
      }
      busy[idx] = 0;
      memo[idx] = c;
      return c;
    }

    var total = 0;
    for (i = 0; i < n; i++) {
      per[i] = costOf(i, 0);
      if (refBy[i] == null) total += per[i];
    }
    return { total: total, per: per };
  }

  GE.Cost = {
    KIND: KIND,
    MESH_PER_TRI: MESH_PER_TRI,
    MESH_MAX: MESH_MAX,
    CSG_OP: CSG_OP,
    HEAVY: HEAVY,
    SPLIT_STOP: SPLIT_STOP,
    of: of,
    scene: scene
  };
})(window.GE = window.GE || {});
