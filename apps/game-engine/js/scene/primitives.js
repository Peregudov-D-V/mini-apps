/* primitives.js — сцена-витрина примитивов, поверхностей и булевых операций.
   Здесь собраны все виды тел: сфера, повёрнутый куб, конус и цилиндр с наклонными
   срезами, плоскость, прямоугольник — и два примера CSG:
   «сфера минус цилиндр» (сквозное отверстие) и «объединение двух сфер» (гантель).

   Объекты собираются фабриками GE.Prim.* (js/scene/prims.js); зависимости между
   объектами задаются через ops с указанной операцией. */
(function (GE) {
  'use strict';

  var P = GE.Prim;
  var DEG = Math.PI / 180;

  function PrimitivesScene() {
    this.objects = [];
    this.time = 0;
    this.env = { sunHeight: 34, exposure: 1, stars: 0, grid: 1 };
    this.sun = GE.sunFor(34);
    this.reset();
  }

  PrimitivesScene.prototype.reset = function () {
    this.time = 0;
    this.build();
  };

  PrimitivesScene.prototype.build = function () {
    var o = this.objects;
    o.length = 0;

    // ---- твёрдые примитивы (ряд слева направо) ----

    // куб: поворот ползунком + рёбра-каркас (у куба два флага — грани и рёбра)
    this.box = P.box(-6, 1.3, 0, 2.0, 2.0, 2.0, [0, 0, 0], [0.62, 0.55, 0.90],
      { edges: 1, edgeColor: [0.30, 0.95, 1.00], lineWidth: 1.5 });
    o.push(this.box);

    // рядом два маленьких куба для сравнения флагов: только рёбра и только грани
    this.cage = P.box(-6, 4.4, 0, 1.6, 1.6, 1.6, [0, 0, 0], null,
      { faces: false, edges: 1, edgeColor: [1.00, 0.35, 0.85], lineWidth: 1.5 });
    o.push(this.cage);

    this.ball = P.sphere(-2.2, 4.4, 0, 0.9, [0.35, 0.40, 0.48],
      { faces: false, edges: 1, edgeColor: [0.45, 1.00, 0.55], lineWidth: 1.5 });
    o.push(this.ball);

    // сфера — как была: центр и радиус
    o.push(P.sphere(-3, 1.2, 0, 1.15, [0.93, 0.66, 0.32]));

    // конус, усечённый двумя наклонными плоскостями
    o.push(P.cone(
      [0, 0, 0], 1.0, [0, 3.0, 0], 0.35,
      { p: [0, 0.25, 0], n: [0.0, -1.0, 0.45] },     // нижняя плоскость, наклон вперёд
      { p: [0, 2.75, 0], n: [0.0, 1.0, 0.30] },      // верхняя плоскость, наклон назад
      [0.85, 0.45, 0.35]));

    // цилиндр, усечённый двумя наклонными плоскостями
    o.push(P.cylinder(
      [3, 0, 0], 0.85, [3, 3.0, 0],
      { p: [3, 0.25, 0], n: [0.0, -1.0, 0.40] },
      { p: [3, 2.75, 0], n: [0.0, 1.0, 0.35] },
      [0.45, 0.60, 0.90]));

    // ---- каркасы без граней: у тел вращения видно, что обводка — это силуэт ----
    // Неусечённые конус и цилиндр (тел нет, только линии): кольца торцов, четыре
    // образующие по осям X/Y и две силуэтные образующие, которые шейдер считает
    // по положению глаза — именно они и есть видимый край.
    this.wcone = P.cone([0.9, 3.7, 0], 0.60, [0.9, 5.1, 0], 0.0,
      { p: [0.9, 3.7, 0], n: [0, -1, 0] }, { p: [0.9, 5.1, 0], n: [0, 1, 0] }, null,
      { faces: false, edges: 1, edgeColor: [1.00, 0.72, 0.30], lineWidth: 1.5 });
    o.push(this.wcone);

    this.wcyl = P.cylinder([4.0, 3.7, 0], 0.60, [4.0, 5.1, 0],
      { p: [4.0, 3.7, 0], n: [0, -1, 0] }, { p: [4.0, 5.1, 0], n: [0, 1, 0] }, null,
      { faces: false, edges: 1, edgeColor: [0.55, 0.85, 1.00], lineWidth: 1.5 });
    o.push(this.wcyl);

    // ---- CSG: сфера минус цилиндр (сквозное отверстие) ----
    // 'plugHole' — деталь, на которую ссылается 'plug'; сама она не рисуется.
    // У обоих участников булевой операции включены рёбра: видно, чем режут —
    // каркас рисуется независимо от того, корень объект или часть.
    this.plug = P.sphere(6, 1.35, 0, 1.15, [0.90, 0.55, 0.40],
      { id: 'plug', ops: [{ op: 'subtract', ref: 'plugHole' }],
        edges: 1, edgeColor: [1.00, 0.80, 0.55], lineWidth: 1.5 });
    o.push(this.plug);
    this.hole = P.cylinder(
      [6, 1.35, -2], 0.45, [6, 1.35, 2],
      { p: [6, 1.35, -2], n: [0, 0, -1] },
      { p: [6, 1.35, 2], n: [0, 0, 1] },
      [0.30, 0.32, 0.38],
      { id: 'plugHole', edges: 1, edgeColor: [0.85, 0.90, 1.00], lineWidth: 1.5 });
    o.push(this.hole);

    // ---- CSG: объединение двух сфер (гантель) ----
    this.dumbA = P.sphere(9, 1.25, -0.6, 0.75, [0.45, 0.75, 0.45],
      { id: 'dumbA', ops: [{ op: 'union', ref: 'dumbB' }],
        edges: 1, edgeColor: [0.70, 1.00, 0.70], lineWidth: 1.5 });
    o.push(this.dumbA);
    this.dumbB = P.sphere(9, 1.25, 0.6, 0.75, [0.45, 0.75, 0.45],
      { id: 'dumbB', edges: 1, edgeColor: [0.70, 1.00, 0.70], lineWidth: 1.5 });
    o.push(this.dumbB);

    // ---- поверхности ----

    // плоскость с ограничением радиуса: круглая плита-подставка под сферой.
    // Нормаль вверх — плита видна сверху; бесконечную сюда ставить нельзя:
    // она закрывает собой всё небо, как только камера опустится ниже неё.
    o.push(P.plane([-3, 0.02, 0], [0, 1, 0], [0.30, 0.33, 0.40], { radius: 1.8 }));

    // прямоугольник заданного размера — «вывеска» к камере (со своим каркасом)
    this.sign = P.rect([-4.5, 3.4, -3.5], [0, 0.2, 1], [3.2, 1.1], [0.85, 0.80, 0.30],
      { edges: 1, edgeColor: [1.00, 0.95, 0.55], lineWidth: 1.5 });
    o.push(this.sign);

    // всё, чей каркас повторяет ползунок толщины линий
    this.wired = [this.box, this.cage, this.ball, this.wcone, this.wcyl,
      this.plug, this.hole, this.dumbA, this.dumbB, this.sign];
  };

  PrimitivesScene.prototype.update = function (dt, p) {
    this.time += dt * p.speed;

    this.env.sunHeight = p.sunHeight;
    this.env.exposure = p.exposure;
    this.env.stars = p.stars;
    this.env.grid = p.grid;
    this.sun = GE.sunFor(p.sunHeight);

    // поворот куба: ползунок + лёгкое покачивание
    var turn = (p.turn || 0) * DEG + Math.sin(this.time * 0.5) * 0.08;
    var bb = GE.Prim.eulerBasis(0, turn, 0);
    this.box.X = bb.X;
    this.box.Y = bb.Y;

    // каркас вращается сам: рёбра считаются от того же базиса, что и грани куба
    var wb = GE.Prim.eulerBasis(0.35 + Math.sin(this.time * 0.6) * 0.25, this.time * 0.7, 0);
    this.cage.X = wb.X;
    this.cage.Y = wb.Y;

    // и сфера-каркас: у сферы нет угла поворота — кольца стоят в мировых плоскостях,
    // а видимый край (обводку) шейдер считает сам, из положения глаза

    // толщина линий — у всех каркасов сцены (в пикселях экрана)
    var lw = p.lw || 1.5;
    for (var i = 0; i < this.wired.length; i++) this.wired[i].lineWidth = lw;
  };

  PrimitivesScene.prototype.status = function () {
    return GE.t('game-engine.primsStatus',
      '{0} primitives · boolean ops: subtract and union', [String(this.objects.length)]);
  };

  GE.Scenes.define({
    id: 'primitives',
    label: 'game-engine.scenePrims',
    fb: 'primitives & surfaces',
    note: 'game-engine.scenePrimsNote',
    noteFb: 'every primitive and surface, plus boolean ops: a drilled sphere and a dumbbell',
    camera: { target: [1.4, 1.5, 0], yaw: 0.0, pitch: 0.22, distance: 15 },
    params: [
      GE.SceneParts.sun(34),
      GE.SceneParts.speed(1),
      GE.SceneParts.exposure(1),
      { key: 'turn', label: 'game-engine.primsTurn', fb: 'box rotation',
        min: -180, max: 180, step: 1, def: 24, fmt: GE.SceneFmt.deg },
      { key: 'lw', label: 'game-engine.primsLine', fb: 'line width',
        min: 1, max: 3, step: 0.1, def: 1.5,
        fmt: function (v) { return v.toFixed(1) + ' px'; } }
    ],
    toggles: [
      GE.SceneParts.stars(0),
      GE.SceneParts.grid(1)
    ],
    actions: [],
    create: function () { return new PrimitivesScene(); }
  });
})(window.GE = window.GE || {});
