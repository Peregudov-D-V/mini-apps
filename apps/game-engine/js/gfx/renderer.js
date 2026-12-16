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
  // с полуразмерами, цвет и верхний радиус (см. shaders/wires.wgsl → wireOverlay).
  // Потолок буфера — 1024 записи (96 КБ): сколько из них реально читает шейдер,
  // задаёт ползунок «предел каркасов» в отладочном разделе (по умолчанию 512).
  var WIRE_MAX = 1024;
  var WIRE_FLOATS = 24;
  // дерево коробок: узел = 4 vec4 (см. shaders/primitives.wgsl → traceScene):
  //   [(начало.xyz относительно корня сцены), глубина], [(размер.xyz), вид],
  //   [детейBase, детей, программаBase, программа], [объектовBase, объектов, цвет, 0]
  // Внутри узла всё считается от начала ЭТОЙ коробки: min локально равен нулю,
  // а в буфер кладётся начало координат узла и его размер (см. js/scene/tree.js).
  // Потолки те же, что в js/scene/tree.js: больше он всё равно не построит.
  var NODE_FLOATS = 16;
  var CLEAR = { r: 0.02, g: 0.03, b: 0.04, a: 1 };
  // Фон, когда небо выключено: им же заливается текстура неба, поэтому и дымка
  // тел, и подложка кадра уходят в тот же серый — дыр в картинке нет.
  var SKY_GRAY = { r: 0.24, g: 0.25, b: 0.27, a: 1 };

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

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
    this.wireOverflow = 0;   // сколько тел не влезло в буфер каркасов (видно в отладке)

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
    this.contentHash = 0;        // смесь ключей кадра: геометрия + вид (js/scene/pack.js)
    this.lastContentHash = -1;
    // ключи, по которым уже собрано дерево и упакованы примитивы.
    // geo — геометрия: по нему решается пересборка дерева (цвет в него не входит),
    // look — вид: просит новый кадр, но не новую сборку.
    this.geoKey = -1;
    this.lookKey = -1;
    this.packCount = -1;         // сколько тел было в прошлый раз (смена состава — пересборка)
    this.packEpoch = 0;          // эпоха упаковки: ею помечены статичные тела (obj.__pk)
    this.dynBodies = -1;         // сколько тел было динамичными в прошлом ключе (0 — все статичны)
    this.frameCost = 0;          // цена сцены в условных единицах (js/scene/cost.js)
    this.contentSerial = 0;      // счётчик принудительных перекладок (GE.repackAll)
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

    // Буфер расстояний (r32float) — «глубина» для прохода линий: проход граней
    // кладёт сюда расстояние до найденной поверхности (−1 — небо), а проход линий
    // по нему отсекает рёбра, которые закрыты телом. Размеров три, как и у кадра:
    // кадр движения, полный кадр и проход наполнения.
    this.texTDyn = null; this.viewTDyn = null;
    this.texTFull = null; this.viewTFull = null;
    this.texTSmall = null; this.viewTSmall = null;
    this.distFormat = 'r32float';

    // небо отдельным проходом (shaders/sky.wgsl): своя текстура того же размера,
    // что кадр, свой ключ — при каком положении камеры/солнца она нарисована
    this.skyTex = null; this.skyView = null;
    this.skyW = 0; this.skyH = 0; this.skyKey = -1;
    this.bgSky = null;

    this.bgDyn = null; this.bgA = null; this.bgB = null;          // «текстура → текстура»
    this.bgFromA = null; this.bgFromB = null;   // слияние прохода
    this.bgPresentDyn = null; this.bgPresentA = null; this.bgPresentB = null;   // экран с небом
    this.bgSkyScreen = null;    // экран, когда тела выключены: только небо
    this.scenePipes = {};       // варианты прохода тел: {"w-", "--", "wb", …}

    // Рубильники проходов (их ставит js/scene/pack.js из настроек рендера):
    // objectsOn — считается ли кадр тел; skyOn — рисуется ли небо (иначе серый фон).
    this.objectsOn = true;
    this.skyOn = true;
    // какой кадр сейчас на экране: 'dyn' | 'fullA' | 'fullB' | 'sky' (см. present / presentSky)
    this.shown = 'dyn';

    // Запекание шейдеров: у неба, тел и линий своё состояние — 'idle' | 'baking' | 'ok' | 'fail'.
    // По нему панель рисует значок рядом с галочкой, а строка в шапке кадра — время.
    this.bake = { sky: { state: 'idle', ms: 0 }, scene: { state: 'idle', ms: 0 },
                  wire: { state: 'idle', ms: 0 } };
    this.onBake = null;
    this.sceneUrl = './shaders/scene.wgsl';
    this.wireUrl = './shaders/wire.wgsl';
    this.wirePipe = null;        // проход линий (собирается по требованию, один раз)
    this.wireFailed = false;
    this.wireGroup = null;
    this.wireBGL = null;
    this.wireLayout = null;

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

    // Проход тел собирается в нескольких вариантах (см. addSceneVariant):
    // каркасы и рёбра коробок — отдельные рубильники сборки, потому что их код,
    // даже выключенный, стоит регистров на каждый пиксель.
    this.sceneUrl = shaderUrl || './shaders/scene.wgsl';
    this.scenePipes = {};

    // Раскладка привязок прохода тел ОДНА на все варианты: набор буферов у них
    // одинаковый, а какой из них кто читает — дело шейдера. С раскладкой «auto»
    // каждый вариант получал бы свой набор привязок (без wires в варианте без
    // каркасов), и переключение галочки тянуло бы за собой пересборку группы.
    this.sceneBGL = device.createBindGroupLayout({
      label: 'scene',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        // готовая картинка неба: по ней проход тел считает дымку
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } }
      ]
    });
    this.sceneLayout = device.createPipelineLayout({
      label: 'scene',
      bindGroupLayouts: [this.sceneBGL]
    });

    // Раскладка прохода ЛИНИЙ (shaders/wire.wgsl): те же буферы сцены, но вместо
    // неба — буфер расстояний. Сама раскладка статична, поэтому линии — ОДИН пайплайн,
    // без вариантов: какие рубильники включены, решается в шейдере на кадр.
    this.wireBGL = device.createBindGroupLayout({
      label: 'wire',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        // расстояние до поверхности из прохода граней — фильтрация не нужна (textureLoad)
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }
      ]
    });
    this.wireLayout = device.createPipelineLayout({
      label: 'wire',
      bindGroupLayouts: [this.wireBGL]
    });

    // ---- этап 1: два простых шейдера (миксирующий и небо) -------------------
    // Они пекутся первыми и ЖДУТСЯ: как только они готовы, на экране уже есть
    // картинка. Тяжёлый проход тел собирается в фоне (см. addSceneVariant), поэтому
    // первый кадр больше не ждёт его компиляцию. Тексты файлов тянем разом.
    var tSky = nowMs();
    this.setBake('sky', 'baking');

    var codes = await Promise.all([
      GE.loadShader('./shaders/blit.wgsl'),
      GE.loadShader('./shaders/sky.wgsl')
    ]);
    var blitModule = await GE.shaderModule(device, codes[0], 'blit.wgsl');
    await GE.assertCompiles(blitModule, 'blit.wgsl');

    // проходы «текстура → экран» и слияние наполнения — из одного маленького шейдера.
    // createRenderPipelineAsync не блокирует поток страницы, пока драйвер собирает
    // программу; три пайплайна идут параллельно.
    var blitPipes = await Promise.all([
      this.createPipeline({
        label: 'blit',
        layout: 'auto',
        vertex: { module: blitModule, entryPoint: 'vs_main' },
        fragment: { module: blitModule, entryPoint: 'fs_copy', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      this.createPipeline({
        label: 'merge',
        layout: 'auto',
        vertex: { module: blitModule, entryPoint: 'vs_main' },
        fragment: { module: blitModule, entryPoint: 'fs_merge', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      // Экран: кадр тел + небо поверх него по маске неба (fs_present).
      this.createPipeline({
        label: 'present',
        layout: 'auto',
        vertex: { module: blitModule, entryPoint: 'vs_main' },
        fragment: { module: blitModule, entryPoint: 'fs_present', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      // Экран без тел: только небо (тела выключены — кадр тел не читается вовсе).
      this.createPipeline({
        label: 'present sky',
        layout: 'auto',
        vertex: { module: blitModule, entryPoint: 'vs_main' },
        fragment: { module: blitModule, entryPoint: 'fs_sky_only', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      })
    ]);
    this.blitPipeline = blitPipes[0];
    this.mergePipeline = blitPipes[1];
    this.presentPipeline = blitPipes[2];
    this.presentSkyPipeline = blitPipes[3];

    // Небо отдельным проходом (shaders/sky.wgsl). Считается редко — только когда
    // меняются камера или солнце, см. drawSky/skyKey. Ошибка здесь не убивает
    // движок: небо выключается (галочка снимается), на его месте серый фон.
    try {
      var skyModule = await GE.shaderModule(device, codes[1], 'sky.wgsl');
      await GE.assertCompiles(skyModule, 'sky.wgsl', true);
      this.skyPipeline = await this.createPipeline({
        label: 'sky',
        layout: 'auto',
        vertex: { module: skyModule, entryPoint: 'vs_main' },
        fragment: { module: skyModule, entryPoint: 'fs_sky', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      });
      this.setBake('sky', 'ok', nowMs() - tSky);
    } catch (err) {
      this.skyPipeline = null;
      this.skyOn = false;
      this.setBake('sky', 'fail', nowMs() - tSky);
      console.error('[sky] шейдер не собрался', err);
      GE.gpuFail('shader', err, { soft: true });
    }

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

    // небо отдельным проходом: единственная привязка — значения кадра
    if (this.skyPipeline) {
      this.bgSky = device.createBindGroup({
        label: 'sky bindings',
        layout: this.skyPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }]
      });
    }

    // текстура неба и группы привязок: без неё не собрать привязки ни тел, ни экрана
    this.ensureSky(Math.max(1, this.dynW), Math.max(1, this.dynH));
    this.rebuildSkyGroup();
    this.rebuildGroups();

    this.uploadAll();
    this.initTiming();

    // ---- этап 2: тяжёлый проход тел — В ФОНЕ -------------------------------
    // Не ждём и не начинаем заранее: первый кадр сам попросит тот вариант,
    // который нужен текущим галочкам (см. pipelineFor) — одним шейдером меньше
    // на старте, и он не соревнуется за процессор с лишней сборкой.
  };

  // Создание пайплайна без блокировки страницы: createRenderPipelineAsync отдаёт
  // promise, а драйвер собирает программу в своём процессе. Если браузер такого
  // не умеет — обычный вызов, обёрнутый в promise (разница только в блокировке).
  Renderer.prototype.createPipeline = function (desc) {
    var d = this.device;
    if (typeof d.createRenderPipelineAsync === 'function') {
      return d.createRenderPipelineAsync(desc);
    }
    try { return Promise.resolve(d.createRenderPipeline(desc)); }
    catch (e) { return Promise.reject(e); }
  };

  // ---- небо отдельным проходом -----------------------------------------

  // Текстура неба: того же размера, что кадр, который на неё сло́жится:
  // кадр движения мельче экрана — и неба тогда столько же. Размер поменялся —
  // текстура пересоздаётся, а небо считается заново (skyKey = -1).
  Renderer.prototype.ensureSky = function (w, h) {
    if (this.skyTex && this.skyW === w && this.skyH === h) return false;
    if (this.skyTex) { try { this.skyTex.destroy(); } catch (e) {} }
    this.skyTex = tex(this.device, 'sky', w, h, this.format);
    this.skyView = this.skyTex.createView();
    this.skyW = w;
    this.skyH = h;
    this.skyKey = -1;            // картинки нет — нарисовать
    // На новую текстуру смотрят обе группы экрана: и «только небо», и обычная
    // (кадр тел + небо). Без второго группа тел осталась бы со старой текстурой —
    // и кадр после возврата тел был бы пустым.
    this.rebuildSkyGroup();
    this.rebuildGroups();
    return true;
  };

  // Экран, когда тела выключены: только небо. Своя раскладка — кадр тел сюда
  // не входит вовсе (ни маска, ни выборка), поэтому и группа без него.
  Renderer.prototype.rebuildSkyGroup = function () {
    if (!this.presentSkyPipeline || !this.skyView || !this.sampler) {
      this.bgSkyScreen = null;
      return;
    }
    this.bgSkyScreen = this.device.createBindGroup({
      label: 'present sky',
      layout: this.presentSkyPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 1, resource: this.sampler },
        { binding: 4, resource: { buffer: this.uniformBuffer } },
        { binding: 5, resource: this.skyView }
      ]
    });
  };

  // Ключ неба: всё, от чего зависит картинка. Не входят разрешение (0,1) —
  // оно и так задаёт размер текстуры — и время: звёзды больше не мерцают,
  // небо статично, поэтому на неподвижной камере его можно не считать вовсе.
  Renderer.prototype.skyKeyNow = function () {
    if (!this.skyOn) return -2;    // небо выключено: серый фон, формулы не нужны
    var u = this.paramsU32;
    var h = 2166136261;
    function add(i) { h = Math.imul(h ^ (u[i] | 0), 16777619); }
    var idx = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
      20, 21, 22, 23, 24, 25, 26, 27, 36, 40, 41, 42, 43, 44, 45, 46, 47,
      56, 57, 58];
    for (var k = 0; k < idx.length; k++) add(idx[k]);
    return h >>> 0;
  };

  // Нарисовать небо в его текстуру (только когда оно устарело).
  // resW/resH — размер кадра, по которому считаются лучи (у неба — того же кадра).
  // Небо выключено (или его шейдер не собрался) — текстура просто заливается
  // ровным серым: по ней и дымка тел, и подложка кадра, так что серый виден везде.
  Renderer.prototype.drawSky = function (encoder, resW, resH) {
    this.params[0] = resW;
    this.params[1] = resH;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.params);

    var gray = !this.skyOn || !this.skyPipeline;
    var pass = encoder.beginRenderPass({
      label: gray ? 'sky (off)' : 'sky',
      colorAttachments: [{
        view: this.skyView,
        clearValue: gray ? SKY_GRAY : CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    });
    if (!gray) {
      pass.setPipeline(this.skyPipeline);
      pass.setBindGroup(0, this.bgSky);
      pass.draw(3);
    }
    pass.end();

    this.skyKey = this.skyKeyNow();
  };

  // Экран без тел: тела выключены — кадр тел не считается, маска не пишется,
  // объекты не перебираются. Небо (оно в кеше) в полном размере — одним проходом.
  Renderer.prototype.renderSkyOnly = function () {
    this.ensureSky(this.fullW, this.fullH);
    var encoder = this.device.createCommandEncoder({ label: 'sky frame' });
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder, this.fullW, this.fullH);
    this.presentSky(encoder);
    this.renderW = this.fullW;
    this.renderH = this.fullH;
    // в этом проходе нет меток времени (нет и прохода тел) — старое число не выдаём
    if (this.timing) this.timing.ms = null;
    this.submit(encoder);
  };

  Renderer.prototype.presentSky = function (encoder) {
    if (!this.bgSkyScreen) return;
    this.shown = 'sky';
    this.params[0] = this.fullW;
    this.params[1] = this.fullH;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.params);

    var pass = encoder.beginRenderPass({
      label: 'present sky',
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    });
    pass.setPipeline(this.presentSkyPipeline);
    pass.setBindGroup(0, this.bgSkyScreen);
    pass.draw(3);
    pass.end();
  };

  // ---- варианты прохода тел ---------------------------------------------

  // Ключ варианта прохода граней. Регулятор один — каркас СФЕР: в сфере луч уже
  // побывал, и её кольца считаются там же почти бесплатно (shaders/wires.wgsl →
  // sphereOutline). Всё остальное — в проходе линий, у которого вариантов нет.
  function sceneKey(sphere) {
    return sphere ? 'w' : '-';
  }

  // Собрать вариант прохода граней. Возвращает promise, который кончается, когда
  // вариант готов (true) или не собрался (false). Ошибку не выпускаем наружу:
  // этот promise никто не ждёт — иначе браузер ругался бы на оставленный отказ.
  Renderer.prototype.addSceneVariant = function (sphere) {
    var key = sceneKey(sphere);
    var have = this.scenePipes[key];
    if (have) return have.ready;

    var self = this;
    var device = this.device;
    var slot = { key: key, pipeline: null, failed: false, ready: null };
    this.scenePipes[key] = slot;

    slot.ready = (async function () {
      var name = 'scene.wgsl[' + key + ']';
      var t0 = nowMs();
      // «печём» показываем, только пока нет ни одного готового варианта:
      // переключение галочки на живой картинке не должно мигать значком
      if (!self.pipeline) self.setBake('scene', 'baking');
      try {
        var code = await GE.loadShader(self.sceneUrl, { SPHERE: sphere });
        var module = await GE.shaderModule(device, code, name);
        await GE.assertCompiles(module, name, true);

        // две цели: rgb — цвет поверхности (предумноженный на маску), a — маска неба,
        // и r32float — расстояние до поверхности для прохода линий
        var pipe = await self.createPipeline({
          label: 'scene ' + key,
          layout: self.sceneLayout,
          vertex: { module: module, entryPoint: 'vs_main' },
          fragment: {
            module: module, entryPoint: 'fs_main',
            targets: [{ format: self.format }, { format: self.distFormat }]
          },
          primitive: { topology: 'triangle-list' }
        });
        slot.pipeline = pipe;
        // первый вариант становится «общим» — им же рисуется, пока нет нужного
        if (!self.pipeline) self.pipeline = pipe;
        self.setBake('scene', 'ok', nowMs() - t0);

        // вариант собрался позже кадра — тот кадр надо повторить уже с ним
        self.forceDraw();
        return true;
      } catch (err) {
        // Шейдер тел не собрался: картинка неба остаётся, галочка «объекты»
        // снимается (см. app.js), ошибка — в консоль и в телеметрию, без плашки.
        slot.failed = true;
        if (!self.pipeline) self.setBake('scene', 'fail', nowMs() - t0);
        console.error('[scene ' + key + '] шейдер не собрался', err);
        GE.gpuFail('shader', err, { soft: true });
        return false;
      }
    })();
    return slot.ready;
  };

  // Сборка всех вариантов, которые не собрались, — заново: так галочка «объекты»
  // после неудачи пробует ещё раз, а не остаётся мёртвой до перезагрузки.
  Renderer.prototype.retryScene = function () {
    var self = this;
    var compiling = false;
    Object.keys(this.scenePipes).forEach(function (k) {
      var s = self.scenePipes[k];
      if (s.failed) { delete self.scenePipes[k]; return; }
      if (!s.pipeline) compiling = true;   // вариант ещё печётся — его не трогаем
    });
    // Готовый вариант уже есть — тела просто возвращаются на экран, и состояние
    // остаётся «готово» с прежним временем. Собирать заново — только после отказа.
    if (this.pipeline) this.setBake('scene', 'ok', this.bake.scene.ms);
    else if (!compiling) this.setBake('scene', 'idle');
    // линии собираются одним пайплайном: после отказа пробуем ещё раз
    if (this.wireFailed) { this.wireFailed = false; this.setBake('wire', 'idle'); }
    this.forceDraw();
  };

  // Состояние запекания: 'baking' / 'ok' / 'fail'. Слушатель — панель и шапка кадра.
  Renderer.prototype.setBake = function (which, state, ms) {
    var b = this.bake[which];
    if (!b) return;
    b.state = state;
    if (ms !== undefined) b.ms = ms;
    if (this.onBake) { try { this.onBake(which, state, b.ms); } catch (e) {} }
  };

  // Готовый шейдер для текущих галочек. Порядок такой:
  //   1) точный вариант есть — рисуем им;
  //   2) точного нет — просим его СОБРАТЬ и пока рисуем подходящим (без каркаса
  //      сфер): секунда-две без колец у сфер лучше, чем пустой кадр.
  // Раньше второй шаг срабатывал только когда готовых вариантов не было ВООБЩЕ,
  // поэтому точный вариант после первого же собранного больше не запрашивался,
  // и галочки на живой картинке могли ничего не менять.
  Renderer.prototype.pipelineFor = function () {
    var flags = this.paramsU32[35] | 0;
    var sphere = (flags & 2) !== 0;   // каркас сфер считается в проходе граней
    var want = this.scenePipes[sceneKey(sphere)];
    if (want && want.pipeline) return want;
    if (!want) this.addSceneVariant(sphere);

    var other = this.scenePipes[sceneKey(!sphere)];
    if (other && other.pipeline) return other;
    return null;
  };

  // ---- проход линий (shaders/wire.wgsl) ----------------------------------

  // Один пайплайн, без вариантов: какие группы линий включены, решается
  // в шейдере на кадр (counts.w). Собирается по требованию — если все три
  // галочки выключены, его никто не попросит.
  Renderer.prototype.addWirePass = function () {
    if (this.wirePipe || this.wireFailed || this.wireBaking) return;
    var self = this;
    var device = this.device;
    this.wireBaking = true;
    var t0 = nowMs();
    self.setBake('wire', 'baking');
    GE.loadShader(self.wireUrl, {}).then(function (code) {
      return GE.shaderModule(device, code, 'wire.wgsl');
    }).then(function (module) {
      return GE.assertCompiles(module, 'wire.wgsl', true).then(function () { return module; });
    }).then(function (module) {
      return self.createPipeline({
        label: 'wire',
        layout: self.wireLayout,
        vertex: { module: module, entryPoint: 'vs_main' },
        fragment: {
          module: module, entryPoint: 'fs_main',
          targets: [{
            format: self.format,
            // линия ложится НА уже нарисованный кадр: обычное альфа-смешивание
            // цвета и (1−покрытие) для маски неба — см. шапку shaders/wire.wgsl
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' }
            }
          }]
        },
        primitive: { topology: 'triangle-list' }
      });
    }).then(function (pipe) {
      self.wirePipe = pipe;
      self.wireBaking = false;
      self.setBake('wire', 'ok', nowMs() - t0);
      self.forceDraw();            // пайплайн готов позже кадра — перерисовать
    }).catch(function (err) {
      self.wireBaking = false;
      self.wireFailed = true;
      self.setBake('wire', 'fail', nowMs() - t0);
      console.error('[wire] шейдер не собрался', err);
      GE.gpuFail('shader', err, { soft: true });
    });
  };

  // Группа привязок прохода линий: буферы сцены + буфер расстояний нужного размера.
  Renderer.prototype.createWireGroup = function (view) {
    if (!this.wireBGL || !this.uniformBuffer || !view) return null;
    return this.device.createBindGroup({
      label: 'wire bindings',
      layout: this.wireBGL,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.meshBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 7, resource: { buffer: this.nodeObjBuffer } },
        { binding: 8, resource: view }
      ]
    });
  };

  // Три группы — по одной на каждый размер кадра (движение, полный, наполнение):
  // в наполнении проходы чередуют текстуры, и собирать группу каждый кадр незачем
  Renderer.prototype.refreshWireGroups = function () {
    this.wireGroupDyn = this.createWireGroup(this.viewTDyn);
    this.wireGroupFull = this.createWireGroup(this.viewTFull);
    this.wireGroupSmall = this.createWireGroup(this.viewTSmall);
  };

  Renderer.prototype.createSceneGroup = function () {
    // без картинки неба (ещё не создана) группу не собрать — соберём её позже
    if (!this.skyView || !this.uniformBuffer) return null;
    return this.device.createBindGroup({
      label: 'scene bindings',
      layout: this.sceneBGL,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.meshBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 7, resource: { buffer: this.nodeObjBuffer } },
        { binding: 8, resource: this.skyView },
        { binding: 9, resource: this.sampler }
      ]
    });
  };

  // Перед перезапуском: отпустить текстуры и ссылки. Само устройство гасит app.js —
  // оно владеет всем, что здесь нарисовано.
  Renderer.prototype.dispose = function () {
    var tex = [this.texDyn, this.texA, this.texB, this.texSmall,
      this.texTDyn, this.texTFull, this.texTSmall];
    for (var i = 0; i < tex.length; i++) {
      try { if (tex[i]) tex[i].destroy(); } catch (e) {}
    }
    this.texDyn = null; this.viewDyn = null;
    this.texA = null; this.viewA = null;
    this.texB = null; this.viewB = null;
    this.texSmall = null; this.viewSmall = null;
    this.texTDyn = null; this.viewTDyn = null;
    this.texTFull = null; this.viewTFull = null;
    this.texTSmall = null; this.viewTSmall = null;
    if (this.pvBuf) { try { this.pvBuf.destroy(); } catch (e) {} }
    this.pvBuf = null; this.pvSize = 0;
    if (this.skyTex) { try { this.skyTex.destroy(); } catch (e) {} }
    this.skyTex = null; this.skyView = null; this.bgSky = null;
    this.bgDyn = null; this.bgA = null; this.bgB = null;
    this.bgFromA = null; this.bgFromB = null;
    this.bgPresentDyn = null; this.bgPresentA = null; this.bgPresentB = null;
    this.bgSkyScreen = null;
    this.scenePipes = {};
    this.pipeline = null; this.blitPipeline = null; this.mergePipeline = null;
    this.presentPipeline = null; this.presentSkyPipeline = null;
    this.skyPipeline = null; this.timing = null;
    this.wirePipe = null; this.wireFailed = false; this.wireBaking = false;
    this.wireGroupDyn = null; this.wireGroupFull = null; this.wireGroupSmall = null;
    this.bake = { sky: { state: 'idle', ms: 0 }, scene: { state: 'idle', ms: 0 },
                  wire: { state: 'idle', ms: 0 } };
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
    // Метки читаются не каждый кадр: mapAsync — это запрос к драйверу (снимок
    // буфера), и в кадре он может стоить заметного стопора. Каждого второго кадра
    // хватает: число видно в панели, а рывки, если они есть, — по-другому
    t.tick = ((t.tick | 0) + 1) % 2;
    if (t.tick !== 0) return;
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

  // COPY_SRC — не для рисования, а для отладочного раздела «промежуточные
  // текстуры»: он читает готовое (copyTextureToBuffer) и ничего не перерисовывает
  function tex(device, label, w, h, format) {
    return device.createTexture({
      label: label,
      size: [w, h],
      format: format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC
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

    // буферы расстояний — под те же три размера, что и кадры. Формат r32float:
    // в него ложится расстояние в метрах (небо — −1), а не z-координата,
    // поэтому сравнивать с тепом луча можно напрямую
    if (dynNew || !this.texTDyn) {
      if (this.texTDyn) this.texTDyn.destroy();
      this.texTDyn = tex(d, 'dist (dynamic)', this.dynW, this.dynH, this.distFormat);
      this.viewTDyn = this.texTDyn.createView();
    }
    if (fullNew || !this.texTFull) {
      if (this.texTFull) this.texTFull.destroy();
      this.texTFull = tex(d, 'dist (full)', this.fullW, this.fullH, this.distFormat);
      this.viewTFull = this.texTFull.createView();
    }
    if (smallNew || !this.texTSmall) {
      if (this.texTSmall) this.texTSmall.destroy();
      this.texTSmall = tex(d, 'dist (fill step)', smallW, smallH, this.distFormat);
      this.viewTSmall = this.texTSmall.createView();
    }

    // небо живёт в своей текстуре (см. render / renderFill): его размер зависит
    // от того, что сейчас рисуется — кадр движения или полный кадр
    if (dynNew || fullNew || smallNew) this.rebuildGroups();
  };

  Renderer.prototype.rebuildGroups = function () {
    // Первые кадры жизни: полотно уже размечено, а пайплайны ещё собираются
    // (init — это await). Без этой проверки смена сцены в этот момент валила кадр
    // на getBindGroupLayout у пустого пайплайна. Вернёмся сюда сами: как только
    // пайплайны есть, размер полотна ещё раз попросит сборку — init кончает uploadAll.
    if (!this.blitPipeline || !this.mergePipeline || !this.presentPipeline) return;
    // текстуры кадров ещё не созданы (первый кадр жизни, resize не дошёл) —
    // тогда привязывать нечего и незачем: ensureTextures позовёт нас снова
    if (!this.viewDyn || !this.viewA || !this.viewB || !this.viewSmall) return;
    var d = this.device;
    var blitLayout = this.blitPipeline.getBindGroupLayout(0);
    var mergeLayout = this.mergePipeline.getBindGroupLayout(0);
    var presentLayout = this.presentPipeline.getBindGroupLayout(0);
    var self = this;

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

    // Экран: тот же кадр тел + небо поверх него. Камера и солнце для неба —
    // из того же буфера значений, что у прохода тел (binding 4).
    function presentGroup(view) {
      return d.createBindGroup({
        label: 'present',
        layout: presentLayout,
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: self.sampler },
          { binding: 4, resource: { buffer: self.uniformBuffer } },
          { binding: 5, resource: self.skyView }
        ]
      });
    }

    this.bgPresentDyn = null; this.bgPresentA = null; this.bgPresentB = null;
    if (this.skyView) {
      this.bgPresentDyn = presentGroup(this.viewDyn);
      this.bgPresentA = presentGroup(this.viewA);
      this.bgPresentB = presentGroup(this.viewB);
    }

    // привязки прохода тел: в них входит картинка неба (дымка)
    var sceneGroup = this.createSceneGroup();
    if (sceneGroup) this.bindGroup = sceneGroup;
    // привязки прохода линий: буфер расстояний меняется вместе с размером кадра
    this.refreshWireGroups();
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

  // Пересобрать группу привязок прохода тел: буфер может быть новым (вырос буфер сеток).
  // Группа одна на все варианты — раскладка у них общая (sceneBGL).
  Renderer.prototype.rebuildBindGroups = function () {
    if (!this.sceneBGL) return;
    var g = this.createSceneGroup();
    if (g) this.bindGroup = g;
    // группа линий держит тот же буфер сеток — он мог вырасти
    if (this.viewTDyn) this.refreshWireGroups();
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
    this.rebuildBindGroups();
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
  Renderer.prototype.addWire = function (obj, primIndex, ox, oy, oz) {
    if (this.wireCount >= WIRE_MAX) { this.wireOverflow += 1; return -1; }
    // у плоскости каркаса нет: её граница — не ребра (см. README)
    if (obj.kind === 'plane') return -1;
    // пол-плита: его рёбра прошли бы по всему горизонту (рубильник «рёбра» — общий)
    if (obj.noWire) return -1;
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
      // w1 = (номер примитива, начало узла в мире): каркас живёт в мировых числах,
      // а смещения модели в примитиве — от начала своего узла (см. meshWire)
      c = [primIndex || 0, ox || 0, oy || 0]; r = oz || 0;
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

    // Примитивы не сверяются поштучно: ключи кадра уже посчитаны при упаковке
    // (js/scene/pack.js → GE.packScene) — геометрия и вид отдельно, а здесь только
    // смесь. Статичные тела в ключи не входят: их в кадре меняет только
    // принудительная перекладка (GE.repackAll), и она сама меняет номер кадра.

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
  Renderer.prototype.drawScene = function (encoder, view, tView, w, h, resW, resH, clear, step, ox, oy) {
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

    // кадр и буфер расстояний чистятся вместе: −1 в расстоянии значит «здесь небо»
    var pass = encoder.beginRenderPass({
      label: clear ? 'scene' : 'scene (fill)',
      colorAttachments: [
        {
          view: view,
          clearValue: CLEAR,
          loadOp: clear ? 'clear' : 'load',
          storeOp: 'store'
        },
        {
          view: tView,
          clearValue: { r: -1, g: 0, b: 0, a: 0 },
          loadOp: clear ? 'clear' : 'load',
          storeOp: 'store'
        }
      ]
    });

    // Грани выключены — тела не рисуются вовсе, но проход всё равно нужен:
    // он чистит обе цели. А если при этом включён каркас сфер, то рисуем:
    // кольца и обводка сфер считаются там же, где сами сферы.
    var flags = this.paramsU32[35] | 0;
    var drew = ((flags & 1) !== 0) || ((flags & 2) !== 0);
    var pipe = drew ? this.pipelineFor() : null;

    var passMarks = !!timing && timing.mode === 'pass';
    if (passMarks) pass.writeTimestamp(timing.set, 0);

    if (pipe && this.bindGroup) {
      pass.setPipeline(pipe.pipeline);
      pass.setBindGroup(0, this.bindGroup);
      pass.draw(3);
    }

    if (passMarks) pass.writeTimestamp(timing.set, 1);
    pass.end();

    if (encoderMarks) encoder.writeTimestamp(timing.set, 1);
  };

  // Проход линий: тот же кадр (loadOp: 'load') плюс буфер расстояний из прохода граней.
  // Смешивание делает сам пайплайн (см. addWirePass), поэтому здесь ни цвета кадра,
  // ни неба не нужно: где линия — она его подкрашивает, где нет — пиксель остаётся как был.
  Renderer.prototype.drawWire = function (encoder, view, tView) {
    if (!this.wantWires()) return;
    if (!this.wirePipe) { this.addWirePass(); return; }   // собирается — этот кадр без линий
    var group = (tView === this.viewTDyn) ? this.wireGroupDyn
      : (tView === this.viewTFull) ? this.wireGroupFull : this.wireGroupSmall;
    if (!group) { this.refreshWireGroups(); group = this.wireGroupDyn; }
    if (!group) return;
    var pass = encoder.beginRenderPass({
      label: 'wire',
      colorAttachments: [{ view: view, loadOp: 'load', storeOp: 'store' }]
    });
    pass.setPipeline(this.wirePipe);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
  };

  // Есть ли что рисовать линиями (их пишет js/scene/pack.js в counts.w):
  // бит 1 — каркас примитивов, бит 2 — коробки дерева, бит 3 — рёбра сетки.
  Renderer.prototype.wantWires = function () {
    return ((this.paramsU32[35] | 0) & (2 | 4 | 8)) !== 0;
  };

  // копирование текстуры в текстуру (растяжка кадра при наполнении — без неба:
  // накопитель наполнения хранит кадр ТЕЛ, небо кладётся только на экран)
  Renderer.prototype.blit = function (encoder, group, view) {
    var pass = encoder.beginRenderPass({
      label: 'blit',
      colorAttachments: [{
        view: view,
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

  // Экран: кадр тел + небо поверх него по маске неба (shaders/blit.wgsl → fs_present).
  // Небо считается на пиксель экрана — той же камерой, что и тела, поэтому
  // силуэт и небо сходятся без шва, а небо остаётся резким и на малом кадре.
  // Размер экрана — в params[0..1]: от него зависят угол обзора и дизеринг.
  Renderer.prototype.present = function (encoder, group) {
    if (!group) return;
    this.shown = (group === this.bgPresentA) ? 'fullA'
      : (group === this.bgPresentB) ? 'fullB' : 'dyn';
    this.params[0] = this.fullW;
    this.params[1] = this.fullH;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.params);

    var pass = encoder.beginRenderPass({
      label: 'present',
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    });
    pass.setPipeline(this.presentPipeline);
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

  // кадр движения: тела в маленькую текстуру, небо в свою (только если устарело),
  // затем всё вместе — на экран
  Renderer.prototype.render = function () {
    this.ensureTextures();
    this.ensureSky(this.dynW, this.dynH);   // группа экрана пересоберётся сама, если размер сменился
    var encoder = this.device.createCommandEncoder({ label: 'frame' });
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder, this.dynW, this.dynH);
    this.drawScene(encoder, this.viewDyn, this.viewTDyn, this.dynW, this.dynH,
      this.dynW, this.dynH, true, 1, 0, 0);
    this.drawWire(encoder, this.viewDyn, this.viewTDyn);
    this.present(encoder, this.bgPresentDyn);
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
    // в наполнении кадр собирается в полном разрешении — и небо тоже полное
    this.ensureSky(this.fullW, this.fullH);
    var s = Math.max(1, Math.round(step || 1));
    var cells = s * s;
    var encoder = this.device.createCommandEncoder({ label: 'fill' });
    // небо — один раз на всё наполнение: камера в статике стоит
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder, this.fullW, this.fullH);

    if (s === 1) {
      // весь кадр за один проход — решётка не нужна
      this.drawScene(encoder, this.viewA, this.viewTFull, this.fullW, this.fullH,
        this.fullW, this.fullH, true, 1, 0, 0);
      this.drawWire(encoder, this.viewA, this.viewTFull);
      this.present(encoder, this.bgPresentA);
      this.submit(encoder);
      return;
    }

    if (k === 0) {
      // первый проход: весь кадр пикселем размером в шаг, затем растяжка на полный
      this.drawScene(encoder, this.viewSmall, this.viewTSmall, this.smallW, this.smallH,
        this.fullW, this.fullH, true, 1, 0, 0);
      this.drawWire(encoder, this.viewSmall, this.viewTSmall);
      this.blit(encoder, this.bgSmall, this.viewA);
      this.present(encoder, this.bgPresentA);
      this.submit(encoder);
      return;
    }

    var i = ((k - 1) * (this.fillStride || 1)) % cells;
    var ox = i % s;
    var oy = Math.floor(i / s);
    var toA = (k % 2) === 0;

    // проход сцены: только своя доля точек, в уменьшенную текстуру
    this.drawScene(encoder, this.viewSmall, this.viewTSmall, this.smallW, this.smallH,
      this.fullW, this.fullH, true, s, ox, oy);
    // линии — в ту же долю точек, по расстояниям того же прохода
    this.drawWire(encoder, this.viewSmall, this.viewTSmall);

    // слияние: точки ложатся на предыдущий собранный кадр (две текстуры по очереди)
    var acc = (k % 2) === 1 ? this.bgFromA : this.bgFromB;
    this.merge(encoder, toA ? this.viewA : this.viewB, acc, s, ox, oy);

    this.present(encoder, toA ? this.bgPresentA : this.bgPresentB);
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

  // ---- промежуточные текстуры: показать, ничего не перерисовывая -------------
  // У каждого прохода своя текстура (см. шапку файла): небо, кадр движения,
  // два полных кадра, проход наполнения и три буфера расстояний.
  //
  // Сцена НЕ считается заново: текстуры копируются в буфер (copyTextureToBuffer)
  // и раскладываются по пикселям на процессоре — это чтение уже нарисованного,
  // а не второй проход. Поэтому копия нужна и в разрешении, и с пометкой COPY_SRC
  // (см. tex). Узел «экран» — не текстура: он собирается из кадра и неба той же
  // формулой, что в shaders/blit.wgsl → fs_present (там кадр уже предумножен на
  // маску неба, поэтому небо кладётся умножением), — так его видно без чтения
  // полотна страницы.
  //
  // Читается ВСЁ РАЗОМ и каждый отрисованный кадр, пока раздел панели раскрыт:
  // один буфер, одна отправка, одно ожидание. Чтобы это стоило немного, у каждой
  // текстуры берётся каждая step-я строка (на строку — своя копия), а столбцы
  // прореживаются уже на процессоре — образец шириной PREVIEW_W пикселей.
  //
  // kind:
  //   color — цвет кадра (rgb, предумноженный на маску неба);
  //   mask  — маска неба из того же кадра (альфа-канал, серым);
  //   depth — расстояние в метрах (r32float): цвета у числа нет, панель
  //           раскрашивает его градиентом «близко — жёлтое, далеко — синее»,
  //           а небо (−1) — ровным серым.
  var PREVIEW_W = 240;      // ширина образца, px: узлу схемы больше не нужно

  // градиент для чисел без цвета: как у тепловой карты, только наоборот —
  // близкая поверхность самая яркая, дальняя уходит в тёмно-синее
  var DEPTH_RAMP = [
    [253, 231, 37], [159, 202, 58], [38, 150, 120], [49, 78, 140], [46, 12, 84]
  ];
  var DEPTH_SKY = [78, 86, 99];   // «здесь небо»: ровный серый, его видно сразу

  function ramp(t, out, o) {
    if (!(t >= 0)) t = 0;
    if (t > 1) t = 1;
    var n = DEPTH_RAMP.length - 1;
    var x = t * n;
    var i = Math.floor(x);
    if (i >= n) i = n - 1;
    var f = x - i;
    var a = DEPTH_RAMP[i], b = DEPTH_RAMP[i + 1];
    out[o] = a[0] + (b[0] - a[0]) * f;
    out[o + 1] = a[1] + (b[1] - a[1]) * f;
    out[o + 2] = a[2] + (b[2] - a[2]) * f;
    out[o + 3] = 255;
  }

  // что вообще есть в текстурах: id, надпись, откуда брать, как читать.
  // by — файл шейдера, который сюда пишет: по нему видно, чья это картинка.
  // Список НЕЗАВИСИМ от схемы в панели (js/ui/textures.js → NODES): схема его
  // описывает, а чего она не описала — видно отдельным рядом «не на схеме»
  Renderer.prototype.previewSources = function () {
    return [
      { id: 'sky', label: 'game-engine.texSky', fb: 'sky texture', by: 'sky.wgsl',
        tex: 'skyTex', kind: 'color' },
      { id: 'dyn', label: 'game-engine.texDyn', fb: 'moving frame', by: 'scene.wgsl',
        tex: 'texDyn', kind: 'color' },
      { id: 'mask', label: 'game-engine.texMask', fb: 'sky mask (a)', by: 'scene.wgsl',
        tex: 'texDyn', kind: 'mask' },
      { id: 'fullA', label: 'game-engine.texFullA', fb: 'full frame A', by: 'blit.wgsl',
        tex: 'texA', kind: 'color' },
      { id: 'fullB', label: 'game-engine.texFullB', fb: 'full frame B', by: 'blit.wgsl',
        tex: 'texB', kind: 'color' },
      { id: 'small', label: 'game-engine.texSmall', fb: 'fill pass', by: 'scene.wgsl',
        tex: 'texSmall', kind: 'color' },
      { id: 'distDyn', label: 'game-engine.texDistDyn', fb: 'distance, moving', by: 'scene.wgsl',
        tex: 'texTDyn', kind: 'depth' },
      { id: 'distFull', label: 'game-engine.texDistFull', fb: 'distance, full', by: 'scene.wgsl',
        tex: 'texTFull', kind: 'depth' },
      { id: 'distSmall', label: 'game-engine.texDistSmall', fb: 'distance, fill pass', by: 'scene.wgsl',
        tex: 'texTSmall', kind: 'depth' }
    ];
  };

  // Прочитать все текстуры разом — один забор на кадр.
  // Возвращает { got: { id → образец }, shown, gain } или null (устройство занято).
  // Образец: { id, w, h, pix, src:[w,h], fmt, by, note, empty, allSky } — pix это
  // Uint8ClampedArray RGBA, готовый для ImageData (панель кладёт его в canvas как есть).
  // empty — сюда ещё не писали; allSky — писали, но поверхностей нет (только небо).
  Renderer.prototype.previewAll = async function () {
    var list = this.previewSources();
    var device = this.device;
    if (!device) return null;

    // уникальные текстуры: dyn и mask смотрят в одну texDyn — копируем один раз
    var texs = [], byTex = {};
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      s._e = null;
      var t = this[s.tex];
      if (!t) continue;
      var e = byTex[s.tex];
      if (!e) {
        var step = Math.max(1, Math.ceil(t.width / PREVIEW_W));
        var bpr = Math.ceil(t.width * 4 / 256) * 256;   // строки выравниваются на 256 Б
        var rows = Math.max(1, Math.ceil(t.height / step));
        e = { tex: t, w: t.width, h: t.height, step: step, bpr: bpr, rows: rows,
          fmt: t.format, base: 0, bytes: bpr * rows };
        byTex[s.tex] = e;
        texs.push(e);
      }
      s._e = e;
    }
    if (!texs.length) return null;

    var total = 0;
    for (var j = 0; j < texs.length; j++) { texs[j].base = total; total += texs[j].bytes; }

    // буфер под копии живёт между кадрами: создавать мегабайты заново незачем
    var buf = this.pvBuf;
    if (!buf || this.pvSize < total) {
      if (buf) { try { buf.destroy(); } catch (err) {} }
      buf = device.createBuffer({
        label: 'preview (readback)',
        size: total,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      this.pvBuf = buf;
      this.pvSize = total;
    }

    // Копия — не проход: та же текстура, тот же кадр, только в память процессора.
    // На каждую взятую строку своя копия: copyTextureToBuffer не умеет брать
    // каждый N-й столбец, поэтому столбцы прореживаются уже на процессоре.
    var enc = device.createCommandEncoder({ label: 'preview' });
    for (var a = 0; a < texs.length; a++) {
      var te = texs[a];
      for (var r = 0; r < te.rows; r++) {
        enc.copyTextureToBuffer(
          { texture: te.tex, mipLevel: 0, origin: { x: 0, y: r * te.step, z: 0 } },
          { buffer: buf, offset: te.base + r * te.bpr, bytesPerRow: te.bpr, rowsPerImage: 1 },
          { width: te.w, height: 1, depthOrArrayLayers: 1 });
      }
    }
    device.queue.submit([enc.finish()]);

    try {
      await buf.mapAsync(GPUMapMode.READ);
    } catch (err) {
      for (var k = 0; k < list.length; k++) list[k]._e = null;
      return null;          // устройство потеряно или очередь не отвечает — показать нечего
    }

    var raw = new Uint8Array(buf.getMappedRange());
    var rawF32 = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
    var got = {};
    var masks = {};         // маска неба (альфа) по образцам: нужна для сборки «экрана»

    function decode(src) {
      var e = src._e;
      if (!e) return null;
      var w = e.w, h = e.h, step = e.step, bpr = e.bpr;
      var ow = Math.max(1, Math.ceil(w / step));
      var oh = e.rows;
      var base = e.base;
      var pix = new Uint8ClampedArray(ow * oh * 4);
      var note = '', empty = false, allSky = false;
      var mask = null;
      var bgra = e.fmt === 'bgra8unorm' || e.fmt === 'bgra8unorm-srgb';

      if (src.kind === 'depth') {
        // Расстояния в метрах. Шкала ЛОГАРИФМИЧЕСКАЯ: лучи до пола дают 3…150 м,
        // и на прямой шкале всё близкое сбивается в один жёлтый — на логарифме
        // соседние поверхности опять разные цвета.
        //
        // Три значения в буфере разные по смыслу, и путать их нельзя:
        //   > 0 — есть поверхность (её и красим градиентом),
        //   −1  — проход был, но луч ушёл в небо (серое),
        //   0   — сюда ещё не писали (тёмное, «проход не рисовал»).
        var lo = Infinity, hi = -Infinity, hits = 0, skyHits = 0;
        for (var y0 = 0; y0 < oh; y0++) {
          var frow0 = (base + y0 * bpr) >> 2;
          for (var x0 = 0; x0 < ow; x0++) {
            var v0 = rawF32[frow0 + Math.min(w - 1, x0 * step)];
            if (v0 > 1e-6) {
              hits += 1;
              if (v0 < lo) lo = v0;
              if (v0 > hi) hi = v0;
            } else if (v0 < -1e-6) {
              skyHits += 1;
            }
          }
        }
        empty = hits === 0 && skyHits === 0;
        allSky = hits === 0 && skyHits > 0;
        var lmin = 0, lspan = 1;
        if (hits > 0) {
          lmin = Math.log(Math.max(lo, 1e-4));
          var lmax = Math.log(Math.max(hi, lo * 1.0001));
          lspan = (lmax - lmin) || 1;
          note = lo.toFixed(2) + ' … ' + hi.toFixed(1) + ' m';
        }
        for (var y1 = 0; y1 < oh; y1++) {
          var frow1 = (base + y1 * bpr) >> 2;
          for (var x1 = 0; x1 < ow; x1++) {
            var v1 = rawF32[frow1 + Math.min(w - 1, x1 * step)];
            var o1 = (y1 * ow + x1) * 4;
            if (v1 > 1e-6) {
              ramp((Math.log(v1) - lmin) / lspan, pix, o1);
            } else if (v1 < -1e-6) {
              pix[o1] = DEPTH_SKY[0]; pix[o1 + 1] = DEPTH_SKY[1];
              pix[o1 + 2] = DEPTH_SKY[2]; pix[o1 + 3] = 255;
            } else {
              pix[o1] = 26; pix[o1 + 1] = 30; pix[o1 + 2] = 38; pix[o1 + 3] = 255;
            }
          }
        }
      } else {
        // Цветные кадры. Пустая (только что созданная) текстура — сплошные нули:
        // проход сюда ещё не писал, и это видно в подписи, а не чёрным узлом без слов.
        mask = new Uint8Array(ow * oh);
        var any = false;
        for (var y2 = 0; y2 < oh; y2++) {
          var off2 = base + y2 * bpr;
          for (var x2 = 0; x2 < ow; x2++) {
            var o = off2 + Math.min(w - 1, x2 * step) * 4;
            var q = (y2 * ow + x2) * 4;
            var c0 = raw[o], c1 = raw[o + 1], c2 = raw[o + 2], c3 = raw[o + 3];
            var rr = bgra ? c2 : c0;
            var bb = bgra ? c0 : c2;
            if (!any && (c0 | c1 | c2 | c3) !== 0) any = true;
            mask[y2 * ow + x2] = c3;
            if (src.kind === 'mask') {
              // маска неба: 255 — небо, 0 — тело. Серым, без всякой раскраски
              pix[q] = c3; pix[q + 1] = c3; pix[q + 2] = c3; pix[q + 3] = 255;
            } else {
              // цвет уже предумножен на маску (см. шапку файла): показываем как есть
              pix[q] = rr; pix[q + 1] = c1; pix[q + 2] = bb; pix[q + 3] = 255;
            }
          }
        }
        empty = !any;
      }
      return { id: src.id, w: ow, h: oh, pix: pix, src: [w, h], fmt: e.fmt,
        by: src.by || '', note: note, empty: empty, allSky: allSky, mask: mask };
    }

    for (var m = 0; m < list.length; m++) {
      var g = decode(list[m]);
      if (!g) continue;
      if (g.mask) masks[g.id] = g.mask;
      got[g.id] = g;
    }

    // Экран: кадр + небо по маске неба, умноженные на яркость (P.extra.x = params[36]);
    // при выключенных телах — только небо. Та же формула, что в blit.wgsl → fs_present.
    var shown = this.shown || 'dyn';
    var gain = Math.max(this.params[36] || 1, 0.05);
    var fr = (shown === 'sky') ? null : (got[shown] || null);
    var sky = got.sky;
    if (sky) {
      var sw = fr ? fr.w : sky.w, sh = fr ? fr.h : sky.h;
      var spix = new Uint8ClampedArray(sw * sh * 4);
      var sk = sky.w / sw, skh = sky.h / sh;
      var fm = fr ? masks[shown] : null;
      for (var sy = 0; sy < sh; sy++) {
        var skyRow = Math.min(sky.h - 1, Math.floor(sy * skh)) * sky.w;
        for (var sx = 0; sx < sw; sx++) {
          var so = (skyRow + Math.min(sky.w - 1, Math.floor(sx * sk))) * 4;
          var fo = (sy * sw + sx) * 4;
          // маска неба: a кадра (1 — небо). Тела нет вовсе — маска 1, небо во весь экран
          var fa = fr ? (fm ? fm[sy * sw + sx] / 255 : 0) : 1;
          spix[fo] = ((fr ? fr.pix[fo] : 0) + sky.pix[so] * fa) * gain;
          spix[fo + 1] = ((fr ? fr.pix[fo + 1] : 0) + sky.pix[so + 1] * fa) * gain;
          spix[fo + 2] = ((fr ? fr.pix[fo + 2] : 0) + sky.pix[so + 2] * fa) * gain;
          spix[fo + 3] = 255;
        }
      }
      got.screen = { id: 'screen', w: sw, h: sh, pix: spix,
        src: [fr ? fr.src[0] : sky.src[0], fr ? fr.src[1] : sky.src[1]],
        fmt: sky.fmt, by: 'blit.wgsl', note: '', empty: false, allSky: false };
    }

    try { buf.unmap(); } catch (err) {}
    for (var u = 0; u < list.length; u++) list[u]._e = null;
    return { got: got, shown: shown, gain: gain };
  };

  GE.PARAMS_FLOATS = PARAMS_FLOATS;
  GE.MAX_CSG = MAX_CSG;
  GE.PRIM_FLOATS = PRIM_FLOATS;
  GE.MESH_FLOATS_MAX = MESH_FLOATS_MAX;
  GE.Renderer = Renderer;
})(window.GE = window.GE || {});
