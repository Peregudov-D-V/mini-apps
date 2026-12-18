/* poly.js — сцена полигональных моделей: четыре OBJ разной детализации.
   Каждая модель хранится один раз (js/scene/mesh.js: вершины+нормали, индексы
   uint32 и BVH, построенный при загрузке), а на сцене — экземпляры-кубы типа 2
   «объект с моделью внутри» (js/scene/prims.js → GE.Prim.model). У экземпляра свои
   размер, поворот и цвет; поворот меняет только примитив — BVH модели не трогается.

   Тигр (3d_objects/model.obj) стоит на сцене дважды: маленький статичный и большой
   вращающийся — в буфере моделей он лежит одной копией. Рядом — невидимый объект
   (тип 1): проход граней его игнорирует, виден только в режиме рёбер.

   Модели нормированы (центр в нуле, длинная сторона 1), поэтому size экземпляра —
   это длинная сторона в метрах, а высота над полом считается по габариту модели. */
(function (GE) {
  'use strict';

  var DEG = Math.PI / 180;

  // какие файлы грузить (пути от папки приложения). Тигр — первым: его же индекс 0.
  var MODELS = [
    '3d_objects/model.obj',
    '3d_objects/suzanne.obj',
    '3d_objects/teapot.obj',
    '3d_objects/armadillo.obj'
  ];

  // экземпляры на сцене: model — номер в MODELS, size — длинная сторона в метрах,
  // x/z — положение на полу, yaw — начальный поворот вокруг Y, spin — вращается,
  // color — цвет экземпляра (материалы появятся позже).
  var INSTANCES = [
    { model: 0, size: 4.2, x: 0.0, z: 0.0, yaw: 0.0, spin: true, color: [0.86, 0.50, 0.26] },   // тигр большой, вращается
    { model: 0, size: 2.2, x: -4.8, z: 1.2, yaw: 0.85, spin: false, color: [0.93, 0.66, 0.32] }, // он же, статичный
    { model: 1, size: 2.2, x: -5.2, z: -2.6, yaw: 0.35, spin: false, color: [0.55, 0.62, 0.74] }, // сюзанна
    { model: 2, size: 2.4, x: 4.8, z: -3.4, yaw: -0.45, spin: false, color: [0.72, 0.55, 0.40] }, // чайник
    { model: 3, size: 2.5, x: 4.4, z: 2.6, yaw: -0.6, spin: false, color: [0.52, 0.60, 0.48] }  // броненосец
  ];

  function PolyScene() {
    this.objects = [];
    this.time = 0;
    this.env = { sunHeight: 36, exposure: 1 };
    this.sun = GE.sunFor(36);
    this.models = [];
    this.loading = true;
    this.error = '';
    this.angle = 0;
    this.spinners = [];
    this.reset();
  }

  PolyScene.prototype.reset = function () {
    this.time = 0;
    this.angle = 0;
    this.build();
    this.load();
  };

  // низ модели на полу: модель центрирована в нуле, поэтому центр экземпляра
  // поднимается настолько, чтобы нижняя точка габарита легла на y = 0
  function floorY(res, size) {
    return -(res.bboxMin && res.bboxMin[1] < 0 ? res.bboxMin[1] : 0) * size;
  }

  PolyScene.prototype.build = function () {
    var o = this.objects;
    o.length = 0;
    this.spinners = [];
    this.model = null;
    if (!this.models.length) return;

    for (var i = 0; i < INSTANCES.length; i++) {
      var d = INSTANCES[i];
      var res = this.models[d.model];
      if (!res) continue;
      var p = GE.Prim.model(res, [d.x, floorY(res, d.size), d.z], d.color, {
        scale: d.size,
        rot: [0, d.yaw, 0],
        edges: 1,        // каркас модели: рёбра треугольников по её BVH
        lineWidth: 1,
        id: 'm' + i
      });
      if (i === 0) this.model = p;
      if (d.spin) this.spinners.push({ obj: p, yaw: d.yaw });
      o.push(p);
    }

    // невидимый объект (тип 1): гранями не рисуется, виден только в режиме рёбер
    o.push(GE.Prim.box(-4.8, 0.8, -1.6, 1.2, 1.2, 1.2, [0, 0.5, 0], [0.85, 0.35, 0.35], {
      type: GE.TYPE.INVISIBLE, edges: 1, lineWidth: 1.5, id: 'ghost'
    }));
  };

  PolyScene.prototype.load = function () {
    if (this.promise) return this.promise;
    var self = this;
    this.promise = GE.Mesh.load(MODELS, { smooth: true })
      .then(function (meshes) {
        self.models = meshes;
        self.loading = false;
        self.build();
      }, function (err) {
        self.loading = false;
        self.error = (err && err.message) ? err.message : String(err);
      });
    return this.promise;
  };

  PolyScene.prototype.update = function (dt, p) {
    this.time += dt * p.speed;

    this.env.sunHeight = p.sunHeight;
    this.env.exposure = p.exposure;
    this.sun = GE.sunFor(p.sunHeight);

    // поворот: ползунок + медленное вращение — только у вращающихся экземпляров;
    // BVH модели при этом не перестраивается, меняются оси примитива
    this.angle = (p.turn || 0) * DEG + this.time * 0.55;
    for (var i = 0; i < this.spinners.length; i++) {
      var s = this.spinners[i];
      var b = GE.Prim.eulerBasis(0, s.yaw + this.angle, 0);
      s.obj.X = b.X;
      s.obj.Y = b.Y;
      s.obj.Z = b.Z;
    }
  };

  PolyScene.prototype.status = function () {
    if (this.loading) {
      return GE.t('game-engine.polyLoading', 'loading models…');
    }
    if (this.error) {
      return GE.t('game-engine.polyError', 'model failed to load: {0}', [this.error]);
    }
    var tris = 0, verts = 0, nodes = 0, bytes = 0;
    for (var i = 0; i < this.models.length; i++) {
      tris += this.models[i].tris;
      verts += this.models[i].verts;
      nodes += this.models[i].nodes;
      bytes += this.models[i].bytes;
    }
    var sh = GE.fmtShort || function (v) { return String(v); };
    return GE.t('game-engine.polyStatus',
      '{0} models · {1} triangles · {2} vertices · {3} BVH nodes · {4} KB',
      [String(this.models.length), sh(tris), sh(verts), sh(nodes),
        sh(Math.round(bytes / 1024))]);
  };

  GE.Scenes.define({
    id: 'poly',
    label: 'game-engine.scenePoly',
    fb: 'polygonal models',
    note: 'game-engine.scenePolyNote',
    noteFb: 'four OBJ models of different detail, one instance duplicated (static + big rotating); each model is stored once',
    camera: { target: [0, 1.3, 0], yaw: 0.62, pitch: 0.28, distance: 13.5 },
    params: [
      GE.SceneParts.sun(36),
      GE.SceneParts.speed(1),
      GE.SceneParts.exposure(1),
      { key: 'turn', label: 'game-engine.polyTurn', fb: 'model rotation',
        min: -180, max: 180, step: 1, def: 0, fmt: GE.SceneFmt.deg }
    ],
    actions: [],
    create: function () { return new PolyScene(); }
  });
})(window.GE = window.GE || {});
