/* frames.js — эталонные кадры: съёмка сцены с заложенными настройками и сверка
   с картинкой из tests/ref.

   Зачем: сломанный рендер (пропали грани модели, уехали коробки дерева, сбились
   координаты) раньше находили глазами по скриншоту. Здесь кадр снимает сама
   страница: камера, положение тел и солнце заданы числами ниже, разрешение кадра
   для сравнения приводится к одному размеру, а покадровые цифры (fps, ms) в снимок
   не попадают вовсе — снимается только холст движка.

   ВАЖНО ДЛЯ ПРАВОК: любое изменение, которое меняет картинку (геометрия сцен,
   камера по умолчанию, свет, шейдеры, упаковка примитивов), требует обновить
   эталоны: кнопка «Записать эталоны» скачивает новые PNG, их кладут в tests/ref
   теми же именами. Иначе тест будет красным на верной картинке.

   Сверка терпима к железу и размеру окна: сравниваются центральные 16:9 кадра,
   уменьшенные до 160×90 (лучи по пикселю на всех GPU считаются одинаково, но
   сглаживание и дизеринг могут отличаться на единицы). */
(function (GE) {
  'use strict';

  var REF_DIR = 'tests/ref/';
  var REF_W = 640;                 // размер эталона в репозитории (16:9)
  var REF_H = 360;
  var CMP_W = 160;                 // по этому размеру идёт сверка
  var CMP_H = 90;

  // Заложенные настройки. Камера, солнце, время и рубильники — числа, а не
  // «что стоит у игрока»: эталон должен быть одним и тем же на любой машине.
  var CASES = [
    {
      id: 'demo',
      scene: 'demo',
      camera: { target: [0, 1.5, 0], yaw: 0.75, pitch: 0.32, distance: 12.5 },
      params: { sunHeight: 30, speed: 0, exposure: 1 },
      time: 0,
      gfx: { scale: 1, auto: 0, faces: 1, edges: 1, boxes: 0, shadows: 1, sky: 1, objects: 1 }
    },
    {
      id: 'primitives',
      scene: 'primitives',
      camera: null,                 // null — камера из описания сцены (она там задана числом)
      params: { speed: 0 },
      time: 0,
      gfx: { scale: 1, auto: 0, faces: 1, edges: 1, boxes: 0, shadows: 1, sky: 1, objects: 1 }
    },
    {
      id: 'poly',
      scene: 'poly',
      camera: null,
      params: { speed: 0, turn: 0 },
      time: 0,
      gfx: { scale: 1, auto: 0, faces: 1, edges: 1, boxes: 0, shadows: 1, sky: 1, objects: 1 }
    },
    // Модель под углом: на нулевом повороте ошибки координат не видно — оси модели
    // совпадают с миром, и «уехавшая» модель всё равно попадает на место. Ловится
    // только у повёрнутой: коробки, тень и силуэт должны идти вместе (1.30.1).
    // Камера ближе, чем в сцене: смещение модели на метр должно быть видно,
    // а не теряться в паре пикселей.
    {
      id: 'polyTurn',
      scene: 'poly',
      camera: { target: [0, 1.05, 0], yaw: 0.72, pitch: 0.2, distance: 2.7 },
      params: { speed: 0, turn: 52 },
      time: 0,
      gfx: { scale: 1, auto: 0, faces: 1, edges: 1, boxes: 0, shadows: 1, sky: 1, objects: 1 }
    }
  ];

  function frames(n) {
    return new Promise(function (res) {
      var left = n;
      function tick() {
        left -= 1;
        if (left <= 0) { res(); return; }
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }

  function wait(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  // центральные 16:9 холста → новый холст нужного размера (в снимок идёт только
  // холст движка: fps, плашки и панель — это DOM, их здесь нет).
  // Через toDataURL: drawImage с полотна WebGPU даёт пустое полотно — браузер
  // отдаёт содержимое только при чтении самого холста.
  function grab(w, h) {
    return new Promise(function (res) {
      var src = document.getElementById('gpu-canvas');
      if (!src || !src.width || !src.height) { res(null); return; }
      var url = src.toDataURL('image/png');
      var img = new Image();
      img.onload = function () {
        var sw = img.width, sh = img.height;
        var cw = Math.min(sw, Math.round(sh * 16 / 9));
        var ch = Math.round(cw * 9 / 16);
        var sx = Math.round((sw - cw) / 2), sy = Math.round((sh - ch) / 2);
        var out = document.createElement('canvas');
        out.width = w; out.height = h;
        var ctx = out.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, sx, sy, cw, ch, 0, 0, w, h);
        res(out);
      };
      img.onerror = function () { res(null); };
      img.src = url;
    });
  }

  function pixels(cv) {
    var ctx = cv.getContext('2d');
    return ctx.getImageData(0, 0, cv.width, cv.height).data;
  }

  function loadRef(id) {
    return new Promise(function (res) {
      var img = new Image();
      img.onload = function () {
        var cv = document.createElement('canvas');
        cv.width = CMP_W; cv.height = CMP_H;
        var ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, CMP_W, CMP_H);
        res(pixels(cv));
      };
      img.onerror = function () { res(null); };
      img.src = REF_DIR + id + '.png';
    });
  }

  // расхождение двух кадров одного размера: среднее, худшее и доля «явно чужих» точек
  function diff(a, b) {
    var n = a.length / 4;
    var sum = 0, worst = 0, bad = 0;
    for (var i = 0; i < a.length; i += 4) {
      var d = Math.abs(a[i] - b[i]);
      var d2 = Math.abs(a[i + 1] - b[i + 1]);
      var d3 = Math.abs(a[i + 2] - b[i + 2]);
      if (d2 > d) d = d2;
      if (d3 > d) d = d3;
      sum += d;
      if (d > worst) worst = d;
      if (d > 24) bad += 1;
    }
    return { mean: sum / n, worst: worst, bad: bad / n };
  }

  // ---- одна сцена по заложенным числам --------------------------------------
  async function setup(c) {
    GE.view.pause(true);
    GE.view.scene(c.scene);
    var inst = GE.view.inst();
    var settings = GE.view.settings();
    var k;
    for (k in c.params) if (Object.prototype.hasOwnProperty.call(c.params, k)) settings[k] = c.params[k];
    var gfx = GE.view.gfx;
    for (k in c.gfx) if (Object.prototype.hasOwnProperty.call(c.gfx, k)) gfx[k] = c.gfx[k];
    GE.view.applyGfx();                       // масштаб 1×, авто-масштаб снят

    var cam = c.camera || (GE.Scenes.get(c.scene) || {}).camera;
    if (cam) GE.view.camera.reset(cam);

    inst.time = c.time || 0;
    inst.update(0, settings);
    return inst;
  }

  // модель из файла грузится сама: ждём её, иначе эталон снимет пустую подставку
  async function ready(inst) {
    var t0 = Date.now();
    while (inst && inst.loading && Date.now() - t0 < 15000) await wait(100);
    await frames(6);
    await wait(300);                          // статика добирает полный кадр
    await frames(2);
  }

  var busy = false;

  GE.FrameTest = {
    cases: CASES,

    // снять кадр одной сцены → холст REF_W×REF_H (null — холста нет)
    async shot(c) {
      var inst = await setup(c);
      await ready(inst);
      return await grab(REF_W, REF_H);
    },

    async check(c) {
      var cv = await this.shot(c);
      if (!cv) return { id: c.id, ok: false, err: 'нет холста' };
      var ref = await loadRef(c.id);
      if (!ref) return { id: c.id, ok: false, err: 'нет эталона' };
      var cmp = document.createElement('canvas');
      cmp.width = CMP_W; cmp.height = CMP_H;
      var ctx = cmp.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cv, 0, 0, CMP_W, CMP_H);
      var d = diff(pixels(cmp), ref);
      return {
        // порог с запасом на другое железо и размер окна: на своей машине
        // тест даёт среднее ~2 и «явно чужих» точек ~2 %, а пропавшие тела
        // или уехавшая геометрия дают десятки
        id: c.id, ok: d.mean <= 8 && d.bad <= 0.06,
        mean: +d.mean.toFixed(2), worst: d.worst, bad: +(d.bad * 100).toFixed(2)
      };
    },

    // проверить всё: останавливает сцены, потом возвращает всё как было
    async run() {
      if (busy) return null;
      busy = true;
      var wasPaused = GE.view.paused();
      var wasScene = GE.view.sceneId();
      var wasGfx = GE.view.gfxSnapshot();
      var out = [];
      try {
        for (var i = 0; i < CASES.length; i++) {
          var r = await this.check(CASES[i]);
          out.push(r);
          console.log('[frames] ' + JSON.stringify(r));
        }
      } finally {
        GE.view.restore(wasScene, wasGfx);
        GE.view.pause(wasPaused);
        busy = false;
      }
      return out;
    },

    // эталоны: кадры REF_W×REF_H, каждый скачивается файлом tests/ref/<id>.png
    async saveRefs() {
      if (busy) return null;
      busy = true;
      var wasPaused = GE.view.paused();
      var wasScene = GE.view.sceneId();
      var wasGfx = GE.view.gfxSnapshot();
      var files = [];
      try {
        for (var i = 0; i < CASES.length; i++) {
          var cv = await this.shot(CASES[i]);
          if (!cv) continue;
          files.push({ id: CASES[i].id, url: cv.toDataURL('image/png') });
        }
      } finally {
        GE.view.restore(wasScene, wasGfx);
        GE.view.pause(wasPaused);
        busy = false;
      }
      return files;
    },

    // скачать эталоны файлами (имя — tests/ref/<id>.png)
    async downloadRefs() {
      var files = await this.saveRefs();
      if (!files) return 0;
      for (var i = 0; i < files.length; i++) {
        var a = document.createElement('a');
        a.href = files[i].url;
        a.download = files[i].id + '.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        await wait(250);
      }
      return files.length;
    }
  };
})(window.GE = window.GE || {});
