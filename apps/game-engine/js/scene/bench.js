/* bench.js — сцена-бенчмарк для проверки движка и сбора данных о стабильности.
   Куб сфер: ползунок «сфер по ребру» задаёт размер куба (4…256), то есть сразу и
   нагрузку: 4³ = 64 тела, 32³ = 32768, 256³ = 16 777 216 — теоретический предел
   дерева (8 уровней по 8 октантов). Куб всегда занимает один и тот же объём
   (16 м), поэтому на экране меняется густота, а не кадрирование — сравнивать честно.
   Ползунок «сфер в секунду» (> 0) заставляет сцену расти самой от нуля до полного
   куба — старый способ смотреть, как движок держит наплыв.
   Сцена стартует ПУСТОЙ: число сфер в кадре не запоминается, чтобы после перезагрузки
   бенчмарк начинался с нуля, а не с прошлой тяжёлой сцены. */
(function (GE) {
  'use strict';

  var EDGE_MIN = 4;           // сфер по ребру: нижняя граница ползунка (4³ = 64)
  // Теоретический предел дерева: 8^8 = 16 777 216 листьев, то есть куб 256³.
  // Настоящий упор раньше — буфер примитивов (128 Б на тело) и переупаковка сцены
  // каждый кадр на процессоре. Сколько влезает, знает GE.Limits (js/gfx/gpu.js):
  // верхняя граница ползунка считается от него, а не берётся из кода.
  var EDGE_THEORY = 256;
  var EDGE_DEF = 8;           // с чего начинается ползунок (8³ = 512)
  var SIZE = 16;              // объём куба, метры: один и тот же при любом числе тел
  var RADIUS = 0.30;          // радиус сферы в долях шага сетки

  // сколько сфер по ребру помещается на этом устройстве
  function edgeMax() {
    var cap = (GE.Limits && GE.Limits.prims) || 32768;
    var e = Math.floor(Math.cbrt(cap) + 1e-6);   // edge³ ≤ cap
    return Math.max(EDGE_MIN, Math.min(EDGE_THEORY, e));
  }

  // простая палитра без таблиц: t 0…1 → цвет, плавный переход по кругу
  function palette(t) {
    return [
      0.5 + 0.5 * Math.cos(6.2832 * (t + 0.00)),
      0.5 + 0.5 * Math.cos(6.2832 * (t + 0.33)),
      0.5 + 0.5 * Math.cos(6.2832 * (t + 0.66))
    ];
  }

  // куб edge³: снизу вверх, слой за слоем — так виден порядок появления
  function buildPlan(edge) {
    var out = [];
    var step = SIZE / edge;                 // шаг сетки подстраивается под объём куба
    var half = (edge - 1) / 2;
    for (var j = 0; j < edge; j++) {
      for (var i = 0; i < edge; i++) {
        for (var k = 0; k < edge; k++) {
          out.push({
            kind: 'sphere',
            x: (i - half) * step,
            y: 0.5 + j * step,
            z: (k - half) * step,
            r: RADIUS * step,
            color: palette(0.10 + (j / edge) * 0.60 + ((i + k) / (2 * edge)) * 0.28),
            // Каркас у каждой сферы тот же, что и везде (три больших круга + обводка):
            // он считается в том же проходе, что и сама сфера (sphereOutline), поэтому
            // лимит буфера каркасов (512) на сферы не действует — линии есть у ВСЕХ тел.
            edges: 1,
            lineWidth: 1,
            // сферы куба не двигаются никогда: они лежат в буфере с первого кадра.
            // Состав меняется только через setEdge/setCount — там поднимается GE.repackAll
            dynamic: 0
          });
        }
      }
    }
    return out;
  }

  // ---- адрес для проверок: ?bench=<сфер по ребру>&fill=1 ----
  // Сразу полный куб нужного размера, без щёлкания ползунками. Нужно затем, чтобы
  // песочница и опубликованный сайт сравнивались одной и той же нагрузкой.
  // Размер пишется в настройки сцены (их читает панель), а сам куб наполняется на
  // первом кадре — когда пределы устройства уже известны (GE.Limits из js/gfx/gpu.js).
  var WANT_FILL = false;
  var WANT_SPIN = false;   // &spin=1 — камера едет по кругу: кадр не застывает
  function benchFromAddress() {
    var m = /[?&]bench=(\d{1,3})/.exec(location.search);
    if (!m) return;
    var edge = parseInt(m[1], 10) || EDGE_DEF;
    WANT_FILL = !/[?&]fill=0/.test(location.search);
    WANT_SPIN = /[?&]spin=1/.test(location.search);
    try {
      var s = GE.Store.read('scene.bench', {});
      s.edge = edge;
      s.rate = 0;                       // не наплыв: сразу готовый куб
      GE.Store.write('scene.bench', s);
      GE.Store.setText('activeScene', 'bench');   // и открыть сразу его
    } catch (e) { /* приватный режим — тогда только флаг */ }
  }

  function BenchScene() {
    this.edge = EDGE_DEF;
    this.plan = buildPlan(this.edge);
    this.objects = [];
    this.spawned = 0;
    this.acc = 0;
    this.time = 0;
    this.fillOnStart = WANT_FILL;   // ?fill=1 — куб набивается на первом кадре
    this.spin = WANT_SPIN;          // &spin=1 — камера идёт по кругу (замер полной сцены)
    this.env = { sunHeight: 42, exposure: 1 };
    this.sun = GE.sunFor(42);
    this.reset();
  }

  BenchScene.prototype.total = function () {
    return this.edge * this.edge * this.edge;
  };

  BenchScene.prototype.reset = function () {
    this.objects.length = 0;
    this.spawned = 0;
    this.acc = 0;
    this.time = 0;
    // первый кадр только принимает ползунок как есть: сцена начинается пустой
    this.fresh = true;
    this.edgeSet = -1;
    GE.repackAll = true;    // состав статиков сменился целиком — переложить всё
  };

  // заново собрать куб другого размера
  BenchScene.prototype.setEdge = function (n) {
    var edge = Math.max(EDGE_MIN, Math.min(edgeMax(), Math.round(n || EDGE_DEF)));
    if (edge === this.edge) return;
    this.edge = edge;
    this.plan = buildPlan(edge);
    GE.repackAll = true;   // план куба другой: статичные сферы переложить заново
  };

  // точное число тел: сразу столько, сколько просят (0…edge³)
  BenchScene.prototype.setCount = function (n) {
    var want = Math.max(0, Math.min(this.total(), Math.round(n || 0)));
    if (this.objects.length > want) this.objects.length = want;
    while (this.objects.length < want) this.objects.push(this.plan[this.objects.length]);
    this.spawned = this.objects.length;
    this.acc = 0;
  };

  // добавить n сфер из заготовки (готовые объекты не меняются — можно класть как есть)
  BenchScene.prototype.spawn = function (n) {
    var total = this.total();
    while (n > 0 && this.spawned < total) {
      this.objects.push(this.plan[this.spawned]);
      this.spawned += 1;
      n -= 1;
    }
  };

  // кнопка сцены: поставить весь куб сразу, не ожидая ползунка
  BenchScene.prototype.fillAll = function () {
    this.setCount(this.total());
  };

  BenchScene.prototype.update = function (dt, p) {
    this.time += dt;

    // &spin=1: застывшая сцена уходит в покой (движок не рисует вовсе), поэтому
    // для замера полного куба камера едет по кругу — каждый кадр настоящий
    if (this.spin && dt > 0 && GE.camera) GE.camera.yaw += dt * 0.35;

    this.env.sunHeight = p.sunHeight;
    this.env.exposure = p.exposure;
    this.sun = GE.sunFor(p.sunHeight);

    // ползунок «сфер по ребру»: сменили — куб сразу такого размера и полный
    if (this.fresh) {
      // вход в сцену: принимаем сохранённый размер, но начинаем с нуля тел
      this.fresh = false;
      this.setEdge(p.edge);
      this.edgeSet = this.edge;
      // ?bench=…&fill=1 — сразу полный куб (пределы устройства уже известны)
      if (this.fillOnStart) {
        this.fillOnStart = false;
        this.fillAll();
      }
    } else if (p.edge !== this.edgeSet) {
      // сменили размер куба: меняется только геометрия — число тел остаётся прежним,
      // само по себе ничего не появляется. Массив пересобирается ЦЕЛИКОМ: иначе в нём
      // остаются сферы старой сетки впереди новых, и куб выглядит поломанным
      this.edgeSet = p.edge;
      var keep = this.spawned;
      this.setEdge(p.edge);
      this.objects.length = 0;
      this.setCount(Math.min(keep, this.total()));
    } else if (dt > 0 && p.rate > 0 && this.spawned < this.total()) {
      // иначе сцена растёт сама — старый способ смотреть, как движок держит наплыв
      this.acc += p.rate * dt;
      var n = Math.floor(this.acc);
      if (n > 0) {
        this.acc -= n;
        this.spawn(n);
      }
    }
  };

  BenchScene.prototype.status = function (p) {
    var sh = GE.fmtShort || function (v) { return String(v); };
    if (this.spawned >= this.total()) {
      return GE.t('game-engine.benchFull', 'the cube is full: {0} spheres', [sh(this.spawned)]) +
        (this.edge >= edgeMax() ? ' · ' + GE.t('game-engine.benchLimit',
          'device ceiling: {0}³ of 256³ ({1} leaves)',
          [String(this.edge), sh(this.total())]) : '');
    }
    return GE.t('game-engine.benchStatus', '{0} / {1} spheres · {2}/s',
      [sh(this.spawned), sh(this.total()), p.rate.toFixed(0)]);
  };

  GE.Scenes.define({
    id: 'bench',
    label: 'game-engine.sceneBench',
    fb: 'sphere cube',
    note: 'game-engine.sceneBenchNote',
    noteFb: 'a cube of spheres: the edge length sets the load — from 4³ to 128³ (2 097 152 leaves)',
    camera: { target: [0, 8.5, 0], yaw: 0.9, pitch: 0.38, distance: 36 },
    params: [
      { key: 'edge', label: 'game-engine.benchEdge', fb: 'spheres per edge',
        min: EDGE_MIN, step: 1, def: EDGE_DEF,
        // верхняя граница — от пределов устройства: ползунок не предлагает того,
        // что не влезет в буфер примитивов
        get max() { return edgeMax(); },
        fmt: function (v) {
          var e = Math.round(v);
          return e + ' · ' + (GE.fmtShort ? GE.fmtShort(e * e * e) : String(e * e * e));
        } },
      GE.SceneParts.rate(0),
      GE.SceneParts.sun(42),
      GE.SceneParts.exposure(1)
    ],
    actions: [
      { key: 'fill', label: 'game-engine.benchFill', fb: 'fill now',
        run: function (scene) { scene.fillAll(); } }
    ],
    create: function () { return new BenchScene(); }
  });

  // пол верхней границы — только на случай, если GE.Limits ещё не посчитаны
  Object.defineProperty(GE, 'BENCH_EDGE', {
    get: function () { return { min: EDGE_MIN, max: edgeMax(), theory: EDGE_THEORY, def: EDGE_DEF }; },
    configurable: true
  });

  benchFromAddress();   // ?bench=N&fill=1 — до создания сцен (вызов ниже, в app.js)
})(window.GE = window.GE || {});
