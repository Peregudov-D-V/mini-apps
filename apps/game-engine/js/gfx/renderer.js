/* renderer.js — обвязка WebGPU: пайплайн, буфер значений, буфер примитивов, кадр.
   Про сцену ничего не знает: получает числа и массив примитивов — рисует.
   Масштаб кадра и время GPU — настройки рендера, общие для всех сцен.

   Слои кадра живут в своих текстурах (экран между кадрами ничего не помнит):
     грани  — texDyn/texTDyn — цвет+маска неба и расстояния (r32float), размер
              = полотно × масштаб (кадр движения);
     рёбра  — проход разделён на три компонента (shaders/wire_round.wgsl,
              wire_poly.wgsl, wire_box.wgsl) и сборку (wire_merge.wgsl):
              у каждого компонента свои текстуры (texRoundDyn/texPolyDyn/texBoxDyn
              и их z-буферы; полные — *Full/*ZFull), сборка пишет итоговый слой
              texWireDyn/texTWireDyn (цвет+маска неба и свой z-буфер);
     полные — texFull/texTFull/texWireFull/texTWireFull и полные текстуры
              компонентов: те же слои в полном разрешении. Их наполняют те же
              проходы на паузе, плитками (setScissorRect): одна плитка за кадр,
              кадр за кадром — текстура накапливает результат МЕЖДУ КАДРАМИ.
              Сначала в полные текстуры растягивается кадр движения (подложка);
     небо   — skyTex — готовая картинка, обновляется по требованию
              (камера / солнце / размер слоя).

   Сборка на экран — shaders/blit.wgsl → fs_present: грани + рёбра (z-буфер рёбер
   против z-буфера граней) + небо по двум маскам неба. */
(function (GE) {
  'use strict';

  var PARAMS_FLOATS = 64;   // 64 × f32 = 256 Б, см. shaders/params.wgsl
  // стадии кадра для меток времени GPU: у каждой свой проход (и узел схемы):
  // sky.wgsl, scene.wgsl, wire_round.wgsl, wire_poly.wgsl, wire_box.wgsl,
  // wire_merge.wgsl, blit.wgsl (сборка на экран)
  var TIMING_STAGES = ['sky', 'scene', 'wireRound', 'wirePoly', 'wireBox', 'wireMerge', 'present'];
  var PARAMS_TIME = 3;      // индекс игрового времени в значениях кадра (см. pack.js)
  var PARAMS_MASK = 48;     // .x шаг решётки (1 — весь кадр), .y и .z — смещение
  var PRIM_FLOATS = 32;     // примитив = 8 vec4f = 128 Б, см. shaders/primitives.wgsl
  var MAX_CSG = 131072;     // потолок CSG-программы: инструкций (2 u32 на инструкцию)
  // Общий буфер моделей: заголовки 255 моделей (по 2 vec4 на модель, id 0..254)
  // и блоки данных моделей (вершины, индексы треугольников, узлы BVH) подряд.
  // Модель лежит в своём непрерывном блоке и копируется один раз — см. modelSlot.
  // Потолок 32 МБ: хватает на несколько моделей по сотне тысяч треугольников.
  var MODELS_BYTES_MAX = 32 * 1024 * 1024;
  var MAX_MODELS = 255;
  var MODEL_HEADER_WORDS = 8;      // заголовок модели: 2 vec4 = 8 u32
  var MODEL_DATA_BASE = 512;       // данные с vec4 №512: 256 мест заголовков по 2 vec4
  // отладочные каркасы: 6 vec4 на тело — вид и толщина, центр и радиус, три оси
  // с полуразмерами, цвет и верхний радиус (см. shaders/wires.wgsl → wireOverlay).
  // Потолок буфера — 1024 записи (96 КБ): сколько из них реально читает шейдер,
  // задаёт ползунок «предел каркасов» в отладочном разделе (по умолчанию 512).
  var WIRE_MAX = 1024;
  var WIRE_FLOATS = 24;
  // Проход рёбер разделён на три компонента и сборку (shaders/wire_*.wgsl):
  //   round — закруглённые линии (сферы, кольца и обводки тел вращения);
  //   poly  — полигоны (кубы, прямоугольники, рёбра сеток моделей);
  //   box   — коробки (коробки дерева сцены и сетка BVH модели);
  //   merge — соединение трёх выходов в итоговый слой рёбер (wire / wireZ).
  // У каждого свой пайплайн, свои текстуры (кадр движения и полный), свой значок
  // сборки на схеме и свои биты в counts.w (7 — round, 8 — poly, 9 — box).
  var WIRE_PARTS = ['round', 'poly', 'box'];
  var WIRE_BAKE = { round: 'wireRound', poly: 'wirePoly', box: 'wireBox', merge: 'wireMerge' };
  var WIRE_URLS = {
    round: './shaders/wire_round.wgsl',
    poly: './shaders/wire_poly.wgsl',
    box: './shaders/wire_box.wgsl',
    merge: './shaders/wire_merge.wgsl'
  };
  var WIRE_CAP = { round: 'Round', poly: 'Poly', box: 'Box' };
  // дерево коробок: узел = 4 vec4 (см. shaders/primitives.wgsl → traceScene):
  //   [(начало.xyz относительно корня сцены), глубина], [(размер.xyz), вид],
  //   [детейBase, детей, программаBase, программа], [объектовBase, объектов, цвет, 0]
  // Внутри узла всё считается от начала ЭТОЙ коробки: min локально равен нулю,
  // а в буфер кладётся начало координат узла и его размер (см. js/scene/tree.js).
  // Потолки те же, что в js/scene/tree.js: больше он всё равно не построит.
  var NODE_FLOATS = 16;
  var CLEAR = { r: 0.02, g: 0.03, b: 0.04, a: 1 };
  // пустой слой: маска неба 1 (здесь небо), цвета 0; расстояния — −1 (небо / линии нет)
  var FACE_CLEAR = { r: 0, g: 0, b: 0, a: 1 };
  var WIRE_CLEAR = { r: 0, g: 0, b: 0, a: 1 };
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

    // модели: один буфер, у каждой модели свой непрерывный блок и заголовок по id
    this.modelData = new Uint32Array(0);       // слова буфера (vec4 = 4 слова)
    this.modelVec4 = MODEL_DATA_BASE;          // занято vec4: заголовки + блоки данных
    this.modelSlots = {};                      // uid модели -> id модели (0..254)
    this.modelNextId = 0;                      // следующий свободный id
    this.modelCount = 0;                       // сколько моделей загружено
    this.modelVersion = 0;                     // менялось — переслать на GPU
    this.modelUploaded = -1;
    this.lastModelVersion = -1;

    // отладочный каркас (рёбра линиями): маленький буфер, заполняется при каждой упаковке
    this.wireData = new Float32Array(WIRE_MAX * WIRE_FLOATS);
    this.wireCount = 0;
    this.lastWireCount = -1;
    this.wireOverflow = 0;   // сколько тел не влезло в буфер каркасов (видно в отладке)

    // дерево коробок: заполняет js/scene/pack.js вместе с примитивами
    this.nodeMinMax = new Float32Array(this.maxNodes * 8);   // [начало.xyz, глубина], [размер.xyz, вид]
    this.nodeAux = new Uint32Array(this.maxNodes * 8);       // дети, программы, объекты, цвет
    this.nodeCount = 0;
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
    this.fillStep = 1;                    // число плиток полного кадра в сторону (1 — весь кадр)

    // кадр движения: четыре текстуры (грани: цвет+маска, расстояния; рёбра: цвет+маска, расстояния)
    this.texDyn = null; this.viewDyn = null;
    this.texTDyn = null; this.viewTDyn = null;
    this.texWireDyn = null; this.viewWireDyn = null;
    this.texTWireDyn = null; this.viewTWireDyn = null;

    // полный кадр (пауза, высокое разрешение): те же четыре текстуры
    this.texFull = null; this.viewFull = null;
    this.texTFull = null; this.viewTFull = null;
    this.texWireFull = null; this.viewWireFull = null;
    this.texTWireFull = null; this.viewTWireFull = null;
    this.distFormat = 'r32float';

    // небо отдельным проходом (shaders/sky.wgsl): своя текстура того же размера,
    // что кадр, свой ключ — при каком положении камеры/солнца она нарисована
    this.skyTex = null; this.skyView = null;
    this.skyW = 0; this.skyH = 0; this.skyKey = -1;
    this.bgSky = null;
    this.skyBaking = false;

    // группы привязок: сборка кадра — для малого набора и для полного
    this.bgPresentDyn = null; this.bgPresentFull = null;
    // проход тел — один пайплайн без вариантов (каркас сфер теперь в проходе рёбер)
    this.scenePipe = null;
    this.sceneFailed = false;
    this.sceneBaking = false;

    // Рубильники проходов (их ставит js/scene/pack.js из настроек рендера):
    // facesOn — собирается ли шейдер граней и идёт ли его проход;
    // wireOn  — есть ли что рисовать рёбрами (шапка прохода рёбер);
    // skyOn   — рисуется ли небо (иначе серый фон);
    // objectsOn — есть ли вообще тела (грани или рёбра) — для отладки и app.js.
    this.facesOn = true;
    this.wireOn = true;
    this.objectsOn = true;
    this.skyOn = true;
    // какой набор на экране: 'dyn' | 'full' | 'sky' (последний составной кадр)
    this.screenSet = 'dyn';
    // какой набор на экране: 'dyn' | 'full' | 'sky' | 'view' (показ выбранной текстуры)
    this.shown = 'dyn';
    // показ промежуточной текстуры вместо финального кадра: id из previewSources
    this.viewId = null;
    this.viewRanges = {};         // id буфера расстояний -> [lmin, lspan] (из последнего чтения)

    // Запекание шейдеров: у неба, тел и рёбер своё состояние — 'idle' | 'baking' | 'ok' | 'fail'.
    // По нему узел схемы рисует значок: печётся / готов / провал.
    this.bake = { sky: { state: 'idle', ms: 0 }, scene: { state: 'idle', ms: 0 },
                  wireRound: { state: 'idle', ms: 0 }, wirePoly: { state: 'idle', ms: 0 },
                  wireBox: { state: 'idle', ms: 0 }, wireMerge: { state: 'idle', ms: 0 } };
    this.onBake = null;
    this.sceneUrl = './shaders/scene.wgsl';
    // проходы рёбер: три компонента + сборка, у каждого свой пайплайн и своё состояние
    this.wirePipe = {};          // 'round' | 'poly' | 'box' | 'merge' -> пайплайн
    this.wireFailed = {};        // который не собрался (пробуем ещё раз через retryScene)
    this.wireBaking = {};        // который собирается прямо сейчас
    this.wireCompGroupDyn = {};  // группы компонентов: буферы сцены + z-буфер граней
    this.wireCompGroupFull = {};
    this.wireMergeGroupDyn = null;   // группы сборки: текстуры трёх компонентов
    this.wireMergeGroupFull = null;
    this.wireBGL = null;
    this.wireLayout = null;
    this.wireMergeBGL = null;
    this.wireMergeLayout = null;

    this.viewParams = new Float32Array(4);   // показ буфера расстояний: lmin, lspan (shaders/blit.wgsl → View)

    // когда какой буфер писали на GPU: номер кадра (submit) и время. По ним
    // узел схемы пишет «каждый кадр» / «N кадров назад» / «больше 1 с без
    // обновления». Заполняет markBuffer() из мест queue.writeBuffer.
    this.frameNo = 0;
    this.bufWrites = {};     // id буфера -> { last, prev, count, at }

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
    if (this.texDyn && !this.bgPresentDyn) this.rebuildGroups();
    return this;
  };

  Renderer.prototype.build = async function (shaderUrl) {
    var device = this.device;

    this.sceneUrl = shaderUrl || './shaders/scene.wgsl';
    this.scenePipe = null;
    this.sceneFailed = false;
    this.sceneBaking = false;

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
        // готовая картинка неба: по ней проход тел считает дымку
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } }
      ]
    });
    this.sceneLayout = device.createPipelineLayout({
      label: 'scene',
      bindGroupLayouts: [this.sceneBGL]
    });

    // Раскладка компонентов рёбер (shaders/wire_round.wgsl, wire_poly.wgsl,
    // wire_box.wgsl): те же буферы сцены, но вместо неба — буфер расстояний.
    // Раскладка статична, поэтому у каждого компонента один пайплайн без вариантов:
    // какие рубильники включены, решается в шейдере на кадр.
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
        // расстояние до поверхности из прохода граней — фильтрация не нужна (textureLoad)
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }
      ]
    });
    this.wireLayout = device.createPipelineLayout({
      label: 'wire',
      bindGroupLayouts: [this.wireBGL]
    });

    // ---- этап 1: blit-шейдер (сборка кадра, копии, показ) и, если небо
    // включено, небо. Тяжёлые проходы граней и рёбер собираются ПО ТРЕБОВАНИЮ,
    // когда их проход действительно нужен (pipelineFor / addWirePass): выключенный
    // шейдер при запуске не компилируется вовсе, а соберётся когда его включат.
    var codes = await Promise.all([GE.loadShader('./shaders/blit.wgsl')]);
    var blitModule = await GE.shaderModule(device, codes[0], 'blit.wgsl');
    await GE.assertCompiles(blitModule, 'blit.wgsl');

    this.sampler = device.createSampler({
      label: 'frame sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge'
    });

    // показ буфера расстояний: диапазон логарифмической шкалы (shaders/blit.wgsl → View)
    this.viewBuffer = device.createBuffer({
      label: 'view (uniform)',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    // раскладки привязок blit-шейдера — явные: у всех его пайплайнов номера
    // привязок те же, что в shaders/blit.wgsl, поэтому группы собираются однозначно
    function texEntry(binding, sampleType) {
      return { binding: binding, visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: sampleType || 'float' } };
    }
    function uniEntry(binding) {
      return { binding: binding, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } };
    }
    this.presentBGL = device.createBindGroupLayout({
      label: 'present',
      entries: [
        texEntry(0), { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        texEntry(2), uniEntry(3), texEntry(4, 'unfilterable-float'), texEntry(5),
        texEntry(6, 'unfilterable-float'), uniEntry(7)
      ]
    });
    this.copyBGL = device.createBindGroupLayout({
      label: 'copy',
      entries: [texEntry(0), { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } }]
    });
    this.copyDepthBGL = device.createBindGroupLayout({
      label: 'copy depth',
      entries: [texEntry(4, 'unfilterable-float')]
    });
    this.viewDepthBGL = device.createBindGroupLayout({
      label: 'view depth',
      entries: [texEntry(4, 'unfilterable-float'), uniEntry(7)]
    });
    // Раскладка СБОРКИ рёбер (shaders/wire_merge.wgsl): только шесть текстур
    // компонентов — пара «цвет+маска и расстояние» на каждый (round, poly, box).
    // Параметров у сборки нет: компоненты уже отсеяли линии за первой поверхностью.
    this.wireMergeBGL = device.createBindGroupLayout({
      label: 'wire merge',
      entries: [
        texEntry(0, 'unfilterable-float'), texEntry(1, 'unfilterable-float'),
        texEntry(2, 'unfilterable-float'), texEntry(3, 'unfilterable-float'),
        texEntry(4, 'unfilterable-float'), texEntry(5, 'unfilterable-float')
      ]
    });
    this.wireMergeLayout = device.createPipelineLayout({
      label: 'wire merge',
      bindGroupLayouts: [this.wireMergeBGL]
    });
    this.presentLayout = device.createPipelineLayout({ label: 'present', bindGroupLayouts: [this.presentBGL] });
    this.copyLayout = device.createPipelineLayout({ label: 'copy', bindGroupLayouts: [this.copyBGL] });
    this.copyDepthLayout = device.createPipelineLayout({ label: 'copy depth', bindGroupLayouts: [this.copyDepthBGL] });
    this.viewDepthLayout = device.createPipelineLayout({ label: 'view depth', bindGroupLayouts: [this.viewDepthBGL] });

    // пять пайплайнов из одного маленького шейдера: копия цвета, копия расстояний,
    // сборка кадра, экран без тел (только небо) и показ буфера расстояний.
    // createRenderPipelineAsync не блокирует поток страницы, пока драйвер собирает программы.
    var vs = { module: blitModule, entryPoint: 'vs_main' };
    var blitPipes = await Promise.all([
      this.createPipeline({
        label: 'blit',
        layout: this.copyLayout,
        vertex: vs,
        fragment: { module: blitModule, entryPoint: 'fs_copy', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      this.createPipeline({
        label: 'copy depth',
        layout: this.copyDepthLayout,
        vertex: vs,
        fragment: { module: blitModule, entryPoint: 'fs_copy_depth', targets: [{ format: this.distFormat }] },
        primitive: { topology: 'triangle-list' }
      }),
      // Экран: грани + рёбра + небо по двум маскам неба (fs_present).
      this.createPipeline({
        label: 'present',
        layout: this.presentLayout,
        vertex: vs,
        fragment: { module: blitModule, entryPoint: 'fs_present', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      // Экран без тел: только небо (грани и рёбра не читаются вовсе).
      this.createPipeline({
        label: 'present sky',
        layout: this.presentLayout,
        vertex: vs,
        fragment: { module: blitModule, entryPoint: 'fs_sky_only', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      }),
      // Показ выбранной текстуры-буфера расстояний на весь экран.
      this.createPipeline({
        label: 'view depth',
        layout: this.viewDepthLayout,
        vertex: vs,
        fragment: { module: blitModule, entryPoint: 'fs_view_depth', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      })
    ]);
    this.blitPipeline = blitPipes[0];
    this.copyDepthPipeline = blitPipes[1];
    this.presentPipeline = blitPipes[2];
    this.presentSkyPipeline = blitPipes[3];
    this.viewDepthPipeline = blitPipes[4];

    // Небо отдельным проходом (shaders/sky.wgsl): собирается, только если включено.
    // Считается редко — только когда меняются камера или солнце (drawSky/skyKey).
    if (this.skyOn) await this.ensureSkyShader();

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

    // модели: пока пустышка на 64 байта, настоящий буфер появится с первой моделью
    this.modelsBufferBytes = 64;
    this.modelsBuffer = device.createBuffer({
      label: 'models (storage)',
      size: this.modelsBufferBytes,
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

    // небо отдельным проходом: единственная привязка — значения кадра
    if (this.skyPipeline) this.makeSkyGroup();

    // текстура неба и группы привязок: без неё не собрать привязки ни тел, ни экрана
    this.ensureSky(Math.max(1, this.dynW), Math.max(1, this.dynH));
    this.rebuildGroups();

    this.uploadAll();
    this.initTiming();

  };

  // группа привязок прохода неба: единственная привязка — значения кадра
  Renderer.prototype.makeSkyGroup = function () {
    if (!this.skyPipeline || !this.uniformBuffer) { this.bgSky = null; return; }
    this.bgSky = this.device.createBindGroup({
      label: 'sky bindings',
      layout: this.skyPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }]
    });
  };

  // Шейдер неба по требованию: на старте — только если небо включено; включили
  // небо на схеме позже — он собирается тогда. Ошибка не убивает движок: небо
  // остаётся серым фоном, значок узла показывает провал.
  Renderer.prototype.ensureSkyShader = async function () {
    if (this.skyPipeline || this.skyBaking) return;
    var self = this, device = this.device;
    this.skyBaking = true;
    var t0 = nowMs();
    this.setBake('sky', 'baking');
    try {
      var code = await GE.loadShader('./shaders/sky.wgsl');
      var skyModule = await GE.shaderModule(device, code, 'sky.wgsl');
      await GE.assertCompiles(skyModule, 'sky.wgsl', true);
      this.skyPipeline = await this.createPipeline({
        label: 'sky',
        layout: 'auto',
        vertex: { module: skyModule, entryPoint: 'vs_main' },
        fragment: { module: skyModule, entryPoint: 'fs_sky', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      });
      this.skyBaking = false;
      this.makeSkyGroup();
      this.setBake('sky', 'ok', nowMs() - t0);
      this.skyKey = -1;      // картинки ещё нет — drawSky перерисует
      this.forceDraw();
    } catch (err) {
      this.skyBaking = false;
      this.skyPipeline = null;
      this.setBake('sky', 'fail', nowMs() - t0);
      console.error('[sky] шейдер не собрался', err);
      GE.gpuFail('shader', err, { soft: true });
    }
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
    // На новую текстуру смотрят и группы сборки кадра, и проход граней (дымка):
    // группы пересобираются разом — со старой текстурой они бы не сгорели.
    this.rebuildGroups();
    return true;
  };

  // Записать значения кадра под размер слоя, который сейчас рисуется, ОДИН раз
  // на команду (все проходы команды читают один и тот же буфер).
  Renderer.prototype.setParams = function (resW, resH) {
    this.params[0] = resW;
    this.params[1] = resH;
    this.params[PARAMS_MASK] = 1;
    this.params[PARAMS_MASK + 1] = 0;
    this.params[PARAMS_MASK + 2] = 0;
    // сколько пикселей кадра приходится на один пиксель экрана: от этого зависит
    // толщина отладочных линий (она задана в пикселях экрана, не кадра)
    this.params[PARAMS_MASK + 3] = this.cssW > 0 ? resW / this.cssW : 1;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.params);
    this.markBuffer('params');
    this.renderW = resW;
    this.renderH = resH;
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
  // Размер кадра, по которому считаются лучи, должен быть уже записан (setParams).
  // Небо выключено (или его шейдер не собрался) — текстура просто заливается
  // ровным серым: по ней и дымка тел, и подложка кадра, так что серый виден везде.
  Renderer.prototype.drawSky = function (encoder) {
    var gray = !this.skyOn || !this.skyPipeline;
    this.stampStage('sky', 0, encoder, null);
    var skyDesc = {
      label: gray ? 'sky (off)' : 'sky',
      colorAttachments: [{
        view: this.skyView,
        clearValue: gray ? SKY_GRAY : CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    };
    var twSky = this.timingWrites('sky');
    if (twSky) skyDesc.timestampWrites = twSky;
    var pass = encoder.beginRenderPass(skyDesc);
    this.stampStage('sky', 0, encoder, pass);
    if (!gray) {
      pass.setPipeline(this.skyPipeline);
      pass.setBindGroup(0, this.bgSky);
      pass.draw(3);
    }
    this.stampStage('sky', 1, encoder, pass);
    pass.end();
    this.stampStage('sky', 1, encoder, null);

    this.skyKey = this.skyKeyNow();
  };

  // Экран без тел: тела выключены — ни граней, ни рёбер, ни маски. Небо (оно
  // в кеше) в полном размере — одним проходом.
  Renderer.prototype.renderSkyOnly = function () {
    this.ensureTextures();
    this.ensureSky(this.fullW, this.fullH);
    this.setParams(this.fullW, this.fullH);
    var encoder = this.device.createCommandEncoder({ label: 'sky frame' });
    this.timingBegin(encoder);
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder);
    this.presentSky(encoder);
    this.submit(encoder);
  };

  Renderer.prototype.presentSky = function (encoder) {
    this.shown = 'sky';
    this.screenSet = 'sky';
    this.presentView(encoder);          // выбранная текстура показывается и здесь
    if (this.viewId) return;
    this.drawScreen(encoder, this.presentSkyPipeline, this.bgPresentDyn);
  };

  // ---- проход граней (shaders/scene.wgsl) ----------------------------------

  // Один пайплайн без вариантов: каркасы (в том числе сфер) перенесены в проход
  // рёбер. Собирается по требованию: если грани выключены на схеме, его никто
  // не попросит и шейдер не компилируется, пока грани не включат.
  Renderer.prototype.addScenePipe = function () {
    if (this.scenePipe || this.sceneFailed || this.sceneBaking) return;
    var self = this;
    var device = this.device;
    this.sceneBaking = true;
    var t0 = nowMs();
    this.setBake('scene', 'baking');
    (async function () {
      try {
        var code = await GE.loadShader(self.sceneUrl, {});
        var module = await GE.shaderModule(device, code, 'scene.wgsl');
        await GE.assertCompiles(module, 'scene.wgsl', true);

        // две цели: rgb — цвет поверхности (предумноженный на маску), a — маска неба,
        // и r32float — расстояние до поверхности для прохода рёбер
        var pipe = await self.createPipeline({
          label: 'scene',
          layout: self.sceneLayout,
          vertex: { module: module, entryPoint: 'vs_main' },
          fragment: {
            module: module, entryPoint: 'fs_main',
            targets: [{ format: self.format }, { format: self.distFormat }]
          },
          primitive: { topology: 'triangle-list' }
        });
        self.scenePipe = pipe;
        self.sceneBaking = false;
        self.setBake('scene', 'ok', nowMs() - t0);
        self.forceDraw();            // пайплайн готов позже кадра — перерисовать
      } catch (err) {
        self.sceneBaking = false;
        self.sceneFailed = true;
        self.setBake('scene', 'fail', nowMs() - t0);
        console.error('[scene] шейдер не собрался', err);
        GE.gpuFail('shader', err, { soft: true });
      }
    })();
  };

  // Включили грани (или рёбра) после отказа — пробуем собрать заново.
  Renderer.prototype.retryScene = function () {
    if (this.sceneFailed) {
      this.sceneFailed = false;
      this.scenePipe = null;
      this.setBake('scene', 'idle');
    }
    if (this.scenePipe) this.setBake('scene', 'ok', this.bake.scene.ms);
    var wparts = WIRE_PARTS.concat(['merge']);
    for (var wi = 0; wi < wparts.length; wi++) {
      var which = wparts[wi];
      var bake = WIRE_BAKE[which];
      if (this.wireFailed[which]) {
        this.wireFailed[which] = false;
        this.wirePipe[which] = null;
        this.setBake(bake, 'idle');
      }
      if (this.wirePipe[which]) this.setBake(bake, 'ok', this.bake[bake].ms);
    }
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

  // Готовый шейдер граней для текущих галочек. Точного варианта больше нет —
  // один пайплайн; пока он печётся, кадр собирается без граней (небо + рёбра).
  Renderer.prototype.pipelineFor = function () {
    if (this.scenePipe) return this.scenePipe;
    if (!this.sceneFailed) this.addScenePipe();
    return null;
  };

  // ---- проходы рёбер (shaders/wire_*.wgsl) --------------------------------

  // Один пайплайн на компонент (round / poly / box) и один на сборку (merge),
  // без вариантов: какие группы линий включены, решается на кадр (counts.w и биты
  // прохода в counts.w). Собирается по требованию — выключенный компонент не
  // компилируется вовсе, а включённый после отказа пробует ещё раз через retryScene.
  Renderer.prototype.addWirePass = function (which) {
    if (this.wirePipe[which] || this.wireFailed[which] || this.wireBaking[which]) return;
    var self = this;
    var device = this.device;
    var bake = WIRE_BAKE[which];
    var name = 'wire_' + which + '.wgsl';
    this.wireBaking[which] = true;
    var t0 = nowMs();
    self.setBake(bake, 'baking');
    GE.loadShader(WIRE_URLS[which], {}).then(function (code) {
      return GE.shaderModule(device, code, name);
    }).then(function (module) {
      return GE.assertCompiles(module, name, true).then(function () { return module; });
    }).then(function (module) {
      return self.createPipeline({
        label: 'wire ' + which,
        layout: which === 'merge' ? self.wireMergeLayout : self.wireLayout,
        vertex: { module: module, entryPoint: 'vs_main' },
        fragment: {
          module: module, entryPoint: 'fs_main',
          // свой кадр (цвет×покрытие, маска неба) и свой z-буфер (расстояния r32float)
          targets: [{ format: self.format }, { format: self.distFormat }]
        },
        primitive: { topology: 'triangle-list' }
      });
    }).then(function (pipe) {
      self.wirePipe[which] = pipe;
      self.wireBaking[which] = false;
      self.setBake(bake, 'ok', nowMs() - t0);
      self.forceDraw();            // пайплайн готов позже кадра — перерисовать
    }).catch(function (err) {
      self.wireBaking[which] = false;
      self.wireFailed[which] = true;
      self.setBake(bake, 'fail', nowMs() - t0);
      console.error('[wire ' + which + '] шейдер не собрался', err);
      GE.gpuFail('shader', err, { soft: true });
    });
  };

  // Группа привязок компонента рёбер: буферы сцены + буфер расстояний нужного размера.
  Renderer.prototype.createWireGroup = function (view) {
    if (!this.wireBGL || !this.uniformBuffer || !view) return null;
    return this.device.createBindGroup({
      label: 'wire bindings',
      layout: this.wireBGL,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.modelsBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 8, resource: view }
      ]
    });
  };

  // Группа сборки рёбер: шесть текстур трёх компонентов нужного набора (dyn/full).
  Renderer.prototype.createWireMergeGroup = function (set) {
    if (!this.wireMergeBGL || !this.viewRoundDyn) return null;
    var suf = set === 'full' ? 'Full' : 'Dyn';
    return this.device.createBindGroup({
      label: 'wire merge bindings',
      layout: this.wireMergeBGL,
      entries: [
        { binding: 0, resource: this['viewRound' + suf] },
        { binding: 1, resource: this['viewRoundZ' + suf] },
        { binding: 2, resource: this['viewPoly' + suf] },
        { binding: 3, resource: this['viewPolyZ' + suf] },
        { binding: 4, resource: this['viewBox' + suf] },
        { binding: 5, resource: this['viewBoxZ' + suf] }
      ]
    });
  };

  // Группы по размеру набора: кадр движения и полный кадр. Компоненты читают
  // z-буфер граней того же размера, в который пишут; сборка — текстуры компонентов.
  Renderer.prototype.refreshWireGroups = function () {
    for (var i = 0; i < WIRE_PARTS.length; i++) {
      var which = WIRE_PARTS[i];
      this.wireCompGroupDyn[which] = this.createWireGroup(this.viewTDyn);
      this.wireCompGroupFull[which] = this.createWireGroup(this.viewTFull);
    }
    this.wireMergeGroupDyn = this.createWireMergeGroup('dyn');
    this.wireMergeGroupFull = this.createWireMergeGroup('full');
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
        { binding: 3, resource: { buffer: this.modelsBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 8, resource: this.skyView },
        { binding: 9, resource: this.sampler }
      ]
    });
  };

  // Перед перезапуском: отпустить текстуры и ссылки. Само устройство гасит app.js —
  // оно владеет всем, что здесь нарисовано.
  Renderer.prototype.dispose = function () {
    var tex = [this.texDyn, this.texTDyn, this.texWireDyn, this.texTWireDyn,
      this.texFull, this.texTFull, this.texWireFull, this.texTWireFull];
    for (var i = 0; i < tex.length; i++) {
      try { if (tex[i]) tex[i].destroy(); } catch (e) {}
    }
    this.texDyn = null; this.viewDyn = null;
    this.texTDyn = null; this.viewTDyn = null;
    this.texWireDyn = null; this.viewWireDyn = null;
    this.texTWireDyn = null; this.viewTWireDyn = null;
    this.texFull = null; this.viewFull = null;
    this.texTFull = null; this.viewTFull = null;
    this.texWireFull = null; this.viewWireFull = null;
    this.texTWireFull = null; this.viewTWireFull = null;
    // текстуры рёбер: компоненты (round/poly/box) и итоговый слой одинаково —
    // цвет+маска и расстояния, кадр движения и полный
    var extra = [];
    for (var wc = 0; wc < WIRE_PARTS.length; wc++) {
      var capd = WIRE_CAP[WIRE_PARTS[wc]];
      extra.push(this['tex' + capd + 'Dyn'], this['tex' + capd + 'ZDyn'],
        this['tex' + capd + 'Full'], this['tex' + capd + 'ZFull']);
    }
    for (var we = 0; we < extra.length; we++) {
      try { if (extra[we]) extra[we].destroy(); } catch (e) {}
    }
    for (var wv = 0; wv < WIRE_PARTS.length; wv++) {
      var capv = WIRE_CAP[WIRE_PARTS[wv]];
      this['tex' + capv + 'Dyn'] = null; this['view' + capv + 'Dyn'] = null;
      this['tex' + capv + 'ZDyn'] = null; this['view' + capv + 'ZDyn'] = null;
      this['tex' + capv + 'Full'] = null; this['view' + capv + 'Full'] = null;
      this['tex' + capv + 'ZFull'] = null; this['view' + capv + 'ZFull'] = null;
    }
    if (this.pvBuf) { try { this.pvBuf.destroy(); } catch (e) {} }
    this.pvBuf = null; this.pvSize = 0;
    if (this.skyTex) { try { this.skyTex.destroy(); } catch (e) {} }
    this.skyTex = null; this.skyView = null; this.bgSky = null;
    this.bgPresentDyn = null; this.bgPresentFull = null;
    this.scenePipe = null; this.sceneFailed = false; this.sceneBaking = false;
    this.blitPipeline = null; this.copyDepthPipeline = null;
    this.presentPipeline = null; this.presentSkyPipeline = null;
    this.viewDepthPipeline = null; this.skyPipeline = null; this.skyBaking = false;
    this.timing = null;
    this.wirePipe = {}; this.wireFailed = {}; this.wireBaking = {};
    this.wireCompGroupDyn = {}; this.wireCompGroupFull = {};
    this.wireMergeGroupDyn = null; this.wireMergeGroupFull = null;
    this.bake = { sky: { state: 'idle', ms: 0 }, scene: { state: 'idle', ms: 0 },
                  wireRound: { state: 'idle', ms: 0 }, wirePoly: { state: 'idle', ms: 0 },
                  wireBox: { state: 'idle', ms: 0 }, wireMerge: { state: 'idle', ms: 0 } };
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

  // Время стадий на GPU: метки времени вокруг каждого прохода (sky, scene, wire,
  // present) плюс, где доступно, начало и конец всей команды. Способ зависит от
  // браузера: новые умеют writeTimestamp на кодировщике, часть старых — только
  // внутри прохода (и только с экспериментальной фичей), а обычный браузер даёт
  // стандартное поле timestampWrites в описании прохода. Нет ни одного —
  // инструмент показывает «—».
  //
  // Раскладка запросов: 0 — начало команды, 1 — конец команды, дальше по два
  // на стадию (2 + i*2, 2 + i*2 + 1) в порядке TIMING_STAGES.
  Renderer.prototype.initTiming = function () {
    var device = this.device;
    if (!device.features || !device.features.has('timestamp-query')) return;

    var mode = null;
    if (typeof GPUCommandEncoder.prototype.writeTimestamp === 'function') {
      mode = 'encoder';
    } else if (typeof GPURenderPassEncoder.prototype.writeTimestamp === 'function' &&
               device.features.has('chromium-experimental-timestamp-query-inside-passes')) {
      mode = 'pass';
    } else {
      mode = 'descriptor';   // стандартное timestampWrites у render pass
    }

    var slots = 2 + TIMING_STAGES.length * 2;
    var bytes = slots * 8;      // один timestamp = u64, наносекунды
    this.timing = {
      mode: mode,
      set: device.createQuerySet({ type: 'timestamp', count: slots }),
      slots: slots,
      bytes: bytes,
      resolve: device.createBuffer({
        label: 'timestamps (resolve)',
        size: bytes,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      }),
      read: device.createBuffer({
        label: 'timestamps (read)',
        size: bytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      }),
      busy: false,
      ms: null,
      stages: null,      // { sky:{ms,share}, scene:…, wireRound:…, wireMerge:…, present:… } последнего чтения
      used: {},          // какие стадии писали метки в текущей команде
      readUsed: {},      // флаги стадий именно той команды, что сейчас читается
      tick: 0
    };
  };

  // начало команды: сброс флагов стадий и метка начала (в режиме 'encoder')
  Renderer.prototype.timingBegin = function (encoder) {
    var t = this.timing;
    if (!t) return;
    t.used = {};
    if (t.mode === 'encoder' && encoder && encoder.writeTimestamp) {
      encoder.writeTimestamp(t.set, 0);
    }
  };

  // метка стадии (which — имя из TIMING_STAGES): вызывается дважды на границу.
  // В режиме 'encoder' пишем на кодировщике ДО beginRenderPass / ПОСЛЕ end,
  // в режиме 'pass' — внутри прохода после begin / перед end; лишний вызов в
  // чужом режиме ничего не делает. В режиме 'descriptor' метки ставит сам проход
  // через timestampWrites (см. timingWrites), а сюда мы приходим только за used.
  Renderer.prototype.stampStage = function (which, end, encoder, pass) {
    var t = this.timing;
    if (!t) return;
    var i = TIMING_STAGES.indexOf(which);
    if (i < 0) return;
    var idx = 2 + i * 2 + (end ? 1 : 0);
    if (t.mode === 'encoder') {
      if (!pass && encoder && encoder.writeTimestamp) encoder.writeTimestamp(t.set, idx);
    } else if (t.mode === 'pass') {
      if (pass && pass.writeTimestamp) pass.writeTimestamp(t.set, idx);
    }
    if (!end) t.used[which] = true;
  };

  // timestampWrites для описания прохода (режим 'descriptor') или null
  Renderer.prototype.timingWrites = function (which) {
    var t = this.timing;
    if (!t || t.mode !== 'descriptor') return null;
    var i = TIMING_STAGES.indexOf(which);
    if (i < 0) return null;
    return {
      querySet: t.set,
      beginningOfPassWriteIndex: 2 + i * 2,
      endOfPassWriteIndex: 2 + i * 2 + 1
    };
  };

  // последнее измеренное время кадра на GPU, мс (null — измерения нет)
  Renderer.prototype.gpuMs = function () {
    return this.timing ? this.timing.ms : null;
  };

  // время по стадиям последнего измерения: { sky:{ms,share}, scene:… } или null
  Renderer.prototype.gpuStages = function () {
    return this.timing && this.timing.stages ? this.timing.stages : null;
  };

  Renderer.prototype.readTiming = function () {
    var t = this.timing;
    if (!t || t.busy) return;
    // Читаем не каждый кадр: mapAsync — запрос к драйверу, в кадре может стоить
    // заметного стопора. Каждого второго кадра хватает, проценты все равно сглаживаются.
    t.busy = true;

    t.read.mapAsync(GPUMapMode.READ).then(function () {
      var view = new BigUint64Array(t.read.getMappedRange().slice(0));
      t.read.unmap();
      var used = t.readUsed || {};
      var stages = {};
      var sum = 0;
      for (var i = 0; i < TIMING_STAGES.length; i++) {
        var id = TIMING_STAGES[i];
        if (!used[id]) continue;
        var a = view[2 + i * 2], b = view[2 + i * 2 + 1];
        var ms = b > a ? Number(b - a) / 1e6 : 0;
        if (!isFinite(ms) || ms < 0) ms = 0;
        stages[id] = ms;
        sum += ms;
      }
      // знаменатель — вся команда от начала до конца (включая копии-подложки),
      // а если крайние метки не писались (режим 'pass') — сумма стадий
      var frameMs = sum;
      if (view[1] > view[0]) {
        var fns = Number(view[1] - view[0]);
        if (isFinite(fns) && fns > 0) frameMs = fns / 1e6;
      }
      t.ms = frameMs > 0 ? frameMs : null;
      var out = {};
      for (var k in stages) {
        out[k] = { ms: stages[k], share: frameMs > 0 ? stages[k] / frameMs * 100 : 0 };
      }
      t.stages = out;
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

  // текстуры кадров: пересоздаются, только когда действительно поменялся размер.
  // На слой — пара текстур (цвет+маска неба и расстояния); у рёбер та же пара есть
  // у каждого компонента (round/poly/box) и у итогового слоя (merge).
  Renderer.prototype.ensureTextures = function () {
    var d = this.device, f = this.format;

    var dynNew = !this.texDyn || this.texDyn.width !== this.dynW || this.texDyn.height !== this.dynH;
    var fullNew = !this.texFull || this.texFull.width !== this.fullW || this.texFull.height !== this.fullH;

    if (dynNew) {
      var oldD = [this.texDyn, this.texTDyn, this.texWireDyn, this.texTWireDyn];
      for (var a = 0; a < oldD.length; a++) { try { if (oldD[a]) oldD[a].destroy(); } catch (e) {} }
      for (var wa = 0; wa < WIRE_PARTS.length; wa++) {
        var capa = WIRE_CAP[WIRE_PARTS[wa]];
        var oldA = [this['tex' + capa + 'Dyn'], this['tex' + capa + 'ZDyn']];
        for (var ab = 0; ab < oldA.length; ab++) { try { if (oldA[ab]) oldA[ab].destroy(); } catch (e) {} }
      }
      this.texDyn = tex(d, 'faces (dynamic): colour + mask', this.dynW, this.dynH, f);
      this.viewDyn = this.texDyn.createView();
      this.texTDyn = tex(d, 'faces (dynamic): distances', this.dynW, this.dynH, this.distFormat);
      this.viewTDyn = this.texTDyn.createView();
      this.texWireDyn = tex(d, 'edges (dynamic): colour + mask', this.dynW, this.dynH, f);
      this.viewWireDyn = this.texWireDyn.createView();
      this.texTWireDyn = tex(d, 'edges (dynamic): distances', this.dynW, this.dynH, this.distFormat);
      this.viewTWireDyn = this.texTWireDyn.createView();
      for (var wi = 0; wi < WIRE_PARTS.length; wi++) {
        var parti = WIRE_PARTS[wi];
        var capi = WIRE_CAP[parti];
        this['tex' + capi + 'Dyn'] = tex(d, 'wire ' + parti + ' (dynamic): colour + mask', this.dynW, this.dynH, f);
        this['view' + capi + 'Dyn'] = this['tex' + capi + 'Dyn'].createView();
        this['tex' + capi + 'ZDyn'] = tex(d, 'wire ' + parti + ' (dynamic): distances', this.dynW, this.dynH, this.distFormat);
        this['view' + capi + 'ZDyn'] = this['tex' + capi + 'ZDyn'].createView();
      }
    }

    if (fullNew) {
      var oldF = [this.texFull, this.texTFull, this.texWireFull, this.texTWireFull];
      for (var b = 0; b < oldF.length; b++) { try { if (oldF[b]) oldF[b].destroy(); } catch (e) {} }
      for (var wb = 0; wb < WIRE_PARTS.length; wb++) {
        var capb = WIRE_CAP[WIRE_PARTS[wb]];
        var oldB = [this['tex' + capb + 'Full'], this['tex' + capb + 'ZFull']];
        for (var bb = 0; bb < oldB.length; bb++) { try { if (oldB[bb]) oldB[bb].destroy(); } catch (e) {} }
      }
      this.texFull = tex(d, 'faces (full): colour + mask', this.fullW, this.fullH, f);
      this.viewFull = this.texFull.createView();
      this.texTFull = tex(d, 'faces (full): distances', this.fullW, this.fullH, this.distFormat);
      this.viewTFull = this.texTFull.createView();
      this.texWireFull = tex(d, 'edges (full): colour + mask', this.fullW, this.fullH, f);
      this.viewWireFull = this.texWireFull.createView();
      this.texTWireFull = tex(d, 'edges (full): distances', this.fullW, this.fullH, this.distFormat);
      this.viewTWireFull = this.texTWireFull.createView();
      for (var wf = 0; wf < WIRE_PARTS.length; wf++) {
        var partf = WIRE_PARTS[wf];
        var capf = WIRE_CAP[partf];
        this['tex' + capf + 'Full'] = tex(d, 'wire ' + partf + ' (full): colour + mask', this.fullW, this.fullH, f);
        this['view' + capf + 'Full'] = this['tex' + capf + 'Full'].createView();
        this['tex' + capf + 'ZFull'] = tex(d, 'wire ' + partf + ' (full): distances', this.fullW, this.fullH, this.distFormat);
        this['view' + capf + 'ZFull'] = this['tex' + capf + 'ZFull'].createView();
      }
    }

    // небо живёт в своей текстуре (см. render / renderFill): его размер зависит
    // от того, что сейчас рисуется — кадр движения или полный кадр
    if (dynNew || fullNew) this.rebuildGroups();
  };

  Renderer.prototype.rebuildGroups = function () {
    // Первые кадры жизни: полотно уже размечено, а пайплайны ещё собираются
    // (init — это await). Без этой проверки смена сцены в этот момент валила кадр
    // на getBindGroupLayout у пустого пайплайна. Вернёмся сюда сами: как только
    // пайплайны есть, размер полотна ещё раз попросит сборку — init кончает uploadAll.
    if (!this.blitPipeline || !this.presentPipeline) return;
    // текстуры кадров ещё не созданы (первый кадр жизни, resize не дошёл) —
    // тогда привязывать нечего и незачем: ensureTextures позовёт нас снова
    if (!this.viewDyn || !this.viewFull || !this.viewWireDyn || !this.viewWireFull) return;
    if (!this.sampler || !this.uniformBuffer || !this.viewBuffer || !this.skyView) return;
    var d = this.device;
    var self = this;

    // Сборка кадра: на каждый набор (малый/полный) своя группа — цвет граней,
    // их z-буфер, цвет рёбер, их z-буфер, небо, значения кадра и параметры показа.
    function presentGroup(fv, fzv, wv, wzv) {
      return d.createBindGroup({
        label: 'present',
        layout: self.presentBGL,
        entries: [
          { binding: 0, resource: fv },
          { binding: 1, resource: self.sampler },
          { binding: 2, resource: self.skyView },
          { binding: 3, resource: { buffer: self.uniformBuffer } },
          { binding: 4, resource: fzv },
          { binding: 5, resource: wv },
          { binding: 6, resource: wzv },
          { binding: 7, resource: { buffer: self.viewBuffer } }
        ]
      });
    }
    this.bgPresentDyn = presentGroup(this.viewDyn, this.viewTDyn, this.viewWireDyn, this.viewTWireDyn);
    this.bgPresentFull = presentGroup(this.viewFull, this.viewTFull, this.viewWireFull, this.viewTWireFull);

    // привязки прохода граней: в них входит картинка неба (дымка)
    var sceneGroup = this.createSceneGroup();
    if (sceneGroup) this.bindGroup = sceneGroup;
    // привязки проходов рёбер: z-буфер граней у компонентов, текстуры компонентов у сборки
    this.refreshWireGroups();
  };

  // кадр обязательно нарисовать, даже если числа те же: сменился размер полотна
  // или вернулись на вкладку — содержимое экрана могло пропасть
  Renderer.prototype.forceDraw = function () {
    this.forced = true;
  };

  // ---- модели ----------------------------------------------------------------

  // Пересобрать группу привязок прохода тел: буфер может быть новым (вырос буфер моделей).
  // Группа одна на все варианты — раскладка у них общая (sceneBGL).
  Renderer.prototype.rebuildBindGroups = function () {
    if (!this.sceneBGL) return;
    var g = this.createSceneGroup();
    if (g) this.bindGroup = g;
    // группа линий держит тот же буфер моделей — он мог вырасти
    if (this.viewTDyn) this.refreshWireGroups();
  };

  // буфер моделей растёт по мере надобности: пустой он никому не нужен
  Renderer.prototype.ensureModelsBuffer = function (bytes) {
    if (this.modelsBufferBytes >= bytes) return true;
    var cap = this.modelsBufferBytes;
    while (cap < bytes) cap *= 2;
    var limit = MODELS_BYTES_MAX;
    var devLimit = this.device.limits && this.device.limits.maxStorageBufferBindingSize;
    if (devLimit && devLimit < limit) limit = devLimit;
    if (cap > limit) cap = limit;
    if (cap < bytes) return false;              // модель не помещается в буфер
    var buf = this.device.createBuffer({
      label: 'models (storage)',
      size: cap,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    var old = this.modelsBuffer;
    this.modelsBuffer = buf;
    this.modelsBufferBytes = cap;
    this.modelUploaded = -1;                    // новый буфер — содержимое заново
    this.rebuildBindGroups();
    if (old) old.destroy();
    return true;
  };

  // Разместить модель в общем буфере: модель получает свой id (0..254), свой
  // непрерывный блок данных (вершины, индексы, узлы BVH) и заголовок по id.
  // Копируется один раз: экземпляры на сцене, смена сцены и поворот меняют только
  // поля примитива, а не содержимое буфера. Возвращает id или 255 — «модели нет».
  Renderer.prototype.modelSlot = function (res) {
    if (!res || !res.vertsData || !res.trisData || !res.nodesData) return 255;
    var have = this.modelSlots[res.uid];
    if (have != null) return have;
    if (this.modelNextId >= MAX_MODELS) return 255;

    var vVec = res.verts * 2;
    var tVec = res.tris;
    var nVec = res.nodes * 2;
    var vBase = this.modelVec4;
    var triBase = vBase + vVec;
    var nodeBase = triBase + tVec;
    var need = nodeBase + nVec;
    var needWords = need * 4;
    if (need * 16 > MODELS_BYTES_MAX) return 255;
    if (this.modelData.length < needWords) {
      var maxWords = Math.floor(MODELS_BYTES_MAX / 4);
      var cap = Math.max(needWords, 1 << 16);
      cap = Math.min(maxWords, Math.ceil(cap / 16384) * 16384);
      var next = new Uint32Array(cap);
      if (this.modelVec4 > 0) next.set(this.modelData.subarray(0, this.modelVec4 * 4));
      this.modelData = next;
    }
    if (!this.ensureModelsBuffer(need * 16)) return 255;

    var id = this.modelNextId;
    var hw = id * MODEL_HEADER_WORDS;
    this.modelData[hw] = vBase;
    this.modelData[hw + 1] = res.verts;
    this.modelData[hw + 2] = triBase;
    this.modelData[hw + 3] = res.tris;
    this.modelData[hw + 4] = nodeBase;
    this.modelData[hw + 5] = res.nodes;
    this.modelData[hw + 6] = 0;                  // корневой узел BVH
    this.modelData[hw + 7] = 0;                  // флаги — запас
    this.modelData.set(res.vertsData, vBase * 4);
    this.modelData.set(res.trisData, triBase * 4);
    this.modelData.set(res.nodesData, nodeBase * 4);
    this.modelVec4 = need;
    this.modelSlots[res.uid] = id;
    this.modelNextId = id + 1;
    this.modelCount = id + 1;
    this.modelVersion += 1;
    return id;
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
    } else if (obj.kind === 'model') {
      type = 5;                                   // рёбра модели (и отладочная сетка BVH)
      // w1 = (номер примитива, начало узла в мире): каркас живёт в мировых числах,
      // а смещения экземпляра в примитиве — от начала своего узла (см. modelWire)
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
      this.modelVersion !== this.lastModelVersion || this.wireCount !== this.lastWireCount ||
      this.nodeCount !== this.lastNodeCount ||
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
    this.lastModelVersion = this.modelVersion;
    this.lastWireCount = this.wireCount;
    this.lastNodeCount = this.nodeCount;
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
    this.markBuffer('params');
    if (this.primCount > 0) {
      queue.writeBuffer(this.primBuffer, 0, this.primData, 0, this.primCount * PRIM_FLOATS);
      this.markBuffer('prim');
    }
    if (this.csgCount > 0) {
      queue.writeBuffer(this.csgBuffer, 0, this.csgData, 0, this.csgCount * 2);
      this.markBuffer('csg');
    }
    // модели пересылаются только когда появились или выросли — не каждый кадр
    if (this.modelVec4 > MODEL_DATA_BASE && this.modelUploaded !== this.modelVersion) {
      queue.writeBuffer(this.modelsBuffer, 0, this.modelData, 0, this.modelVec4 * 4);
      this.modelUploaded = this.modelVersion;
      this.markBuffer('models');
    }
    // каркасы: маленькие, но меняются вместе со сценой (поворот, толщина, цвет)
    if (this.wireCount > 0) {
      queue.writeBuffer(this.wireBuffer, 0, this.wireData, 0, this.wireCount * WIRE_FLOATS);
      this.markBuffer('wires');
    }
    // дерево коробок: считается из тех же чисел, что и примитивы, но меняется только
    // при пересборке. На 37 тыс. узлов это 2.4 МБ на кадр — при 60 кадрах почти
    // 150 МБ/с записи впустую, а на телефоне это заметная доля CPU-времени кадра.
    // Поэтому дерево едет на GPU тогда же, когда пересобирается (treeBuilds).
    if (this.nodeCount > 0 && this.treeUploaded !== this.treeBuilds) {
      queue.writeBuffer(this.nodeBuffer, 0, this.nodeMinMax, 0, this.nodeCount * 8);
      queue.writeBuffer(this.nodeAuxBuffer, 0, this.nodeAux, 0, this.nodeCount * 8);
      this.treeUploaded = this.treeBuilds;
      this.markBuffer('nodes');
      this.markBuffer('nodeAux');
    }
  };

  // сколько байт ушло на GPU: примитивы, CSG-программа, модели (те — разом, при загрузке)
  Renderer.prototype.primBytes = function () {
    return this.primCount * PRIM_FLOATS * 4 + this.csgCount * 2 * 4 +
      this.wireCount * WIRE_FLOATS * 4 + this.nodeCount * NODE_FLOATS * 4 +
      (this.modelVec4 > 0 ? this.modelVec4 * 16 : 0);
  };

  // ---- проходы ------------------------------------------------------------

  // Проход граней (shaders/scene.wgsl) в заданные цели. resW/resH — размер слоя,
  // по которому считаются лучи (кадр движения или полный). clear — чистить ли цели
  // (первый кадр / первая плитка); scissor — прямоугольник плитки [x, y, w, h] или null.
  // Пока шейдер печётся (pipelineFor → null), проход всё равно идёт: он чистит
  // цели, а сборка кадра остаётся без граней (небо + рёбра) до готовности.
  Renderer.prototype.drawScene = function (encoder, view, tView, resW, resH, clear, scissor) {
    if (!this.facesOn) return;
    var pipe = this.pipelineFor();    // просит собрать шейдер, если его ещё нет

    this.stampStage('scene', 0, encoder, null);
    var sceneDesc = {
      label: clear ? 'scene' : 'scene (tile)',
      colorAttachments: [
        {
          view: view,
          clearValue: FACE_CLEAR,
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
    };
    var twScene = this.timingWrites('scene');
    if (twScene) sceneDesc.timestampWrites = twScene;
    var pass = encoder.beginRenderPass(sceneDesc);
    this.stampStage('scene', 0, encoder, pass);
    if (scissor) pass.setScissorRect(scissor[0], scissor[1], scissor[2], scissor[3]);
    if (pipe && this.bindGroup) {
      pass.setPipeline(pipe);
      pass.setBindGroup(0, this.bindGroup);
      pass.draw(3);
    }
    this.stampStage('scene', 1, encoder, pass);
    pass.end();
    this.stampStage('scene', 1, encoder, null);
  };

  // Проход одного компонента рёбер (shaders/wire_round.wgsl, wire_poly.wgsl,
  // wire_box.wgsl) в СВОИ текстуры: свой кадр и свой z-буфер, читает z-буфер граней
  // того же размера. set — 'dyn' | 'full'; scissor — плитка полного кадра (тогда
  // цели не чистятся: плитка ложится на подложку). Выключенный компонент или ещё
  // не собранный пайплайн дают пустые цели (кроме плиток: там остаётся подложка).
  Renderer.prototype.drawWireComp = function (encoder, which, set, scissor) {
    var cap = WIRE_CAP[which];
    var suf = set === 'full' ? 'Full' : 'Dyn';
    var colorView = this['view' + cap + suf];
    var distView = this['view' + cap + 'Z' + suf];
    if (!colorView || !distView) return;
    if (!this.wireCompWanted(which)) {
      if (!scissor) this.clearPair(encoder, colorView, distView, 'wire ' + which + ' (off)');
      return;
    }
    if (!this.wirePipe[which]) {
      this.addWirePass(which);             // собирается — этот кадр без этой компоненты
      if (!scissor) this.clearPair(encoder, colorView, distView, 'wire ' + which + ' (waiting)');
      return;
    }
    var full = set === 'full';
    var groups = full ? this.wireCompGroupFull : this.wireCompGroupDyn;
    var group = groups[which];
    if (!group) { this.refreshWireGroups(); group = groups[which]; }
    if (!group) return;
    var stage = 'wire' + cap;
    this.stampStage(stage, 0, encoder, null);
    var desc = {
      label: scissor ? 'wire ' + which + ' (tile)' : 'wire ' + which,
      colorAttachments: [
        { view: colorView, clearValue: WIRE_CLEAR,
          loadOp: scissor ? 'load' : 'clear', storeOp: 'store' },
        { view: distView, clearValue: { r: -1, g: 0, b: 0, a: 0 },
          loadOp: scissor ? 'load' : 'clear', storeOp: 'store' }
      ]
    };
    var tw = this.timingWrites(stage);
    if (tw) desc.timestampWrites = tw;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage(stage, 0, encoder, pass);
    if (scissor) pass.setScissorRect(scissor[0], scissor[1], scissor[2], scissor[3]);
    pass.setPipeline(this.wirePipe[which]);
    pass.setBindGroup(0, group);
    pass.draw(3);
    this.stampStage(stage, 1, encoder, pass);
    pass.end();
    this.stampStage(stage, 1, encoder, null);
  };

  // Проход рёбер: три компонента (каждый в свои текстуры), затем сборка
  // (shaders/wire_merge.wgsl) — она выбирает компонент с лучшим покрытием и пишет
  // итоговый слой в СВОИ текстуры (wire/wireZ). set — 'dyn' | 'full';
  // scissor — плитка полного кадра (цели не чистятся: плитка ложится на подложку).
  Renderer.prototype.drawWire = function (encoder, set, scissor) {
    if (!this.wantWires()) return;
    var full = set === 'full';
    var colorView = full ? this.viewWireFull : this.viewWireDyn;
    var distView = full ? this.viewTWireFull : this.viewTWireDyn;
    var i;
    for (i = 0; i < WIRE_PARTS.length; i++) {
      this.drawWireComp(encoder, WIRE_PARTS[i], set, scissor);
    }
    if (!this.wirePipe.merge) {
      this.addWirePass('merge');           // собирается — итоговый слой пуст
      if (!scissor) this.clearWire(encoder, colorView, distView);
      return;
    }
    var group = full ? this.wireMergeGroupFull : this.wireMergeGroupDyn;
    if (!group) { this.refreshWireGroups(); group = full ? this.wireMergeGroupFull : this.wireMergeGroupDyn; }
    if (!group) return;
    this.stampStage('wireMerge', 0, encoder, null);
    var desc = {
      label: scissor ? 'wire merge (tile)' : 'wire merge',
      colorAttachments: [
        { view: colorView, clearValue: WIRE_CLEAR,
          loadOp: scissor ? 'load' : 'clear', storeOp: 'store' },
        { view: distView, clearValue: { r: -1, g: 0, b: 0, a: 0 },
          loadOp: scissor ? 'load' : 'clear', storeOp: 'store' }
      ]
    };
    var twMerge = this.timingWrites('wireMerge');
    if (twMerge) desc.timestampWrites = twMerge;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage('wireMerge', 0, encoder, pass);
    if (scissor) pass.setScissorRect(scissor[0], scissor[1], scissor[2], scissor[3]);
    pass.setPipeline(this.wirePipe.merge);
    pass.setBindGroup(0, group);
    pass.draw(3);
    this.stampStage('wireMerge', 1, encoder, pass);
    pass.end();
    this.stampStage('wireMerge', 1, encoder, null);
  };

  // пустые цели слоя (пара «цвет+маска, расстояния»): пока шейдер собирается,
  // после отказа или у выключенного компонента — слой пуст
  Renderer.prototype.clearPair = function (encoder, colorView, distView, label) {
    var pass = encoder.beginRenderPass({
      label: label || 'edges (empty)',
      colorAttachments: [
        { view: colorView, clearValue: WIRE_CLEAR, loadOp: 'clear', storeOp: 'store' },
        { view: distView, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]
    });
    pass.end();
  };

  Renderer.prototype.clearWire = function (encoder, colorView, distView) {
    this.clearPair(encoder, colorView, distView, 'edges (empty)');
  };

  // Нужна ли компонента этого кадра (её запускает js/scene/pack.js своими битами
  // в counts.w: 7 — round, 8 — poly, 9 — box; вид тел — биты 1–4:
  // 1 — каркас примитивов, 2 — коробки дерева, 3 — рёбра сетки, 4 — BVH модели).
  //   round — сферы и тела вращения (бит 1);
  //   poly  — кубы/прямоугольники (бит 1) и рёбра сеток (бит 3);
  //   box   — коробки дерева (бит 2) и сетка BVH модели (бит 4).
  Renderer.prototype.wireCompWanted = function (which) {
    var flags = this.paramsU32[35] | 0;
    if (which === 'round') return (flags & 128) !== 0 && (flags & 2) !== 0;
    if (which === 'poly') return (flags & 256) !== 0 && (flags & 10) !== 0;
    if (which === 'box') return (flags & 512) !== 0 && (flags & 20) !== 0;
    return false;
  };

  // Есть ли что рисовать линиями (ни одна компонента не запущена — проход не идёт)
  Renderer.prototype.wantWires = function () {
    return this.wireCompWanted('round') || this.wireCompWanted('poly') ||
      this.wireCompWanted('box');
  };

  // копия цветной текстуры в другую (подложка полного кадра на паузе)
  Renderer.prototype.copyColor = function (encoder, srcView, dstView) {
    var bg = this.device.createBindGroup({
      label: 'copy colour', layout: this.copyBGL,
      entries: [
        { binding: 0, resource: srcView },
        { binding: 1, resource: this.sampler }
      ]
    });
    var pass = encoder.beginRenderPass({
      label: 'copy colour',
      colorAttachments: [{ view: dstView, clearValue: CLEAR, loadOp: 'clear', storeOp: 'store' }]
    });
    pass.setPipeline(this.blitPipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  };

  // копия буфера расстояний (r32float → r32float, ближайший пиксель)
  Renderer.prototype.copyDepth = function (encoder, srcView, dstView) {
    var bg = this.device.createBindGroup({
      label: 'copy depth', layout: this.copyDepthBGL,
      entries: [{ binding: 4, resource: srcView }]
    });
    var pass = encoder.beginRenderPass({
      label: 'copy depth',
      colorAttachments: [{
        view: dstView, clearValue: { r: -1, g: 0, b: 0, a: 0 },
        loadOp: 'clear', storeOp: 'store'
      }]
    });
    pass.setPipeline(this.copyDepthPipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  };

  // Экран: сборка кадра (или только небо) на полотно страницы.
  Renderer.prototype.drawScreen = function (encoder, pipeline, group) {
    if (!pipeline || !group) return;
    this.stampStage('present', 0, encoder, null);
    var presentDesc = {
      label: 'present',
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: CLEAR,
        loadOp: 'clear',
        storeOp: 'store'
      }]
    };
    var twPresent = this.timingWrites('present');
    if (twPresent) presentDesc.timestampWrites = twPresent;
    var pass = encoder.beginRenderPass(presentDesc);
    this.stampStage('present', 0, encoder, pass);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    this.stampStage('present', 1, encoder, pass);
    pass.end();
    this.stampStage('present', 1, encoder, null);
  };

  // Показ выбранной промежуточной текстуры ВМЕСТО финального кадра (тот же
  // размер и соотношение сторон полотна). Возвращает true, если экран занят показом.
  Renderer.prototype.presentView = function (encoder) {
    if (!this.viewId) return false;
    var list = this.previewSources();
    var src = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === this.viewId) { src = list[i]; break; }
    }
    if (!src || !src.tex) return false;
    var t = this[src.tex];
    if (!t) return false;
    var view = t.createView();
    this.shown = 'view';
    if (src.kind === 'depth') {
      // диапазон логарифмической шкалы — тот же, что у миниатюр последнего чтения
      var rg = this.viewRanges[this.viewId] || [Math.log(0.05), Math.log(200 / 0.05)];
      this.viewParams[0] = rg[0];
      this.viewParams[1] = rg[1];
      this.viewParams[2] = 0;
      this.viewParams[3] = 0;
      this.device.queue.writeBuffer(this.viewBuffer, 0, this.viewParams);
      this.markBuffer('view');
      var bgd = this.device.createBindGroup({
        label: 'view depth', layout: this.viewDepthBGL,
        entries: [
          { binding: 4, resource: view },
          { binding: 7, resource: { buffer: this.viewBuffer } }
        ]
      });
      this.drawScreen(encoder, this.viewDepthPipeline, bgd);
      return true;
    }
    // цветная текстура показывается тем же blit-пайплайном, что и копия
    var bgc = this.device.createBindGroup({
      label: 'view colour', layout: this.copyBGL,
      entries: [
        { binding: 0, resource: view },
        { binding: 1, resource: this.sampler }
      ]
    });
    this.drawScreen(encoder, this.blitPipeline, bgc);
    return true;
  };

  // Выбранная для показа текстура: id из previewSources ('faces', 'facesZ', 'sky', …)
  // или null / 'screen' — вернуть финальный кадр.
  Renderer.prototype.setView = function (id) {
    if (id === 'screen') id = null;
    this.viewId = id || null;
    this.forceDraw();
    return this.viewId;
  };

  // Экран: составной кадр (грани + рёбра + небо) в полотно страницы.
  // which — какой набор слоёв на экране: 'dyn' (кадр движения) или 'full' (пауза).
  Renderer.prototype.present = function (encoder, group, which) {
    this.shown = which || 'dyn';
    this.screenSet = which || 'dyn';
    if (this.presentView(encoder)) return;
    this.drawScreen(encoder, this.presentPipeline, group);
  };

  Renderer.prototype.submit = function (encoder) {
    var t = this.timing;
    if (t) {
      if (t.mode === 'encoder' && encoder.writeTimestamp) encoder.writeTimestamp(t.set, 1);
      encoder.resolveQuerySet(t.set, 0, t.slots, t.resolve, 0);
      // копию в буфер чтения делаем, только когда не идёт предыдущее чтение:
      // mapAsync не любит, когда буфер под ним перезаписывают
      var doRead = !t.busy && ((t.tick = ((t.tick | 0) + 1)) % 2 === 0);
      if (doRead) {
        encoder.copyBufferToBuffer(t.resolve, 0, t.read, 0, t.bytes);
        // флаги стадий запоминаем для этой же команды: пока mapAsync читает буфер,
        // следующие кадры уже обновят t.used, а нам нужны именно его стадии
        t.readUsed = t.used;
      }
      this.markBuffer('service');
      this.device.queue.submit([encoder.finish()]);
      this.frameNo += 1;
      if (doRead) this.readTiming();
      return;
    }
    this.device.queue.submit([encoder.finish()]);
    this.frameNo += 1;
  };

  // кадр движения: грани — в малый набор текстур (свой цвет и свой z-буфер),
  // рёбра — в свой малый набор по z-буферу граней, небо — если устарело,
  // затем сборка слоёв на экран.
  Renderer.prototype.render = function () {
    this.ensureTextures();
    this.ensureSky(this.dynW, this.dynH);   // группы сборки пересоберутся сами, если размер сменился
    this.setParams(this.dynW, this.dynH);   // один раз на команду: все проходы читают одни числа
    var encoder = this.device.createCommandEncoder({ label: 'frame' });
    this.timingBegin(encoder);
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder);
    this.drawScene(encoder, this.viewDyn, this.viewTDyn, this.dynW, this.dynH, true, null);
    this.drawWire(encoder, 'dyn', null);
    this.present(encoder, this.bgPresentDyn, 'dyn');
    this.submit(encoder);
  };

  // Наполнение полного кадра (пауза): полный кадр рисуется ПЛИТКАМИ прямо в полном
  // разрешении — одна плитка за кадр (setScissorRect). Плитки идут по кадру регион
  // за регионом, и текстура копит результат МЕЖДУ КАДРАМИ: к последней плитке кадр
  // собран целиком в полном разрешении, без слияний и без вторых копий.
  // step — число плиток в сторону (1 — весь кадр одним проходом), k — номер плитки.
  Renderer.prototype.renderFill = function (step, k) {
    this.ensureTextures();
    this.ensureSky(this.fullW, this.fullH);
    this.setParams(this.fullW, this.fullH);
    var n = Math.max(1, Math.round(step || 1));
    var encoder = this.device.createCommandEncoder({ label: 'fill' });
    this.timingBegin(encoder);
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder);

    if (n === 1) {
      // весь кадр за один проход — плитки не нужны
      this.drawScene(encoder, this.viewFull, this.viewTFull, this.fullW, this.fullH, true, null);
      this.drawWire(encoder, 'full', null);
      this.present(encoder, this.bgPresentFull, 'full');
      this.submit(encoder);
      return;
    }

    if (k === 0) {
      // подложка: кадр движения растягивается в полные текстуры. Пока плитки
      // дорисовывают кадр, на экране полная (но мягкая) картинка, а не прошлый кадр.
      if (this.facesOn) {
        this.copyColor(encoder, this.viewDyn, this.viewFull);
        this.copyDepth(encoder, this.viewTDyn, this.viewTFull);
      }
      if (this.wantWires()) {
        this.copyColor(encoder, this.viewWireDyn, this.viewWireFull);
        this.copyDepth(encoder, this.viewTWireDyn, this.viewTWireFull);
        for (var wc = 0; wc < WIRE_PARTS.length; wc++) {
          var cap = WIRE_CAP[WIRE_PARTS[wc]];
          this.copyColor(encoder, this['view' + cap + 'Dyn'], this['view' + cap + 'Full']);
          this.copyDepth(encoder, this['view' + cap + 'ZDyn'], this['view' + cap + 'ZFull']);
        }
      }
    }

    var tx = k % n;
    var ty = Math.floor(k / n);
    var x0 = Math.floor(tx * this.fullW / n);
    var x1 = Math.floor((tx + 1) * this.fullW / n);
    var y0 = Math.floor(ty * this.fullH / n);
    var y1 = Math.floor((ty + 1) * this.fullH / n);
    var rect = [x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)];

    this.drawScene(encoder, this.viewFull, this.viewTFull, this.fullW, this.fullH, false, rect);
    this.drawWire(encoder, 'full', rect);
    this.present(encoder, this.bgPresentFull, 'full');
    this.submit(encoder);
  };

  // сколько плиток в сторону: шаг известен заранее — под него ничего не пересоздаётся
  Renderer.prototype.beginFill = function (step) {
    this.fillStep = Math.max(1, Math.round(step || 1));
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
        tex: 'skyTex', kind: 'color', upd: 'ondemand' },
      { id: 'faces', label: 'game-engine.texFaces', fb: 'faces: colour + sky mask (moving frame)', by: 'scene.wgsl',
        tex: 'texDyn', kind: 'color', upd: 'frame' },
      { id: 'facesZ', label: 'game-engine.texFacesZ', fb: 'faces: distance, z-buffer (moving frame)', by: 'scene.wgsl',
        tex: 'texTDyn', kind: 'depth', upd: 'frame' },
      { id: 'wireRound', label: 'game-engine.texWireRound',
        fb: 'curved lines: colour x cover + sky mask (moving frame)', by: 'wire_round.wgsl',
        tex: 'texRoundDyn', kind: 'color', upd: 'frame' },
      { id: 'wireRoundZ', label: 'game-engine.texWireRoundZ',
        fb: 'curved lines: distance, z-buffer (moving frame)', by: 'wire_round.wgsl',
        tex: 'texRoundZDyn', kind: 'depth', upd: 'frame' },
      { id: 'wirePoly', label: 'game-engine.texWirePoly',
        fb: 'polygons: colour x cover + sky mask (moving frame)', by: 'wire_poly.wgsl',
        tex: 'texPolyDyn', kind: 'color', upd: 'frame' },
      { id: 'wirePolyZ', label: 'game-engine.texWirePolyZ',
        fb: 'polygons: distance, z-buffer (moving frame)', by: 'wire_poly.wgsl',
        tex: 'texPolyZDyn', kind: 'depth', upd: 'frame' },
      { id: 'wireBox', label: 'game-engine.texWireBox',
        fb: 'boxes: colour x cover + sky mask (moving frame)', by: 'wire_box.wgsl',
        tex: 'texBoxDyn', kind: 'color', upd: 'frame' },
      { id: 'wireBoxZ', label: 'game-engine.texWireBoxZ',
        fb: 'boxes: distance, z-buffer (moving frame)', by: 'wire_box.wgsl',
        tex: 'texBoxZDyn', kind: 'depth', upd: 'frame' },
      { id: 'wire', label: 'game-engine.texWire', fb: 'edges: colour x cover + sky mask (moving frame)', by: 'wire_merge.wgsl',
        tex: 'texWireDyn', kind: 'color', upd: 'frame' },
      { id: 'wireZ', label: 'game-engine.texWireZ', fb: 'edges: distance, z-buffer (moving frame)', by: 'wire_merge.wgsl',
        tex: 'texTWireDyn', kind: 'depth', upd: 'frame' },
      { id: 'facesFull', label: 'game-engine.texFacesFull', fb: 'faces: colour + sky mask (full frame, pause)', by: 'scene.wgsl',
        tex: 'texFull', kind: 'color', upd: 'tiles' },
      { id: 'facesZFull', label: 'game-engine.texFacesZFull', fb: 'faces: distance, z-buffer (full frame)', by: 'scene.wgsl',
        tex: 'texTFull', kind: 'depth', upd: 'tiles' },
      { id: 'wireRoundFull', label: 'game-engine.texWireRoundFull',
        fb: 'curved lines: colour x cover + sky mask (full frame)', by: 'wire_round.wgsl',
        tex: 'texRoundFull', kind: 'color', upd: 'tiles' },
      { id: 'wireRoundZFull', label: 'game-engine.texWireRoundZFull',
        fb: 'curved lines: distance, z-buffer (full frame)', by: 'wire_round.wgsl',
        tex: 'texRoundZFull', kind: 'depth', upd: 'tiles' },
      { id: 'wirePolyFull', label: 'game-engine.texWirePolyFull',
        fb: 'polygons: colour x cover + sky mask (full frame)', by: 'wire_poly.wgsl',
        tex: 'texPolyFull', kind: 'color', upd: 'tiles' },
      { id: 'wirePolyZFull', label: 'game-engine.texWirePolyZFull',
        fb: 'polygons: distance, z-buffer (full frame)', by: 'wire_poly.wgsl',
        tex: 'texPolyZFull', kind: 'depth', upd: 'tiles' },
      { id: 'wireBoxFull', label: 'game-engine.texWireBoxFull',
        fb: 'boxes: colour x cover + sky mask (full frame)', by: 'wire_box.wgsl',
        tex: 'texBoxFull', kind: 'color', upd: 'tiles' },
      { id: 'wireBoxZFull', label: 'game-engine.texWireBoxZFull',
        fb: 'boxes: distance, z-buffer (full frame)', by: 'wire_box.wgsl',
        tex: 'texBoxZFull', kind: 'depth', upd: 'tiles' },
      { id: 'wireFull', label: 'game-engine.texWireFull', fb: 'edges: colour x cover + sky mask (full frame)', by: 'wire_merge.wgsl',
        tex: 'texWireFull', kind: 'color', upd: 'tiles' },
      { id: 'wireZFull', label: 'game-engine.texWireZFull', fb: 'edges: distance, z-buffer (full frame)', by: 'wire_merge.wgsl',
        tex: 'texTWireFull', kind: 'depth', upd: 'tiles' }
    ];
  };

  // Запомнить, что буфер ушёл на GPU в этом кадре (frame — номер кадра, по
  // умолчанию следующий: запись идёт до submit). prev нужен, чтобы отличить
  // «каждый кадр» (два кадра подряд) от разовой записи.
  Renderer.prototype.markBuffer = function (id, frame) {
    var rec = this.bufWrites[id];
    var f = frame === undefined ? this.frameNo + 1 : frame;
    if (!rec) rec = this.bufWrites[id] = { last: 0, prev: 0, count: 0, at: 0 };
    // несколько записей в одном кадре — это всё равно обновление одного кадра:
    // prev хранит предыдущий кадр, а не вторую запись того же
    if (rec.last !== f) {
      rec.prev = rec.last;
      rec.last = f;
    }
    rec.count += 1;
    rec.at = nowMs();
  };

  // Состояние обновления буфера для схемы: ago — сколько кадров назад писали,
  // every — писали ли два кадра подряд и не прошло ли больше секунды,
  // stale — больше секунды без записи, never — ещё ни разу не писали.
  Renderer.prototype.bufUpdate = function (id) {
    var rec = this.bufWrites[id];
    if (!rec || !rec.count) return { never: true, ago: 0, ms: 0, stale: false, every: false };
    var ago = this.frameNo - rec.last;
    if (ago < 0) ago = 0;
    var ms = nowMs() - rec.at;
    return {
      never: false,
      ago: ago,
      ms: ms,
      stale: ms > 1000,
      every: rec.last === this.frameNo && rec.prev > 0 && rec.prev === rec.last - 1 && ms <= 1000
    };
  };

  // ---- сколько занимает видеопамять -----------------------------------------
  // байт на пиксель по формату: у текстур кадров их немного (цвет и r32float),
  // но таблица держит и форматы, которые понадобятся будущим проходам
  var TEX_BPP = {
    r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1,
    r16float: 2, r16uint: 2, r16sint: 2,
    rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2,
    r32float: 4, r32uint: 4, r32sint: 4,
    rg16float: 4, rg16uint: 4, rg16sint: 4, rg16unorm: 4, rg16snorm: 4,
    rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4,
    bgra8unorm: 4, 'bgra8unorm-srgb': 4,
    rgb10a2unorm: 4, rg11b10ufloat: 4,
    rgba16float: 8, rgba16uint: 8, rgba16sint: 8, rgba16unorm: 8, rgba16snorm: 8,
    rg32float: 8, rg32uint: 8, rg32sint: 8,
    rgba32float: 16, rgba32uint: 16, rgba32sint: 16
  };
  function texBytes(format, w, h) {
    return (w | 0) * (h | 0) * (TEX_BPP[format] || 4);
  }

  // что лежит в буферах GPU: узлы-«буферы» схемы (js/ui/textures.js → NODES).
  // Картинки у них нет — вместо неё список данных (items: ключ перевода и
  // английский запасной текст), а bytes — настоящий размер GPUBuffer. Буфер
  // моделей растёт по мере загрузки, служебный — с чтением миниатюр.
  Renderer.prototype.bufferSources = function () {
    function size(b) { return (b && b.size) ? b.size : 0; }
    var service = (this.timing ? size(this.timing.resolve) + size(this.timing.read) : 0) +
      (this.pvBuf ? size(this.pvBuf) : 0);
    var list = [
      { id: 'prim', buffer: 'primBuffer', bytes: size(this.primBuffer),
        label: 'game-engine.bufPrim', fb: 'primitives · storage',
        role: 'game-engine.bufPrimRole', roleFb: 'binding 1 · read by scene.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufPrim1', fb: 'one primitive = 8 vec4 (128 B)' },
          { key: 'game-engine.bufPrim2', fb: 'kind: sphere, box, cone, cylinder, plane, rect, model' },
          { key: 'game-engine.bufPrim3', fb: 'shape geometry: centre, radius, axes, half-sizes' },
          { key: 'game-engine.bufPrim4', fb: 'colour, face flag, matId · modelId · type' }
        ] },
      { id: 'csg', buffer: 'csgBuffer', bytes: size(this.csgBuffer),
        label: 'game-engine.bufCsg', fb: 'csg · storage',
        role: 'game-engine.bufCsgRole', roleFb: 'binding 2 · read by scene.wgsl',
        items: [
          { key: 'game-engine.bufCsg1', fb: 'flat postfix boolean program' },
          { key: 'game-engine.bufCsg2', fb: 'instruction = 2 u32 (8 B): op and argument' },
          { key: 'game-engine.bufCsg3', fb: 'cap 131072 instructions' }
        ] },
      { id: 'models', buffer: 'modelsBuffer', bytes: size(this.modelsBuffer),
        label: 'game-engine.bufModels', fb: 'models · storage',
        role: 'game-engine.bufModelsRole', roleFb: 'binding 3 · read by scene.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufModels1', fb: 'headers of 255 models: 2 vec4 each' },
          { key: 'game-engine.bufModels2', fb: 'vertices (pos, normal), triangle indices, BVH nodes' },
          { key: 'game-engine.bufModels3', fb: 'grows with loaded models, cap 32 MB' }
        ] },
      { id: 'wires', buffer: 'wireBuffer', bytes: size(this.wireBuffer),
        label: 'game-engine.bufWires', fb: 'wires · storage',
        role: 'game-engine.bufWiresRole', roleFb: 'binding 4 · read by scene.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufWires1', fb: 'debug wireframe overlays: 1024 records × 96 B' },
          { key: 'game-engine.bufWires2', fb: 'kind and width in px, centre and radius' },
          { key: 'game-engine.bufWires3', fb: 'three axes with half-sizes, colour, top radius' }
        ] },
      { id: 'nodes', buffer: 'nodeBuffer', bytes: size(this.nodeBuffer),
        label: 'game-engine.bufNodes', fb: 'tree nodes · storage',
        role: 'game-engine.bufNodesRole', roleFb: 'binding 5 · read by scene.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufNodes1', fb: 'box tree: 2 vec4 per node' },
          { key: 'game-engine.bufNodes2', fb: 'node origin (relative to scene start) + depth' },
          { key: 'game-engine.bufNodes3', fb: 'box size + node kind' }
        ] },
      { id: 'nodeAux', buffer: 'nodeAuxBuffer', bytes: size(this.nodeAuxBuffer),
        label: 'game-engine.bufNodeAux', fb: 'tree aux · storage',
        role: 'game-engine.bufNodeAuxRole', roleFb: 'binding 6 · read by scene.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufNodeAux1', fb: 'children: base and count' },
          { key: 'game-engine.bufNodeAux2', fb: 'CSG program: base and length' },
          { key: 'game-engine.bufNodeAux3', fb: 'objects: base and count, colour u32' }
        ] },
      { id: 'params', buffer: 'uniformBuffer', bytes: size(this.uniformBuffer),
        label: 'game-engine.bufParams', fb: 'params · uniform',
        role: 'game-engine.bufParamsRole', roleFb: 'binding 0 · read by every pass',
        items: [
          { key: 'game-engine.bufParams1', fb: 'camera: position, axes, focus' },
          { key: 'game-engine.bufParams2', fb: 'sun, sky and ambient' },
          { key: 'game-engine.bufParams3', fb: 'counters and pass switches' },
          { key: 'game-engine.bufParams4', fb: 'frame size, time, brightness' }
        ] },
      { id: 'view', buffer: 'viewBuffer', bytes: size(this.viewBuffer),
        label: 'game-engine.bufView', fb: 'view · uniform',
        role: 'game-engine.bufViewRole', roleFb: 'binding 7 · read by blit.wgsl',
        items: [
          { key: 'game-engine.bufView1', fb: 'log scale of the distance view: lmin, lspan' }
        ] },
      { id: 'service', bytes: service,
        label: 'game-engine.bufService', fb: 'service · staging',
        role: 'game-engine.bufServiceRole', roleFb: 'no bindings: timestamps and preview readback',
        items: [
          { key: 'game-engine.bufService1', fb: 'timestamps: 10 marks, resolve + read (80 B each)' },
          { key: 'game-engine.bufService2', fb: 'preview readback (only while this panel is open)' }
        ] }
    ];
    for (var i = 0; i < list.length; i++) list[i].update = this.bufUpdate(list[i].id);
    return list;
  };

  // Занятая видеопамять: все буферы (storage, uniform, служебные) и все текстуры
  // кадров. Сумма размеров — то, что движок держит на GPU (холст окна не считаем:
  // его памятью распоряжается браузер). Возвращает { buffers, textures, bytes }.
  Renderer.prototype.gpuMemory = function () {
    var buffers = this.bufferSources();
    var tb = 0;
    for (var i = 0; i < buffers.length; i++) {
      if (!(buffers[i].bytes >= 0)) buffers[i].bytes = 0;
      tb += buffers[i].bytes;
    }
    var textures = [];
    var tt = 0;
    var list = this.previewSources();
    for (var j = 0; j < list.length; j++) {
      var t = this[list[j].tex];
      if (!t) continue;
      var bytes = texBytes(t.format, t.width, t.height);
      textures.push({ id: list[j].id, bytes: bytes, w: t.width, h: t.height, format: t.format });
      tt += bytes;
    }
    return { buffers: buffers, textures: textures,
      bytes: { buffers: tb, textures: tt, total: tb + tt } };
  };

  // Прочитать все текстуры разом — один забор на кадр.
  // Возвращает { got: { id → образец }, shown, gain } или null (устройство занято).
  // Образец: { id, w, h, pix, src:[w,h], fmt, by, note, empty, allSky } — pix это
  // Uint8ClampedArray RGBA, готовый для ImageData (панель кладёт его в canvas как есть).
  // Для буферов расстояний ещё depth — Float32Array расстояний образца (нужен для
  // сборки образца экрана), а диапазон шкалы складывается в this.viewRanges[id].
  Renderer.prototype.previewAll = async function () {
    var list = this.previewSources();
    var self = this;
    var device = this.device;
    if (!device) return null;

    // уникальные текстуры: копируем каждый буфер один раз
    var texs = [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      s._e = null;
      var t = this[s.tex];
      if (!t) continue;
      var step = Math.max(1, Math.ceil(t.width / PREVIEW_W));
      var bpr = Math.ceil(t.width * 4 / 256) * 256;   // строки выравниваются на 256 Б
      var rows = Math.max(1, Math.ceil(t.height / step));
      var e = { tex: t, w: t.width, h: t.height, step: step, bpr: bpr, rows: rows,
        fmt: t.format, base: 0, bytes: bpr * rows };
      s._e = e;
      texs.push(e);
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
    // буфер чтения миниатюр обновлён (кадр уже отрисован — номер текущий)
    this.markBuffer('service', this.frameNo);

    try {
      await buf.mapAsync(GPUMapMode.READ);
    } catch (err) {
      for (var k = 0; k < list.length; k++) list[k]._e = null;
      return null;          // устройство потеряно или очередь не отвечает — показать нечего
    }

    var raw = new Uint8Array(buf.getMappedRange());
    var rawF32 = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
    var got = {};

    function decode(src) {
      var e = src._e;
      if (!e) return null;
      var w = e.w, h = e.h, step = e.step, bpr = e.bpr;
      var ow = Math.max(1, Math.ceil(w / step));
      var oh = e.rows;
      var base = e.base;
      var pix = new Uint8ClampedArray(ow * oh * 4);
      var note = '', empty = false, allSky = false;
      var mask = null, depth = null;
      var bgra = e.fmt === 'bgra8unorm' || e.fmt === 'bgra8unorm-srgb';

      if (src.kind === 'depth') {
        // Расстояния в метрах. Шкала ЛОГАРИФМИЧЕСКАЯ: лучи до пола дают 3…150 м,
        // и на прямой шкале всё близкое сбивается в один жёлтый — на логарифме
        // соседние поверхности опять разные цвета.
        //   > 0 — есть поверхность (её и красим градиентом),
        //   −1  — проход был, но луч ушёл в небо (серое),
        //   0   — сюда ещё не писали (тёмное, «проход не рисовал»).
        var lo = Infinity, hi = -Infinity, hits = 0, skyHits = 0;
        depth = new Float32Array(ow * oh);
        for (var y0 = 0; y0 < oh; y0++) {
          var frow0 = (base + y0 * bpr) >> 2;
          for (var x0 = 0; x0 < ow; x0++) {
            var v0 = rawF32[frow0 + Math.min(w - 1, x0 * step)];
            depth[y0 * ow + x0] = v0;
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
        var lmin = Math.log(0.05), lspan = Math.log(200 / 0.05);
        if (hits > 0) {
          lmin = Math.log(Math.max(lo, 1e-4));
          var lmax = Math.log(Math.max(hi, lo * 1.0001));
          lspan = (lmax - lmin) || 1;
          note = lo.toFixed(2) + ' … ' + hi.toFixed(1) + ' m';
        }
        this.viewRanges[src.id] = [lmin, lspan];
        for (var y1 = 0; y1 < oh; y1++) {
          for (var x1 = 0; x1 < ow; x1++) {
            var v1 = depth[y1 * ow + x1];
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
              pix[q] = c3; pix[q + 1] = c3; pix[q + 2] = c3; pix[q + 3] = 255;
            } else {
              pix[q] = rr; pix[q + 1] = c1; pix[q + 2] = bb; pix[q + 3] = 255;
            }
          }
        }
        empty = !any;
      }
      return { id: src.id, w: ow, h: oh, pix: pix, src: [w, h], fmt: e.fmt,
        by: src.by || '', note: note, empty: empty, allSky: allSky,
        mask: mask, depth: depth };
    }

    for (var m = 0; m < list.length; m++) {
      var g = decode.call(this, list[m]);
      if (!g) continue;
      got[g.id] = g;
    }

    // Экран: сборка по той же формуле, что в shaders/blit.wgsl → fs_present:
    // грани поверх неба по своей маске, рёбра поверх них — по своему z-буферу
    // против z-буфера граней, мягкий край линии — по её маске. Набор слоёв —
    // тот, что сейчас на экране (кадр движения или полный кадр на паузе).
    var flags = this.paramsU32[35] | 0;
    var through = (flags & 64) !== 0;
    var shown = this.screenSet || 'dyn';
    var skyOnly = shown === 'sky';
    var facesOn = !skyOnly && (flags & 1) !== 0;
    var wireOn = !skyOnly && (((flags & 128) !== 0 && (flags & 2) !== 0) ||
      ((flags & 256) !== 0 && (flags & 10) !== 0) ||
      ((flags & 512) !== 0 && (flags & 20) !== 0));
    var gain = Math.max(this.params[36] || 1, 0.05);
    var fovTan = this.params[40] || 0.7;
    var full = shown === 'full';
    var fKey = full ? 'facesFull' : 'faces';
    var fzKey = full ? 'facesZFull' : 'facesZ';
    var wKey = full ? 'wireFull' : 'wire';
    var wzKey = full ? 'wireZFull' : 'wireZ';
    var gf = facesOn ? got[fKey] : null;
    var gfz = facesOn ? got[fzKey] : null;
    var gw = wireOn ? got[wKey] : null;
    var gwz = wireOn ? got[wzKey] : null;
    var sky = got.sky;
    if (sky) {
      function idxOf(g, u, v) {
        var x = Math.min(g.w - 1, Math.max(0, Math.floor(u * g.w)));
        var y = Math.min(g.h - 1, Math.max(0, Math.floor(v * g.h)));
        return y * g.w + x;
      }
      var base = gf || gw || sky;
      var sw = base.w, sh = base.h;
      var spix = new Uint8ClampedArray(sw * sh * 4);
      var faceK = gfz ? (2.0 * fovTan / Math.max(1, gfz.src[1])) : 0;
      for (var sy = 0; sy < sh; sy++) {
        var v = (sy + 0.5) / sh;
        for (var sx = 0; sx < sw; sx++) {
          var u = (sx + 0.5) / sw;
          var si = idxOf(sky, u, v);
          var sr = sky.pix[si * 4], sg = sky.pix[si * 4 + 1], sb = sky.pix[si * 4 + 2];
          var br = sr, bg = sg, bb2 = sb;
          var fz = -1;
          if (gf && gfz) {
            var fi = idxOf(gf, u, v);
            var fa = gf.mask[fi] / 255;
            fz = gfz.depth[idxOf(gfz, u, v)];
            br = gf.pix[fi * 4] + sr * fa;
            bg = gf.pix[fi * 4 + 1] + sg * fa;
            bb2 = gf.pix[fi * 4 + 2] + sb * fa;
          }
          if (gw && gwz) {
            var wi = idxOf(gw, u, v);
            var wa = gw.mask[wi] / 255;       // маска неба слоя рёбер = 1 − покрытие
            var wz = gwz.depth[idxOf(gwz, u, v)];
            var vis = wz >= 0 && wa < 0.999;
            if (vis && !through && facesOn && fz >= 0) {
              vis = wz <= fz * (1.0 + faceK * 1.5);
            }
            if (vis) {
              // цвет линии уже умножен на покрытие: rgb + фон · маска
              br = gw.pix[wi * 4] + br * wa;
              bg = gw.pix[wi * 4 + 1] + bg * wa;
              bb2 = gw.pix[wi * 4 + 2] + bb2 * wa;
            }
          }
          var fo = (sy * sw + sx) * 4;
          spix[fo] = br * gain;
          spix[fo + 1] = bg * gain;
          spix[fo + 2] = bb2 * gain;
          spix[fo + 3] = 255;
        }
      }
      got.screen = { id: 'screen', w: sw, h: sh, pix: spix,
        src: [base.src[0], base.src[1]],
        fmt: sky.fmt, by: 'blit.wgsl', note: '', empty: false, allSky: false };
    }

    try { buf.unmap(); } catch (err) {}
    for (var u2 = 0; u2 < list.length; u2++) list[u2]._e = null;
    return { got: got, shown: shown, gain: gain };
  };

  GE.PARAMS_FLOATS = PARAMS_FLOATS;
  GE.MAX_CSG = MAX_CSG;
  GE.PRIM_FLOATS = PRIM_FLOATS;
  GE.MODELS_BYTES_MAX = MODELS_BYTES_MAX;
  GE.Renderer = Renderer;
})(window.GE = window.GE || {});
