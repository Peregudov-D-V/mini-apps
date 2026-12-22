/* home.js — сцена для главной страницы (карточка «Игровой движок»).
   Основа — стенд demo, но собран под вставку (?embed=1):
     • никаких каркасов: рёбра у тел выключены, а проходы линий и растеризатор
       в этой сцене не собираются вовсе (def.plain — см. app.js → embedGfx);
     • неподвижные тела помечены dynamic: 0 — их коробки и примитивы кладутся
       в буфер один раз, узлы дерева запекаются (frozen) и каждый кадр не трогаются;
     • двигаются только три сферы на орбитах и парящий куб — четыре активных узла.
   Раскладка и движение — на процессоре, шейдер получает готовые примитивы. */
(function (GE) {
  'use strict';

  function sphere(x, y, z, r, color) {
    return { kind: 'sphere', x: x, y: y, z: z, r: r, color: color };
  }

  function cone(a, rA, b, rB, color) {
    var ax = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    var L = Math.sqrt(ax[0] * ax[0] + ax[1] * ax[1] + ax[2] * ax[2]) || 1;
    ax = [ax[0] / L, ax[1] / L, ax[2] / L];
    return GE.Prim.cone(a, rA, b, rB,
      { p: a, n: [-ax[0], -ax[1], -ax[2]] },
      { p: b, n: ax }, color);
  }

  function box(cx, cy, cz, w, h, d, color) {
    return GE.Prim.box(cx, cy, cz, w, h, d, [0, 0, 0], color);
  }

  // неподвижное тело: не перекладывается и не попадает в ключи кадра (pack.js)
  function still(o) { o.dynamic = 0; return o; }

  var FLOAT_SIZE = 0.44;

  function HomeScene() {
    this.objects = [];
    this.orbiters = [];
    this.time = 0;
    this.env = { sunHeight: 30, exposure: 1 };
    this.sun = GE.sunFor(30);
    this.reset();
  }

  HomeScene.prototype.reset = function () {
    this.time = 0;
    this.build();
  };

  // ---- раскладка: пьедестал со сферой, три ступени, три обелиска,
  //      парящий куб и три сферы на орбитах -------------------------------
  HomeScene.prototype.build = function () {
    var o = this.objects;
    var ob = this.orbiters;
    o.length = 0;
    ob.length = 0;

    // пьедестал и сфера на нём — центр композиции (стоят на месте)
    o.push(still(box(0, 0.5, 0, 3.0, 1.0, 3.0, [0.40, 0.42, 0.48])));
    o.push(still(sphere(0, 2.15, 0, 1.15, [0.93, 0.66, 0.32])));

    // три ступени, уходящие вправо
    o.push(still(box(2.5, 0.225, 0, 1.2, 0.45, 2.2, [0.34, 0.36, 0.42])));
    o.push(still(box(3.9, 0.45, 0, 1.2, 0.90, 2.2, [0.30, 0.32, 0.38])));
    o.push(still(box(5.3, 0.675, 0, 1.2, 1.35, 2.2, [0.26, 0.28, 0.34])));

    // парящий куб: его размеры пересобираются каждый кадр (активное тело)
    this.floatBox = box(0, 0, 0, 0, 0, 0, [0.86, 0.74, 0.36]);
    o.push(this.floatBox);

    // обелиски-конусы по краям (стоят на месте)
    o.push(still(cone([0, 0, -6.2], 0.95, [0, 3.4, -6.2], 0.06, [0.22, 0.55, 0.40])));
    o.push(still(cone([-5.8, 0, 3.2], 0.80, [-5.8, 2.6, 3.2], 0.05, [0.58, 0.38, 0.24])));
    o.push(still(cone([5.8, 0, 3.2], 0.80, [5.8, 3.0, 3.2], 0.05, [0.44, 0.44, 0.58])));

    // сферы на орбитах вокруг центра (активные тела)
    var orbits = [
      { r: 3.6, height: 0.78, speed: 0.55, phase: 0.0, size: 0.62, color: [0.28, 0.60, 0.95] },
      { r: 4.8, height: 1.35, speed: -0.42, phase: 2.1, size: 0.50, color: [0.30, 0.85, 0.72] },
      { r: 2.8, height: 2.55, speed: 0.90, phase: 4.0, size: 0.42, color: [0.95, 0.42, 0.55] }
    ];
    for (var i = 0; i < orbits.length; i++) {
      var s = orbits[i];
      var obj = sphere(0, s.height, 0, s.size, s.color);
      o.push(obj);
      ob.push({ obj: obj, radius: s.r, height: s.height, speed: s.speed, phase: s.phase });
    }

    this.placeFloatBox(4.35);
  };

  HomeScene.prototype.placeFloatBox = function (lift) {
    var b = this.floatBox;
    var s = FLOAT_SIZE;
    b.cx = 0;
    b.cy = lift + s;
    b.cz = 0;
    b.hx = s;
    b.hy = s;
    b.hz = s;
  };

  // ---- каждый кадр: время, орбиты, парящий куб, солнце -------------------
  HomeScene.prototype.update = function (dt, p) {
    this.time += dt * (0.1 + p.speed * 0.9);

    this.env.sunHeight = p.sunHeight;
    this.env.exposure = p.exposure;
    this.sun = GE.sunFor(p.sunHeight);

    var t = this.time;

    for (var i = 0; i < this.orbiters.length; i++) {
      var o = this.orbiters[i];
      var ang = t * o.speed + o.phase;
      o.obj.x = Math.cos(ang) * o.radius;
      o.obj.z = Math.sin(ang) * o.radius;
      o.obj.y = o.height + o.obj.r + Math.sin(t * 1.3 + o.phase) * 0.22;
    }

    this.placeFloatBox(4.35 + Math.sin(t * 0.9 + 1.2) * 0.38);
  };

  HomeScene.prototype.status = function () {
    return '';
  };

  GE.Scenes.define({
    id: 'home',
    label: 'game-engine.sceneHome',
    fb: 'front page stage',
    note: 'game-engine.sceneHomeNote',
    noteFb: 'the front page card: still bodies frozen, no wireframes, four moving bodies',
    camera: { target: [0, 1.5, 0], yaw: 0.75, pitch: 0.32, distance: 12.5 },
    params: [
      GE.SceneParts.sun(30),
      GE.SceneParts.speed(1),
      GE.SceneParts.exposure(1)
    ],
    actions: [],
    // без каркасов: рёбра, растеризатор и их шейдеры в этой сцене не собираются
    plain: true,
    // наклон телефона вращает камеру вокруг сцены (вставка на главной)
    gyro: true,
    create: function () { return new HomeScene(); }
  });
})(window.GE = window.GE || {});
