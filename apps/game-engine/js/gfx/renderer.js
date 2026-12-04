/* renderer.js — обвязка WebGPU: пайплайн, буфер значений, буфер примитивов, кадр.
   Про сцену ничего не знает: получает числа и массив примитивов — рисует.
   Масштаб кадра и время GPU — настройки рендера, общие для всех сцен.

   Кадры живут в текстурах, а не на экране: экран между кадрами ничего не помнит.
     texDyn  — кадр движения (размер = полотно × масштаб, то есть дёшево);
     texFillA/B — полный кадр, который собирается в статике; две штуки, потому что
                  слияние читает собранное и пишет рядом (одну и ту же текстуру
                  читать и писать нельзя);
     texSmall — проход наполнения: его пиксель — одна точка полного кадра на решётке,
                  поэтому текстура в step раз меньше, и проход стоит свою долю кадра.

   Каждый кадр на экран попадает одним проходом «текстура → экран» (blit). */
(function (GE) {
  'use strict';

  var PARAMS_FLOATS = 64;   // 64 × f32 = 256 Б, см. shaders/params.wgsl
  var PARAMS_TIME = 3;      // индекс игрового времени в значениях кадра (см. pack.js)
  var PARAMS_MASK = 48;     // .x шаг решётки (1 — весь кадр), .y и .z — смещение
  var PRIM_FLOATS = 32;     // примитив = 8 vec4f = 128 Б, см. shaders/primitives.wgsl
  var MAX_CSG = 131072;     // потолок CSG-программы: инструкций (2 u32 на инструкцию)
  // потолок буфера сеток (узлы BVH + треугольники): 32 МБ — это примерно 300 тыс. треугольников
  var MESH_FLOATS_MAX = 8 * 1024 * 1024;
  // отладочные каркасы: 6 vec4 на тело — вид и толщина, центр и радиус, три оси
  // с полуразмерами, цвет и верхний радиус (см. shaders/primitives.wgsl → wireOverlay)
  var WIRE_MAX = 512;
  var WIRE_FLOATS = 24;
  // дерево коробок: узел = 4 vec4 (см. shaders/primitives.wgsl → traceScene):
  //   [(начало.xyz относительно корня сцены), глубина], [(размер.xyz), вид],
  //   [детейBase, детей, программаBase, программа], [объектовBase, объектов, цвет, 0]
  // Внутри узла всё считается от начала ЭТОЙ коробки: min локально равен нулю,
  // а в буфер кладётся начало координат узла и его размер (см. js/scene/tree.js).
  // Потолки те же, что в js/scene/tree.js: больше он всё равно не построит.
  var NODE_FLOATS = 16;
  var CLEAR = { r: 0.02, g: 0.03, b: 0.04, a: 1 };

  function Renderer(gpu, canvas) {
    this.gpu = gpu;
    this.canvas = canvas;
    this.device = gpu.device;
    this.context = gpu.context;
    this.format = gpu.format;

    // один буфер и два вида: float — значения, u32 — счётчики примитивов
    this.buffer = new ArrayBuffer(PARAMS_FLOATS * 4);
    this.params = new Float32Array(this.buffer);
    this.paramsU32 = new Uint32Array(this.buffer);

    // потолки сцены — из пределов устройства (js/gfx/gpu.js → GE.Limits), не из констант
    var lim = GE.Limits || GE.limitsFor(null);
    this.maxPrims = lim.prims;
    this.maxNodes = lim.nodes;
    this.maxObjs = lim.objs;

    this.primData = new Float32Array(this.maxPrims * PRIM_FLOATS);
    this.primCount = 0;
    this.csgData = new Uint32Array(MAX_CSG * 2);
    this.csgCount = 0;

    // треугольные сетки: свои данные, буфер создаётся по мере надобности
    this.meshData = new Float32Array(0);   // float'ы всех загруженных моделей подряд
    this.meshFloats = 0;                   // сколько из них занято
    this.meshSlots = {};                   // uid модели -> смещение в meshData
    this.meshVersion = 0;                  // менялось — переслать на GPU
    this.meshUploaded = -1;
    this.lastMeshVersion = -1;

    // отладочный каркас (рёбра линиями): маленький буфер, заполняется при каждой упаковке
    this.wireData = new Float32Array(WIRE_MAX * WIRE_FLOATS);
    this.wireCount = 0;
    this.lastWireCount = -1;

    // дерево коробок: заполняет js/scene/pack.js вместе с примитивами
    this.nodeMinMax = new Float32Array(this.maxNodes * 8);   // [начало.xyz, глубина], [размер.xyz, вид]
    this.nodeAux = new Uint32Array(this.maxNodes * 8);       // дети, программы, объекты, цвет
    this.nodeObjData = new Uint32Array(this.maxObjs * 4);    // (примитив, узел BVH, узел-начало, 0)
    this.nodeCount = 0;
    this.nodeObjCount = 0;
    this.treeStats = null;       // {groups, nodes, depth, kinds, levels} — для отладочной строки
    this.treeBuilds = 0;         // сколько раз дерево пересобиралось (см. js/scene/pack.js)
    this.treeUploaded = -1;      // при какой сборке дерево последний раз уходило на GPU

    // сверка кадра с прошлым: копия того, что уже ушло на GPU. Совпало — подавать нечего
    this.lastParams = new Float32Array(PARAMS_FLOATS);
    this.contentHash = 0;        // хеш упакованных примитивов (см. js/scene/pack.js)
    this.lastContentHash = -1;
    this.lastCsg = new Uint32Array(MAX_CSG * 2);
    this.lastCount = -1;
    this.lastNodeCount = -1;
    this.lastNodeObjCount = -1;
    this.forced = true;       // нарисовать обязательно: размер кадра, возврат на вкладку

    this.pixelScale = 1;      // 0.01…4 — разрешение кадра движения, главный рычаг отладки
    this.timing = null;       // запрос времени GPU (если браузер дал timestamp-query)
    this.maxPixelWidth = 3840;

    // Бюджет кадра в пикселях. Луч считается на каждый пиксель, поэтому цена кадра
    // зависит не от размера окна, а от числа пикселей: телефон с плотным экраном
    // (devicePixelRatio 2–3) при полной плотности получает в 3–4 раза больше работы,
    // чем монитор того же размера, и это видно как «8 кадров в пустой сцене».
    // Поэтому полотно ограничено площадью, а не только шириной: пропорции сохраняются,
    // картинка мягче на один пиксель — зато кадр успевает. Коэффициент плотности
    // на телефоне ниже 2: там экран смотрят с руки, а не с 60 см.
    var coarse = typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    this.dprCap = coarse ? 1.25 : 2;
    this.maxPixels = coarse ? 700000 : 3000000;   // телефон ≈ 0.7 Мпикс, монитор ≈ 3 Мпикс

    // CSS-размер канваса: читаем не каждый кадр, а по событию изменения раскладки
    this.cssW = 0;
    this.cssH = 0;
    this.lastDpr = 0;

    this.dynW = 1; this.dynH = 1;         // кадр движения
    this.fullW = 1; this.fullH = 1;       // полный кадр
    this.smallW = 1; this.smallH = 1;     // проход наполнения
    this.fillStep = 1;                    // шаг решётки наполнения (1 — весь кадр)

    this.texDyn = null; this.viewDyn = null;
    this.texA = null; this.viewA = null;
    this.texB = null; this.viewB = null;
    this.texSmall = null; this.viewSmall = null;

    this.bgDyn = null; this.bgA = null; this.bgB = null;          // «текстура → экран»
    this.bgFromA = null; this.bgFromB = null;   // слияние прохода

    this.mergeParams = new Float32Array(4);   // шаг решётки и смещение (см. shaders/blit.wgsl)

    this.renderW = 1;        // размер последнего нарисованного кадра (для панели)
    this.renderH = 1;
  }

  // Создание движка в два шага: init держит область проверки WebGPU, build — сам сбор.
  // Всё, что построено неверно, возвращается из области с текстом, а не остаётся
  // в консоли браузера, где его никто не прочтёт.
  Renderer.prototype.init = async function (shaderUrl) {
    var device = this.device;
    if (device.pushErrorScope) device.pushErrorScope('validation');

    try {
      await this.build(shaderUrl);
    } catch (e) {
      if (device.popErrorScope) { try { await device.popErrorScope(); } catch (e2) {} }
      throw e;
    }

    var verr = device.popErrorScope ? await device.popErrorScope() : null;
    if (verr) {
      GE.gpuFail('validation', verr);
      throw verr;
    }
    // Полотно могло быть размечено ещё до сборки пайплайнов (первый кадр жизни):
    // тогда текстурные группы не создались — создаём их сейчас (см. rebuildGroups)
    if (this.texDyn && !this.bgDyn) this.rebuildGroups();
    return this;
  };

  Renderer.prototype.build = async function (shaderUrl) {
    var device = this.device;

    var url = shaderUrl || './shaders/scene.wgsl';
    var code = await GE.loadShader(url);
    var name = url.replace(/^.*\//, '');
    var module = await GE.shaderModule(device, code, name);
    await GE.assertCompiles(module, name);

    this.pipeline = device.createRenderPipeline({
      label: 'scene',
      layout: 'auto',
      vertex: { module: module, entryPoint: 'vs_main' },
      fragment: { module: module, entryPoint: 'fs_main', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' }
    });

    // проходы «текстура → экран» и слияние наполнения — из одного маленького шейдера
    var blitCode = await GE.loadShader('./shaders/blit.wgsl');
    var blitModule = await GE.shaderModule(device, blitCode, 'blit.wgsl');
    await GE.assertCompiles(blitModule, 'blit.wgsl');

    this.blitPipeline = device.createRenderPipeline({
      label: 'blit',
      layout: 'auto',
      vertex: { module: blitModule, entryPoint: 'vs_main' },
      fragment: { module: blitModule, entryPoint: 'fs_copy', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' }
    });

    this.mergePipeline = device.createRenderPipeline({
      label: 'merge',
      layout: 'auto',
      vertex: { module: blitModule, entryPoint: 'vs_main' },
      fragment: { module: blitModule, entryPoint: 'fs_merge', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list' }
    });

    this.sampler = device.createSampler({
      label: 'frame sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge'
    });

    this.mergeBuffer = device.createBuffer({
      label: 'merge (uniform)',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    // значения кадра: камера, солнце, счётчики (shaders/params.wgsl)
    this.uniformBuffer = device.createBuffer({
      label: 'params (uniform)',
      size: PARAMS_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    // примитивы сцены: сферы, кубы, конусы, цилиндры, поверхности (shaders/primitives.wgsl)
    this.primBuffer = device.createBuffer({
      label: 'primitives (storage)',
      size: this.maxPrims * PRIM_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    // CSG-программа: плоская постфиксная запись булевых операций (shaders/primitives.wgsl)
    this.csgBuffer = device.createBuffer({
      label: 'csg (storage)',
      size: MAX_CSG * 2 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    // сетки: пока пустышка на 64 байта, настоящий буфер появится с первой моделью
    this.meshBufferBytes = 64;
    this.meshBuffer = device.createBuffer({
      label: 'mesh (storage)',
      size: this.meshBufferBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    // каркасы: крошечный буфер живёт всегда — без них счётчик равен нулю
    this.wireBuffer = device.createBuffer({
      label: 'wires (storage)',
      size: WIRE_MAX * WIRE_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    // дерево коробок: 64 Б на узел (два буфера по 32 Б) — главное, что срезает работу луча
    this.nodeBuffer = device.createBuffer({
      label: 'tree nodes (storage)',
      size: this.maxNodes * 8 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.nodeAuxBuffer = device.createBuffer({
      label: 'tree aux (storage)',
      size: this.maxNodes * 8 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.nodeObjBuffer = device.createBuffer({
      label: 'tree objects (storage)',
      size: this.maxObjs * 4 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    this.bindGroup = device.createBindGroup({
      label: 'scene bindings',
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.meshBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 7, resource: { buffer: this.nodeObjBuffer } }
      ]
    });

    this.uploadAll();
    this.initTiming();
  };

  // Перед перезапуском: отпустить текстуры и ссылки. Само устройство гасит app.js —
  // оно владеет всем, что здесь нарисовано.
  Renderer.prototype.dispose = function () {
    var tex = [this.texDyn, this.texA, this.texB, this.texSmall];
    for (var i = 0; i < tex.length; i++) {
      try { if (tex[i]) tex[i].destroy(); } catch (e) {}
    }
    this.texDyn = null; this.viewDyn = null;
    this.texA = null; this.viewA = null;
    this.texB = null; this.viewB = null;
    this.texSmall = null; this.viewSmall = null;
    this.bgDyn = null; this.bgA = null; this.bgB = null;
    this.bgFromA = null; this.bgFromB = null;
    this.pipeline = null; this.blitPipeline = null; this.mergePipeline = null;
    this.bindGroup = null; this.timing = null;
  };

  // ---- нарочная поломка: проверка того, что сбой виден, а перезапуск работает ----
  // kind: 'compile'  — шейдер с ошибкой в языке (ошибка компиляции, есть строка WGSL);
  //       'pipeline' — вызов, который не проходит проверку WebGPU;
  //       'lost'     — устройство уничтожено: ровно тот же путь, что у зависшего
  //                    драйвера или у шейдера, который считает бесконечно.
  Renderer.prototype.fault = async function (kind) {
    var device = this.device;

    if (kind === 'lost') {
      device.destroy();          // device.lost сработает сам, надпись покажет кнопку
      return 'lost';
    }

    if (kind === 'pipeline') {
      var m2 = await GE.shaderModule(device, '@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n' +
        '  return vec4f(0.0, 0.0, 0.0, 1.0);\n}\n', 'fault.wgsl');
      if (device.pushErrorScope) device.pushErrorScope('validation');
      // точки входа, которой нет: пайплайн не собрать — это отказ проверки, а не компиляции
      device.createRenderPipeline({
        label: 'fault pipeline',
        layout: 'auto',
        vertex: { module: m2, entryPoint: 'vs_missing' },
        primitive: { topology: 'triangle-list' }
      });
      var err = device.popErrorScope ? await device.popErrorScope() : null;
      if (!err) return 'pipeline (проверка промолчала)';
      err.src = 'fault.wgsl';
      err.line = 0;
      err.col = 0;
      GE.gpuFail('validation', err);
      return 'pipeline';
    }

    // по умолчанию — ошибка компиляции WGSL: неизвестное имя в возвращаемом значении
    var code = '/* нарочная поломка: проверка сбора сбоев */\n' +
      '@fragment\nfn fs_broken() -> @location(0) vec4f {\n' +
      '  return vec4f(no_such_name, 0.0, 0.0, 1.0);\n}\n';
    var module = await GE.shaderModule(device, code, 'fault.wgsl');
    await GE.assertCompiles(module, 'fault.wgsl');   // бросит и отправит запись сам
    return 'compile';
  };

  // Время прохода на GPU: две метки времени вокруг render pass.
  // Где их можно ставить — зависит от браузера: новые умеют на кодировщике,
  // часть старых — только внутри прохода (и только с экспериментальной фичей).
  // Нет ни того, ни другого — инструмент просто показывает «—».
  Renderer.prototype.initTiming = function () {
    var device = this.device;
    if (!device.features || !device.features.has('timestamp-query')) return;

    var mode = null;
    if (typeof GPUCommandEncoder.prototype.writeTimestamp === 'function') {
      mode = 'encoder';
    } else if (typeof GPURenderPassEncoder.prototype.writeTimestamp === 'function' &&
               device.features.has('chromium-experimental-timestamp-query-inside-passes')) {
      mode = 'pass';
    }
    if (!mode) return;

    this.timing = {
      mode: mode,
      set: device.createQuerySet({ type: 'timestamp', count: 2 }),
      resolve: device.createBuffer({
        label: 'timestamps (resolve)',
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      }),
      read: device.createBuffer({
        label: 'timestamps (read)',
        size: 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      }),
      busy: false,
      ms: null
    };
  };

  // последнее измеренное время прохода, мс (null — измерения нет)
  Renderer.prototype.gpuMs = function () {
    return this.timing ? this.timing.ms : null;
  };

  Renderer.prototype.readTiming = function () {
    var t = this.timing;
    if (!t || t.busy) return;
    t.busy = true;

    t.read.mapAsync(GPUMapMode.READ).then(function () {
      var view = new BigUint64Array(t.read.getMappedRange().slice(0));
      t.read.unmap();
      var ns = Number(view[1] - view[0]);
      if (isFinite(ns) && ns > 0) t.ms = ns / 1e6;   // наносекунды → миллисекунды
      t.busy = false;
    }).catch(function () {
      t.busy = false;
    });
  };

  // CSS-размер канваса читается не каждый кадр, а по событию изменения раскладки:
  // getBoundingClientRect в цикле кадров — лишняя работа на каждом кадре.
  Renderer.prototype.measure = function () {
    var rect = this.canvas.getBoundingClientRect();
    this.cssW = rect.width;
    this.cssH = rect.height;
  };

  Renderer.prototype.watchSize = function () {
    var self = this;
    function refresh() { self.measure(); }
    if (window.ResizeObserver) {
      this.sizeWatcher = new ResizeObserver(refresh);
      this.sizeWatcher.observe(this.canvas);
    }
    window.addEventListener('resize', refresh);
    this.measure();
    return this;
  };

  // Полотно всегда в точности по размеру экрана (CSS × плотность): экран показывает
  // кадр один к одному, а «разрешение кадра движения» задаёт размер его текстуры.
  Renderer.prototype.resize = function () {
    var dpr = Math.min(window.devicePixelRatio || 1, this.dprCap || 2);
    // плотность могла поменяться (окно перенесли на другой экран) — тогда перемеряем CSS-размер
    if (dpr !== this.lastDpr) {
      this.lastDpr = dpr;
      this.measure();
    }

    var cssW = this.cssW, cssH = this.cssH;
    if (!(cssW > 0)) {
      this.measure();
      cssW = this.cssW;
      cssH = this.cssH;
    }

    var aspect = (cssH || cssW * 0.5625) / (cssW || 1);

    // полный кадр: потолок по ширине (пропорции не ломаются — уменьшаем оба размера)
    var fullW = Math.max(1, Math.round(cssW * dpr));
    var fullH = Math.max(1, Math.round(fullW * aspect));
    if (fullW > this.maxPixelWidth) {
      var k = this.maxPixelWidth / fullW;
      fullW = this.maxPixelWidth;
      fullH = Math.max(1, Math.round(fullH * k));
    }
    // потолок по площади: ширина 4K-экрана уже пропустила бы 8 Мпикс работы на кадр
    var budget = this.maxPixels || 0;
    if (budget > 0 && fullW * fullH > budget) {
      var kb = Math.sqrt(budget / (fullW * fullH));
      fullW = Math.max(1, Math.round(fullW * kb));
      fullH = Math.max(1, Math.round(fullH * kb));
    }

    // кадр движения: тот же кадр в масштабе (может быть и больше 1× — проверка слабого устройства).
    // Считается от полного кадра, а не от размера окна: иначе после потолка по площади
    // кадр движения оказался бы крупнее полного и работа шла бы зря.
    var scale = this.pixelScale || 1;
    var dynW = Math.max(1, Math.round(fullW * scale));
    var dynH = Math.max(1, Math.round(fullH * scale));
    if (dynW > this.maxPixelWidth) {
      var kd = this.maxPixelWidth / dynW;
      dynW = this.maxPixelWidth;
      dynH = Math.max(1, Math.round(dynH * kd));
    }

    var changed = this.canvas.width !== fullW || this.canvas.height !== fullH;
    if (changed) {
      this.canvas.width = fullW;
      this.canvas.height = fullH;
      this.measure();   // размер содержимого канваса мог измениться
    }

    this.fullW = fullW;
    this.fullH = fullH;
    this.dynW = dynW;
    this.dynH = dynH;
    this.ensureTextures();
    return changed;
  };

  function gcd(a, b) {
    while (b) { var t = a % b; a = b; b = t; }
    return a;
  }

  function tex(device, label, w, h, format) {
    return device.createTexture({
      label: label,
      size: [w, h],
      format: format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
  }

  // текстуры кадров: пересоздаются, только когда действительно поменялся размер
  Renderer.prototype.ensureTextures = function () {
    var d = this.device, f = this.format;
    var step = Math.max(1, Math.round(this.fillStep || 1));
    var smallW = Math.max(1, Math.ceil(this.fullW / step));
    var smallH = Math.max(1, Math.ceil(this.fullH / step));

    var dynNew = !this.texDyn || this.texDyn.width !== this.dynW || this.texDyn.height !== this.dynH;
    var fullNew = !this.texA || this.texA.width !== this.fullW || this.texA.height !== this.fullH;
    var smallNew = !this.texSmall || this.texSmall.width !== smallW || this.texSmall.height !== smallH;

    if (dynNew) {
      if (this.texDyn) this.texDyn.destroy();
      this.texDyn = tex(d, 'frame (dynamic)', this.dynW, this.dynH, f);
      this.viewDyn = this.texDyn.createView();
    }

    if (fullNew) {
      if (this.texA) this.texA.destroy();
      if (this.texB) this.texB.destroy();
      this.texA = tex(d, 'frame A (full)', this.fullW, this.fullH, f);
      this.texB = tex(d, 'frame B (full)', this.fullW, this.fullH, f);
      this.viewA = this.texA.createView();
      this.viewB = this.texB.createView();
    }

    if (smallNew) {
      if (this.texSmall) this.texSmall.destroy();
      this.texSmall = tex(d, 'frame (fill step)', smallW, smallH, f);
      this.viewSmall = this.texSmall.createView();
      this.smallW = smallW;
      this.smallH = smallH;
    }

    if (dynNew || fullNew || smallNew) this.rebuildGroups();
  };

  Renderer.prototype.rebuildGroups = function () {
    // Первые кадры жизни: полотно уже размечено, а пайплайны ещё собираются
    // (init — это await). Без этой проверки смена сцены в этот момент валила кадр
    // на getBindGroupLayout у пустого пайплайна. Вернёмся сюда сами: как только
    // пайплайны есть, размер полотна ещё раз попросит сборку — init кончает uploadAll.
    if (!this.blitPipeline || !this.mergePipeline) return;
    var d = this.device;
    var blitLayout = this.blitPipeline.getBindGroupLayout(0);
    var mergeLayout = this.mergePipeline.getBindGroupLayout(0);

    function copyGroup(view, sampler) {
      return d.createBindGroup({
        label: 'blit',
        layout: blitLayout,
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: sampler }
        ]
      });
    }

    this.bgDyn = copyGroup(this.viewDyn, this.sampler);
    this.bgA = copyGroup(this.viewA, this.sampler);
    this.bgB = copyGroup(this.viewB, this.sampler);
    this.bgSmall = copyGroup(this.viewSmall, this.sampler);

    var self = this;
    function mergeGroup(accView) {
      return d.createBindGroup({
        label: 'merge',
        layout: mergeLayout,
        entries: [
          { binding: 0, resource: self.viewSmall },
          { binding: 1, resource: self.sampler },
          { binding: 2, resource: accView },
          { binding: 3, resource: { buffer: self.mergeBuffer } }
        ]
      });
    }

    this.bgFromA = mergeGroup(this.viewA);
    this.bgFromB = mergeGroup(this.viewB);
  };

  // кадр обязательно нарисовать, даже если числа те же: сменился размер полотна
  // или вернулись на вкладку — содержимое экрана могло пропасть
  Renderer.prototype.forceDraw = function () {
    this.forced = true;
  };

  // ---- треугольные сетки ---------------------------------------------------

  // Пересобрать bind group: после роста буфера сеток он становится другим
  Renderer.prototype.rebuildBindGroup = function () {
    this.bindGroup = this.device.createBindGroup({
      label: 'scene bindings',
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.meshBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 7, resource: { buffer: this.nodeObjBuffer } }
      ]
    });
  };

  // буфер под модели растёт по мере надобности: пустой он никому не нужен
  Renderer.prototype.ensureMeshBuffer = function (bytes) {
    if (this.meshBufferBytes >= bytes) return true;
    var cap = this.meshBufferBytes;
    while (cap < bytes) cap *= 2;
    var limit = MESH_FLOATS_MAX * 4;
    var devLimit = this.device.limits && this.device.limits.maxStorageBufferBindingSize;
    if (devLimit && devLimit < limit) limit = devLimit;
    if (cap > limit) cap = limit;
    if (cap < bytes) return false;              // модель не помещается в буфер
    var buf = this.device.createBuffer({
      label: 'mesh (storage)',
      size: cap,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    var old = this.meshBuffer;
    this.meshBuffer = buf;
    this.meshBufferBytes = cap;
    this.meshUploaded = -1;                     // новый буфер — содержимое заново
    this.rebuildBindGroup();
    if (old) old.destroy();
    return true;
  };

  // Смещение модели в общем буфере сеток. Модель копируется один раз: смена сцены
  // или поворот меняют только поля примитива, а не содержимое буфера.
  // Возвращает -1, если места больше нет (тогда примитив не рисуется).
  Renderer.prototype.meshSlot = function (res) {
    if (!res || !res.data || !res.data.length) return -1;
    var have = this.meshSlots[res.uid];
    if (have != null) return have;

    var need = this.meshFloats + res.data.length;
    if (need > MESH_FLOATS_MAX) return -1;
    if (this.meshData.length < need) {
      var cap = Math.max(need, 1 << 16);
      cap = Math.min(MESH_FLOATS_MAX, Math.ceil(cap / 65536) * 65536);
      var next = new Float32Array(cap);
      if (this.meshFloats > 0) next.set(this.meshData.subarray(0, this.meshFloats));
      this.meshData = next;
    }
    if (!this.ensureMeshBuffer(need * 4)) return -1;

    this.meshData.set(res.data, this.meshFloats);
    var base = this.meshFloats;
    this.meshFloats = need;
    this.meshSlots[res.uid] = base;
    this.meshVersion += 1;
    return base;
  };

  // ---- отладочный каркас ---------------------------------------------------

  // Куб, сфера, цилиндр, конус, прямоугольник и сетка линиями: описание кладётся
  // рядом с примитивами (6 vec4 на тело), а сами линии считает шейдер
  // (primitives.wgsl → wireOverlay). Куб — 12 рёбер, сфера — три больших круга,
  // цилиндр/конус — два кольца и четыре образующие, прямоугольник — четыре ребра,
  // сетка — рёбра треугольников по дереву BVH. Сверх этого шейдер дорисовывает
  // обводку — силуэт тела по глазу. Толщина — в ПИКСЕЛЯХ ЭКРАНА, свет и тени
  // к линиям не применяются.
  //
  // Запись делается для КАЖДОГО тела, а не только для того, что попросило рёбра:
  // переключатель «видимость граней» прячет поверхности, и тогда каркас нужен всем.
  // Попросило ли тело рёбра — в w0.w (шейдер по нему решает, рисовать ли линии).
  Renderer.prototype.addWire = function (obj, primIndex) {
    if (this.wireCount >= WIRE_MAX) return -1;
    // у плоскости каркаса нет: её граница — не ребра (см. README)
    if (obj.kind === 'plane') return -1;
    // у сферы каркаса в буфере нет вовсе: и кольца (три больших круга), и обводку
    // считает сам счёт сфер в шейдере (sphereIntervals → sphereOutline). Поэтому
    // каркас сферы один и тот же при любом числе тел, а лимит WIRE_MAX её не касается.
    if (obj.kind === 'sphere') return -1;
    var d = this.wireData;
    var o = this.wireCount * WIRE_FLOATS;
    var c = [0, 0, 0];
    var X = [1, 0, 0], Y = [0, 1, 0], Z = [0, 0, 1];
    var type = 1, r = 0, rB = 0, hx = 0, hy = 0, hz = 0;

    function nrm(v) {
      var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
      return [v[0] / l, v[1] / l, v[2] / l];
    }
    function cross(a, b) {
      return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    }

    if (obj.kind === 'cylinder' || obj.kind === 'cone') {
      type = 3;                                   // два кольца и образующие
      var A = [obj.ax, obj.ay, obj.az];
      var B = [obj.bx, obj.by, obj.bz];
      c = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2];
      Z = nrm([B[0] - A[0], B[1] - A[1], B[2] - A[2]]);
      hz = Math.sqrt((B[0] - A[0]) * (B[0] - A[0]) + (B[1] - A[1]) * (B[1] - A[1]) +
        (B[2] - A[2]) * (B[2] - A[2])) / 2;
      var w = Math.abs(Z[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      X = nrm(cross(w, Z));
      Y = cross(Z, X);
      r = obj.rA;
      rB = obj.rB;
    } else if (obj.kind === 'rect') {
      type = 4;                                   // четыре ребра
      c = [obj.cx, obj.cy, obj.cz];
      X = obj.u; Y = obj.v;
      hx = obj.hw; hy = obj.hh;
    } else if (obj.kind === 'mesh') {
      type = 5;                                   // рёбра треугольников
      c = [primIndex || 0, 0, 0];                 // w1.x — номер примитива: геометрия в буфере сеток
    } else {
      type = 1;                                   // куб: 12 рёбер
      c = [obj.cx, obj.cy, obj.cz];
      X = obj.X || [1, 0, 0];
      Y = obj.Y || [0, 1, 0];
      Z = cross(X, Y);
      hx = obj.hx; hy = obj.hy; hz = obj.hz;
    }

    // цвет рёбер: свой, а если не задан — осветлённый цвет самого тела
    var col = obj.edgeColor;
    if (!col) {
      var bc = obj.color || [0.8, 0.8, 0.8];
      col = [0.45 + bc[0] * 0.55, 0.45 + bc[1] * 0.55, 0.45 + bc[2] * 0.55];
    }
    d[o + 0] = type; d[o + 1] = obj.lineWidth || 1.5; d[o + 2] = 0;
    d[o + 3] = obj.edges ? 1 : 0;                 // попросило ли тело рёбра
    d[o + 4] = c[0]; d[o + 5] = c[1]; d[o + 6] = c[2]; d[o + 7] = r;
    d[o + 8] = X[0]; d[o + 9] = X[1]; d[o + 10] = X[2]; d[o + 11] = hx;
    d[o + 12] = Y[0]; d[o + 13] = Y[1]; d[o + 14] = Y[2]; d[o + 15] = hy;
    d[o + 16] = Z[0]; d[o + 17] = Z[1]; d[o + 18] = Z[2]; d[o + 19] = hz;
    d[o + 20] = col[0]; d[o + 21] = col[1]; d[o + 22] = col[2]; d[o + 23] = rB;
    this.wireCount += 1;
    return this.wireCount - 1;
  };

  // Разрешение кадра (params[0..1]), игровое время (params[3]) и решётка наполнения
  // (params[48..51]) не в счёт: это меняет сам движок, а не сцена.
  // Сверка содержимого кадра на процессоре — до подачи на GPU. Смотрим только на то,
  // что меняет игрок и сцена: объекты, положение камеры, солнце, окружение.
  Renderer.prototype.contentChanged = function () {
    var i, n, changed = this.forced || this.primCount !== this.lastCount ||
      this.meshVersion !== this.lastMeshVersion || this.wireCount !== this.lastWireCount ||
      this.nodeCount !== this.lastNodeCount || this.nodeObjCount !== this.lastNodeObjCount ||
      this.contentHash !== this.lastContentHash;

    if (!changed) {
      for (i = 0; i < PARAMS_FLOATS; i++) {
        if (i === PARAMS_TIME) continue;   // время идёт само по себе
        if (i === 0 || i === 1) continue;  // разрешение — не содержимое
        // решётка наполнения — тоже (меняет её сам движок); упрощение на расстоянии
        // (52–55) — наоборот, содержимое: регуляторы меняют картинку
        if (i >= PARAMS_MASK && i <= PARAMS_MASK + 3) continue;
        if (this.params[i] !== this.lastParams[i]) { changed = true; break; }
      }
    }

    // Примитивы не сверяются поштучно: их хеш уже посчитан при упаковке
    // (js/scene/pack.js → GE.packScene) — это те же 32 float на тело, но без второй копии
    // в памяти и без второго прохода по ним каждый кадр.

    if (!changed) {
      n = this.csgCount * 2;
      for (i = 0; i < n; i++) {
        if (this.csgData[i] !== this.lastCsg[i]) { changed = true; break; }
      }
    }

    if (!changed) return false;

    this.forced = false;
    this.lastMeshVersion = this.meshVersion;
    this.lastWireCount = this.wireCount;
    this.lastNodeCount = this.nodeCount;
    this.lastNodeObjCount = this.nodeObjCount;
    this.lastParams.set(this.params);
    this.lastCount = this.primCount;
    this.lastContentHash = this.contentHash;
    if (this.csgCount > 0) this.lastCsg.set(this.csgData.subarray(0, this.csgCount * 2));
    return true;
  };

  // значения и примитивы уходят на GPU вместе: сцена меняется между кадрами
  Renderer.prototype.uploadAll = function () {
    var queue = this.device.queue;
    queue.writeBuffer(this.uniformBuffer, 0, this.params);
    if (this.primCount > 0) {
      queue.writeBuffer(this.primBuffer, 0, this.primData, 0, this.primCount * PRIM_FLOATS);
    }
    if (this.csgCount > 0) {
      queue.writeBuffer(this.csgBuffer, 0, this.csgData, 0, this.csgCount * 2);
    }
    // сетки пересылаются только когда появились или выросли — не каждый кадр
    if (this.meshFloats > 0 && this.meshUploaded !== this.meshVersion) {
      queue.writeBuffer(this.meshBuffer, 0, this.meshData, 0, this.meshFloats);
      this.meshUploaded = this.meshVersion;
    }
    // каркасы: маленькие, но меняются вместе со сценой (поворот, толщина, цвет)
    if (this.wireCount > 0) {
      queue.writeBuffer(this.wireBuffer, 0, this.wireData, 0, this.wireCount * WIRE_FLOATS);
    }
    // дерево коробок: считается из тех же чисел, что и примитивы, но меняется только
    // при пересборке. На 37 тыс. узлов это 2.4 МБ на кадр — при 60 кадрах почти
    // 150 МБ/с записи впустую, а на телефоне это заметная доля CPU-времени кадра.
    // Поэтому дерево едет на GPU тогда же, когда пересобирается (treeBuilds).
    if (this.nodeCount > 0 && this.treeUploaded !== this.treeBuilds) {
      queue.writeBuffer(this.nodeBuffer, 0, this.nodeMinMax, 0, this.nodeCount * 8);
      queue.writeBuffer(this.nodeAuxBuffer, 0, this.nodeAux, 0, this.nodeCount * 8);
      if (this.nodeObjCount > 0) {
        queue.writeBuffer(this.nodeObjBuffer, 0, this.nodeObjData, 0, this.nodeObjCount * 4);
      }
      this.treeUploaded = this.treeBuilds;
    }
  };

  // сколько байт ушло на GPU: примитивы, CSG-программа и сетки (те — разом, при загрузке)
  Renderer.prototype.primBytes = function () {
    return this.primCount * PRIM_FLOATS * 4 + this.csgCount * 2 * 4 +
      this.wireCount * WIRE_FLOATS * 4 + this.nodeCount * NODE_FLOATS * 4 +
      (this.meshFloats > 0 ? this.meshFloats * 4 : 0);
  };

  // ---- проходы ------------------------------------------------------------

  // Проход сцены в заданную текстуру. resW/resH — размер кадра, по которому считаются
  // лучи: у прохода наполнения текстура меньше кадра, но точки ложатся в её сетку.
  Renderer.prototype.drawScene = function (encoder, view, w, h, resW, resH, clear, step, ox, oy) {
    this.params[0] = resW;
    this.params[1] = resH;
    this.params[PARAMS_MASK] = step || 1;
    this.params[PARAMS_MASK + 1] = ox || 0;
    this.params[PARAMS_MASK + 2] = oy || 0;
    // сколько пикселей кадра приходится на один пиксель экрана: от этого зависит
    // толщина отладочных линий (она задана в пикселях экрана, не кадра)
    this.params[PARAMS_MASK + 3] = this.cssW > 0 ? resW / this.cssW : 1;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.params);

    this.renderW = resW;
    this.renderH = resH;

    var timing = this.timing;
    var encoderMarks = !!timing && timing.mode === 'encoder';
    if (encoderMarks) encoder.writeTimestamp(timing.set, 0);

    var pass = encoder.beginRenderPass({
      label: clear ? 'scene' : 'scene (fill)',
      colorAttachments: [{
        view: view,
        clearValue: CLEAR,
        loadOp: clear ? 'clear' : 'load',
        storeOp: 'store'
      }]
    });

    var passMarks = !!timing && timing.mode === 'pass';
    if (passMarks) pass.writeTimestamp(timing.set, 0);

    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.draw(3);

    if (passMarks) pass.writeTimestamp(timing.set, 1);
    pass.end();

    if (encoderMarks) encoder.writeTimestamp(timing.set, 1);
  };

  // копирование текстуры на экран (или в другую текстуру — при слиянии)
  Renderer.prototype.blit = function (encoder, group, view) {
    var pass = encoder.beginRenderPass({
      label: 'blit',
      colorAttachments: [{
        view: view || this.context.getCurrentTexture().createView(),
        clearValue: CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    });
    pass.setPipeline(this.blitPipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
  };

  // слияние: точки своего прохода — из маленькой текстуры, остальное — из собранного
  Renderer.prototype.merge = function (encoder, view, group, step, ox, oy) {
    this.mergeParams[0] = step;
    this.mergeParams[1] = ox;
    this.mergeParams[2] = oy;
    this.mergeParams[3] = 0;
    this.device.queue.writeBuffer(this.mergeBuffer, 0, this.mergeParams);

    var pass = encoder.beginRenderPass({
      label: 'merge',
      colorAttachments: [{ view: view, clearValue: CLEAR, loadOp: 'clear', storeOp: 'store' }]
    });
    pass.setPipeline(this.mergePipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
  };

  Renderer.prototype.submit = function (encoder) {
    var t = this.timing;
    if (t) {
      encoder.resolveQuerySet(t.set, 0, 2, t.resolve, 0);
      encoder.copyBufferToBuffer(t.resolve, 0, t.read, 0, 16);
    }
    this.device.queue.submit([encoder.finish()]);
    if (t) this.readTiming();
  };

  // кадр движения: сцена в маленькую текстуру, затем она же растягивается на экран
  Renderer.prototype.render = function () {
    this.ensureTextures();
    var encoder = this.device.createCommandEncoder({ label: 'frame' });
    this.drawScene(encoder, this.viewDyn, this.dynW, this.dynH, this.dynW, this.dynH, true, 1, 0, 0);
    this.blit(encoder, this.bgDyn, null);
    this.submit(encoder);
  };

  // Наполнение статики: шаг решётки step, проход k.
  //
  // Проход 0 — весь кадр сразу крупным пикселем размером в шаг: картинка полная,
  // без дыр и без мутной подложки (дорого не дороже остальных — та же доля 1/step²).
  // Проходы 1…step² — уточнение: каждый кладёт 1/step² точек в полном разрешении.
  // Решётка step = 2 — четыре уточняющих прохода: после двух кадров у кадра вдвое
  // больше точек, чем у одного, после четырёх он собран целиком.
  //
  // Порядок уточнений — не подряд, а с шагом по всей таблице смещений (fillStride):
  // при порядке «подряд» первые проходы добивают верхние строки решётки, и картинка
  // наполняется полосами сверху вниз. С шагом соседние проходы ложатся далеко друг
  // от друга — точки разбрасываются по всему кадру, как на шахматной доске.
  Renderer.prototype.renderFill = function (step, k) {
    this.ensureTextures();
    var s = Math.max(1, Math.round(step || 1));
    var cells = s * s;
    var encoder = this.device.createCommandEncoder({ label: 'fill' });

    if (s === 1) {
      // весь кадр за один проход — решётка не нужна
      this.drawScene(encoder, this.viewA, this.fullW, this.fullH, this.fullW, this.fullH, true, 1, 0, 0);
      this.blit(encoder, this.bgA, null);
      this.submit(encoder);
      return;
    }

    if (k === 0) {
      // первый проход: весь кадр пикселем размером в шаг, затем растяжка на полный
      this.drawScene(encoder, this.viewSmall, this.smallW, this.smallH,
        this.fullW, this.fullH, true, 1, 0, 0);
      this.blit(encoder, this.bgSmall, this.viewA);
      this.blit(encoder, this.bgA, null);
      this.submit(encoder);
      return;
    }

    var i = ((k - 1) * (this.fillStride || 1)) % cells;
    var ox = i % s;
    var oy = Math.floor(i / s);
    var toA = (k % 2) === 0;

    // проход сцены: только своя доля точек, в уменьшенную текстуру
    this.drawScene(encoder, this.viewSmall, this.smallW, this.smallH,
      this.fullW, this.fullH, true, s, ox, oy);

    // слияние: точки ложатся на предыдущий собранный кадр (две текстуры по очереди)
    var acc = (k % 2) === 1 ? this.bgFromA : this.bgFromB;
    this.merge(encoder, toA ? this.viewA : this.viewB, acc, s, ox, oy);

    this.blit(encoder, toA ? this.bgA : this.bgB, null);
    this.submit(encoder);
  };

  // шаг решётки известен заранее: под него пересоздаётся маленькая текстура,
  // и сразу выбирается порядок обхода точек решётки (шаг, взаимно простой с их числом)
  Renderer.prototype.beginFill = function (step) {
    var s = Math.max(1, Math.round(step || 1));
    this.fillStep = s;

    if (s > 1) {
      var cells = s * s;
      var stride = Math.max(1, Math.round(cells * 0.618));
      while (stride < cells && gcd(stride, cells) !== 1) stride += 1;
      this.fillStride = stride < cells ? stride : 1;
    } else {
      this.fillStride = 1;
    }

    this.ensureTextures();
  };

  GE.PARAMS_FLOATS = PARAMS_FLOATS;
  GE.MAX_CSG = MAX_CSG;
  GE.PRIM_FLOATS = PRIM_FLOATS;
  GE.MESH_FLOATS_MAX = MESH_FLOATS_MAX;
  GE.Renderer = Renderer;
})(window.GE = window.GE || {});
