/* renderer.js — обвязка WebGPU: пайплайн, буфер значений, буфер примитивов, кадр.
   Про сцену ничего не знает: получает числа и массив примитивов — рисует.
   Масштаб кадра и время GPU — настройки рендера, общие для всех сцен.

   Слои кадра живут в своих текстурах (экран между кадрами ничего не помнит):
     грани  — три прохода (шаг 1 разделения):
              gbuf.wgsl   — геометрия: albedo (rgba8unorm), нормаль (rgba16float),
                            расстояние (r32float) — это же z-буфер граней;
              shadow.wgsl — тень: нормаль + расстояние → маска (r8unorm);
              light.wgsl  — свет и дымка: albedo + нормаль + расстояние + тень +
                            небо → faces (texDyn: цвет+маска неба);
     рёбра  — проход разделён на три компонента (shaders/wire_round.wgsl,
              wire_poly.wgsl, wire_box.wgsl) и сборку (wire_merge.wgsl):
              у каждого компонента свои текстуры (texRoundDyn/texPolyDyn/texBoxDyn
              и их z-буферы), сборка пишет итоговый слой texWireDyn/texTWireDyn;
     небо   — skyTex — готовая картинка, обновляется по требованию
              (камера / солнце / размер слоя).

   Полного кадра (плиток на паузе) больше нет: кадр один — движения, размер
   = полотно × масштаб. Содержимое не меняется — проходы не запускаются вовсе.

   Сборка на экран — shaders/blit.wgsl → fs_present: грани + рёбра (z-буфер рёбер
   против z-буфера граней) + небо по двум маскам неба. */
(function (GE) {
  'use strict';

  var PARAMS_FLOATS = 64;   // 64 × f32 = 256 Б, см. shaders/params.wgsl
  // стадии кадра для меток времени GPU: у каждой свой проход (и узел схемы):
  // sky.wgsl, raster.wgsl (модели), wire_raster.wgsl (рёбра моделей), gbuf.wgsl,
  // shadow.wgsl, light.wgsl, wire_round.wgsl, wire_poly.wgsl, wire_box.wgsl,
  // wire_merge.wgsl, blit.wgsl (сборка на экран)
  var TIMING_STAGES = ['sky', 'raster', 'rasterEdge', 'gbuf', 'shadow', 'light',
    'wireRound', 'wirePoly', 'wireBox', 'wireMerge', 'present',
    'v2geom', 'v2mat', 'v2refl', 'v2mod', 'v2aa'];
  // шейдеры граней шага 1: геометрия, тени, свет
  var FACE_URLS = {
    gbuf: './shaders/gbuf.wgsl',
    shadow: './shaders/shadow.wgsl',
    light: './shaders/light.wgsl'
  };
  // шейдеры растеризатора (шаг 2): треугольники моделей и их рёбра
  var RASTER_URLS = {
    scene: './shaders/raster.wgsl',
    edges: './shaders/wire_raster.wgsl'
  };
  var RASTER_DEPTH_FORMAT = 'depth32float';
  // форматы целей граней: albedo (цвет+маска неба), нормаль, тень
  var ALBEDO_FORMAT = 'rgba8unorm';
  var NORMAL_FORMAT = 'rgba16float';
  var SHADOW_FORMAT = 'r8unorm';
  var PARAMS_TIME = 3;      // индекс игрового времени в значениях кадра (см. pack.js)
  var PARAMS_MASK = 48;     // .x шаг решётки (1 — весь кадр), .y и .z — смещение
  var PRIM_FLOATS = 32;     // примитив = 8 vec4f = 128 Б, см. shaders/primitives.wgsl
  var MAX_CSG = 131072;     // потолок CSG-программы: инструкций (2 u32 на инструкцию)
  // Общий буфер моделей: заголовки 255 моделей (по 3 vec4 на модель, id 0..254)
  // и блоки данных моделей (вершины, индексы треугольников, узлы BVH, рёбра) подряд.
  // Модель лежит в своём непрерывном блоке и копируется один раз — см. modelSlot.
  // Потолок 32 МБ: хватает на несколько моделей по сотне тысяч треугольников.
  var MODELS_BYTES_MAX = 32 * 1024 * 1024;
  var MAX_MODELS = 255;
  var MODEL_HEADER_WORDS = 12;     // заголовок модели: 3 vec4 = 12 u32 (добавлены рёбра)
  var MODEL_DATA_BASE = 768;       // данные с vec4 №768: 256 мест заголовков по 3 vec4
  // отладочные каркасы: 6 vec4 на тело — вид и толщина, центр и радиус, три оси
  // с полуразмерами, цвет и верхний радиус (см. shaders/wires.wgsl → wireOverlay).
  // Потолок буфера — 1024 записи (96 КБ): сколько из них реально читает шейдер,
  // задаёт ползунок «предел каркасов» в отладочном разделе (по умолчанию 512).
  var WIRE_MAX = 1024;
  var WIRE_FLOATS = 24;
  // Проход рёбер разделён на три компонента и сборку (shaders/wire_*.wgsl):
  //   round — закруглённые линии (сферы, кольца и обводки тел вращения);
  //   poly  — полигоны (кубы, прямоугольники, рёбра сеток моделей);
  //   box   — коробки дерева сцены;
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
  // имена стадий запекания граней: по ним значок на узлах схемы
  var FACE_PARTS = ['gbuf', 'shadow', 'light'];
  var FACE_BAKE = { gbuf: 'gbuf', shadow: 'shadow', light: 'light' };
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
    this.primU32 = new Uint32Array(this.primData.buffer);   // упакованные байты примитивов (m.w)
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

    // Дерево целиком (js/scene/tree.js → build): по нему активные ветви
    // обновляются на месте (js/scene/pack.js → packActive), без полной пересборки.
    this.treeData = null;
    this.treeOrgs = null;
    this.treeObjNode = null;
    this.treeOrigin = [0, 0, 0];
    // Частичная доставка на GPU: что изменилось с прошлой пересылки. В обычном
    // кадре уходит только params (uniform), а примитивы/узлы — грязными диапазонами.
    this.primAll = true;         // переслать буфер примитивов целиком
    this.nodeAll = true;         // переслать дерево целиком
    this.csgDirty = true;        // переслать CSG-программу
    this.csgVersion = 0;         // версия программы (в contentChanged вместо сверки)
    this.lastCsgVersion = -1;
    this.wiresDirty = true;
    this.rastDirty = true;
    this.dirtyPrims = [];        // номера примитивов, изменившихся с прошлого uploadAll
    this._primSet = {};
    this.dirtyNodes = [];        // номера узлов, изменившихся с прошлого uploadAll
    this._nodeSet = {};
    this.objGeoSeen = {};        // прошлые хеши динамичных тел (точечные изменения)
    this.objLookSeen = {};
    this.objectsRef = null;      // массив объектов сцены (для API слотов)
    this.deadSlots = [];         // стек мёртвых слотов: удалённые объекты ждут переиспользования
    this.slotsKilled = 0;
    this.slotsRestored = 0;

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

    this.dynW = 1; this.dynH = 1;         // кадр движения (единственный слой кадра)
    this.fullW = 1; this.fullH = 1;       // размер полотна в пикселях (потолок масштаба)

    // геометрический буфер граней (проходы gbuf/shadow/light):
    // albedo (цвет+маска неба), нормаль, расстояние (= z-буфер граней), маска теней
    this.texAlbedo = null; this.viewAlbedo = null;
    this.texNormal = null; this.viewNormal = null;
    this.texShadow = null; this.viewShadow = null;
    this.texDyn = null; this.viewDyn = null;       // faces: освещённый цвет + маска неба (light.wgsl)
    this.texAA = null; this.viewAA = null;         // faces после сглаживания (v2_aa.wgsl)
    this.texTDyn = null; this.viewTDyn = null;     // расстояние до поверхности (gbuf.wgsl)
    // рёбра: итоговый слой и текстуры компонентов
    this.texWireDyn = null; this.viewWireDyn = null;
    this.texTWireDyn = null; this.viewTWireDyn = null;
    // растеризатор моделей (шаг 2): свои карты — albedo, нормаль, расстояние —
    // и аппаратная глубина; рёбра моделей — свои цвет+маска и расстояние
    this.texRastAlbedo = null; this.viewRastAlbedo = null;
    this.texRastNormal = null; this.viewRastNormal = null;
    this.texRastZ = null; this.viewRastZ = null;
    this.texRastObjId = null; this.viewRastObjId = null;
    this.texRastMatId = null; this.viewRastMatId = null;
    this.texRastDepth = null; this.viewRastDepth = null;
    this.texRastColor = null; this.viewRastColor = null;
    this.texRastColorZ = null; this.viewRastColorZ = null;
    // список экземпляров моделей для растеризатора (storage: номера записей каркасов)
    this.rasterListBuffer = null;
    this.rasterListData = new Uint32Array(WIRE_MAX);
    this.rasterListCount = 0;
    this.rasterGroups = [];        // [{ mid, tris, edges, first, count }]
    this.rasterPipe = null;        // треугольники моделей в G-буфер
    this.rasterVisPipe = null;     // те же треугольники сразу в общие карты + depth
    this.rasterEdgePipe = null;    // рёбра моделей линиями
    this.rasterFailed = false;
    this.rasterBaking = false;
    this.rasterBGL = null; this.rasterLayout = null; this.rasterGroup = null;
    this.modelInfo = {};           // id модели -> { tris, edges, size }
    // счётчики растеризатора за кадр (что уходит в draw): модельки, экземпляры,
    // вызовы draw (треугольники + рёбра), треугольники, рёбра-линии, вершины
    this.rasterStats = { models: 0, instances: 0, calls: 0, tris: 0, edges: 0, verts: 0 };
    this.distFormat = 'r32float';

    // небо отдельным проходом (shaders/sky.wgsl): своя текстура того же размера,
    // что кадр, свой ключ — при каком положении камеры/солнца она нарисована
    this.skyTex = null; this.skyView = null;
    this.skyW = 0; this.skyH = 0; this.skyKey = -1;
    this.bgSky = null;
    this.skyBaking = false;

    // сглаживание граней перед сборкой кадра (shaders/v2_aa.wgsl): пайплайн
    // собирается по рубильнику v2AA, выключенный шейдер не компилируется
    this.v2AA = false;
    this.aaPipeline = null; this.aaBGL = null; this.aaLayout = null;
    this.aaBaking = false; this.aaFailed = false;
    this.aaDone = false;      // сглаживание прошло в этом кадре — сборка читает его результат
    this.facesFresh = false;  // грани нарисованы в этом кадре — есть что сглаживать

    // группы привязок: сборка кадра — обычного слоя граней и сглаженного
    this.bgPresentDyn = null;
    this.bgPresentAA = null;
    // проходы граней — три пайплайна (gbuf/shadow/light), собираются вместе
    this.facePipes = null;         // { gbuf, shadow, light } или null
    this.faceFailed = false;
    this.faceBaking = false;

    // Рубильники проходов (их ставит js/scene/pack.js из настроек рендера):
    // facesOn — собирается ли шейдер граней и идёт ли его проход;
    // wireOn  — есть ли что рисовать рёбрами (шапка прохода рёбер);
    // skyOn   — рисуется ли небо (иначе серый фон);
    // objectsOn — есть ли вообще тела (грани или рёбра) — для отладки и app.js.
    this.facesOn = true;
    this.wireOn = true;
    this.wirePacking = true;   // собирать ли записи каркасов (выкл — рёбер нет, не копим)
    this.objectsOn = true;
    this.skyOn = true;
    // какой набор на экране: 'dyn' | 'sky' (последний составной кадр)
    this.screenSet = 'dyn';
    // какой набор на экране: 'dyn' | 'sky' | 'view' (показ выбранной текстуры)
    this.shown = 'dyn';
    // показ промежуточной текстуры вместо финального кадра: id из previewSources
    this.viewId = null;
    this.viewRanges = {};         // id буфера расстояний -> [lmin, lspan] (из последнего чтения)

    // Запекание шейдеров: у неба, проходов граней и рёбер своё состояние —
    // 'idle' | 'baking' | 'ok' | 'fail'. По нему узел схемы рисует значок.
    this.bake = { sky: { state: 'idle', ms: 0 },
                  raster: { state: 'idle', ms: 0 },
                  gbuf: { state: 'idle', ms: 0 }, shadow: { state: 'idle', ms: 0 },
                  light: { state: 'idle', ms: 0 },
                  wireRound: { state: 'idle', ms: 0 }, wirePoly: { state: 'idle', ms: 0 },
                  wireBox: { state: 'idle', ms: 0 }, wireMerge: { state: 'idle', ms: 0 },
                  v2geom: { state: 'idle', ms: 0 }, v2mat: { state: 'idle', ms: 0 },
                  v2shadow: { state: 'idle', ms: 0 }, v2refl: { state: 'idle', ms: 0 },
                  v2light: { state: 'idle', ms: 0 }, v2mod: { state: 'idle', ms: 0 },
                  v2aa: { state: 'idle', ms: 0 } };
    this.onBake = null;

    // ---- движок v2 (2.0): варианты шейдеров по ёмкостям, пул, переключение ----
    // variants[key] = { key, plan, pipes, bgl, ms } — собранные варианты живут
    // в памяти: старый остаётся, пока не понадобится новый, и к нему можно вернуться.
    this.v2 = { variants: {}, active: null, want: null, compiling: null,
                failedKey: null, matDirty: true, log: [] };
    this.v2On = true;           // путь v2 (иначе старый кадр 1.56 как запасной)
    this.visOn = true;          // новая первичная видимость: растр в общие карты + depth-тест аналитики
    this.v2Refl = false;        // отражения/перенаправление луча
    this.v2Soft = false;        // мягкие тени (четыре луча)
    this.v2MaskBlur = false;    // модификатор-размытие маски теней (ping-pong)
    this.v2AutoDown = true;     // автоматическое понижение тира
    this.v2LevelOverride = 0;   // ручной выбор тира в схеме (0 — автоматически)
    this.v2KindsBuild = -1;
    // проходы рёбер: три компонента + сборка, у каждого свой пайплайн и своё состояние
    this.wirePipe = {};          // 'round' | 'poly' | 'box' | 'merge' -> пайплайн
    this.wireFailed = {};        // который не собрался (пробуем ещё раз через retryScene)
    this.wireBaking = {};        // который собирается прямо сейчас
    this.wireCompGroupDyn = {};  // группы компонентов: буферы сцены + z-буфер граней
    this.wireMergeGroupDyn = null;   // группа сборки: текстуры трёх компонентов
    this.gbufGroup = null;       // проход геометрии: только буферы сцены
    this.shadowGroup = null;     // проход теней: буферы сцены + нормаль + расстояние
    this.lightGroup = null;      // проход света: gbuf + маска теней + небо
    this.wireBGL = null;
    this.wireLayout = null;
    this.wireMergeBGL = null;
    this.wireMergeLayout = null;
    this.gbufBGL = null; this.gbufLayout = null;
    this.shadowBGL = null; this.shadowLayout = null;
    this.lightBGL = null; this.lightLayout = null;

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

    this.facePipes = null;
    this.faceFailed = false;
    this.faceBaking = false;

    // Раскладка привязок прохода ГЕОМЕТРИИ (shaders/gbuf.wgsl): только буферы сцены.
    // Ни неба, ни расстояний он не читает — он их сам пишет.
    var storageEntries = [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }
    ];
    function texUnfiltered(binding) {
      return { binding: binding, visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' } };
    }
    function texUintBinding(binding) {
      return { binding: binding, visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'uint' } };
    }
    this.gbufBGL = device.createBindGroupLayout({
      label: 'gbuf',
      entries: storageEntries.map(function (e) { return e; }).concat([
        texUnfiltered(7), texUnfiltered(8), texUnfiltered(9), texUintBinding(10), texUintBinding(11)
      ])
    });
    this.gbufLayout = device.createPipelineLayout({
      label: 'gbuf',
      bindGroupLayouts: [this.gbufBGL]
    });

    // Раскладка прохода ТЕНЕЙ (shaders/shadow.wgsl): буферы сцены + нормаль и расстояние
    this.shadowBGL = device.createBindGroupLayout({
      label: 'shadow',
      entries: storageEntries.map(function (e) { return e; }).concat([
        texUnfiltered(7), texUnfiltered(8)
      ])
    });
    this.shadowLayout = device.createPipelineLayout({
      label: 'shadow',
      bindGroupLayouts: [this.shadowBGL]
    });

    // Раскладка прохода СВЕТА (shaders/light.wgsl): albedo, нормаль, расстояние,
    // маска теней и небо (с сэмплером) — параметры кадра + пять текстур
    this.lightBGL = device.createBindGroupLayout({
      label: 'light',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        texUnfiltered(1), texUnfiltered(2), texUnfiltered(3), texUnfiltered(4),
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } }
      ]
    });
    this.lightLayout = device.createPipelineLayout({
      label: 'light',
      bindGroupLayouts: [this.lightBGL]
    });

    // Раскладка РАСТЕРИЗАТОРА (shaders/raster.wgsl, wire_raster.wgsl): значения
    // кадра и буферы сцены, всё читается из вершинного шейдера (vertex pulling)
    var rasterEntries = [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform' } }
    ];
    for (var rb = 1; rb <= 7; rb++) {
      rasterEntries.push({ binding: rb,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'read-only-storage' } });
    }
    this.rasterBGL = device.createBindGroupLayout({ label: 'raster', entries: rasterEntries });
    this.rasterLayout = device.createPipelineLayout({
      label: 'raster',
      bindGroupLayouts: [this.rasterBGL]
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
        texEntry(4, 'unfilterable-float'), texEntry(5, 'unfilterable-float'),
        uniEntry(6),                         // рубильник растровых рёбер (бит 11)
        texEntry(7, 'unfilterable-float'), texEntry(8, 'unfilterable-float')
      ]
    });
    this.wireMergeLayout = device.createPipelineLayout({
      label: 'wire merge',
      bindGroupLayouts: [this.wireMergeBGL]
    });
    this.presentLayout = device.createPipelineLayout({ label: 'present', bindGroupLayouts: [this.presentBGL] });
    this.copyLayout = device.createPipelineLayout({ label: 'copy', bindGroupLayouts: [this.copyBGL] });
    this.viewDepthLayout = device.createPipelineLayout({ label: 'view depth', bindGroupLayouts: [this.viewDepthBGL] });

    // четыре пайплайна из одного маленького шейдера: копия цвета, сборка кадра,
    // экран без тел (только небо) и показ буфера расстояний.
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
    this.presentPipeline = blitPipes[1];
    this.presentSkyPipeline = blitPipes[2];
    this.viewDepthPipeline = blitPipes[3];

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

    // список экземпляров моделей для растеризатора: не больше WIRE_MAX записей
    this.rasterListBuffer = device.createBuffer({
      label: 'raster list (storage)',
      size: WIRE_MAX * 4,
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

    // v2 (2.0): таблица материалов (256 записей vec4f) и два uniform для
    // модификатора (режим и радиус); ping-pong модификаторов — пара текстур v2Tex
    this.v2MatBuf = device.createBuffer({
      label: 'v2 materials (storage)',
      size: 256 * 4 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.v2ModUBA = device.createBuffer({
      label: 'v2 modifier A (uniform)', size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.v2ModUBB = device.createBuffer({
      label: 'v2 modifier B (uniform)', size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    var modP = new Float32Array([1, 1, 0, 0]);   // режим 1 — коробка, радиус 1 px
    device.queue.writeBuffer(this.v2ModUBA, 0, modP);
    device.queue.writeBuffer(this.v2ModUBB, 0, modP);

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
  // в кеше) в размере кадра движения — одним проходом.
  Renderer.prototype.renderSkyOnly = function () {
    this.ensureTextures();
    this.ensureSky(this.dynW, this.dynH);
    this.setParams(this.dynW, this.dynH);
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

  // ---- проходы граней (shaders/gbuf.wgsl, shadow.wgsl, light.wgsl) ---------
  //
  // Шаг 1 разделения: геометрия → тени → свет. Три шейдера собираются ВМЕСТЕ
  // (один набор пайплайнов): без любого из них граней нет. По требованию: если
  // грани выключены, шейдеры не компилируются, пока их не включат.
  Renderer.prototype.addFacePipes = function () {
    if (this.facePipes || this.faceFailed || this.faceBaking) return;
    var self = this;
    var device = this.device;
    this.faceBaking = true;
    var t0 = nowMs();
    for (var bi = 0; bi < FACE_PARTS.length; bi++) this.setBake(FACE_BAKE[FACE_PARTS[bi]], 'baking');
    (async function () {
      try {
        var codes = await Promise.all(FACE_PARTS.map(function (k) {
          return GE.loadShader(FACE_URLS[k], {});
        }));
        var mods = [];
        for (var i = 0; i < FACE_PARTS.length; i++) {
          var name = FACE_PARTS[i] + '.wgsl';
          var mod = await GE.shaderModule(device, codes[i], name);
          await GE.assertCompiles(mod, name, true);
          mods.push(mod);
        }
        var vsOf = function (mod) { return { module: mod, entryPoint: 'vs_main' }; };
        // gbuf: три цели — albedo (цвет + маска неба), нормаль, расстояние (= z-буфер граней)
        var gbuf = await self.createPipeline({
          label: 'gbuf',
          layout: self.gbufLayout,
          vertex: vsOf(mods[0]),
          fragment: {
            module: mods[0], entryPoint: 'fs_main',
            targets: [
              { format: ALBEDO_FORMAT },
              { format: NORMAL_FORMAT },
              { format: self.distFormat }
            ]
          },
          primitive: { topology: 'triangle-list' }
        });
        // shadow: одна цель — маска теней (r8unorm)
        var shadow = await self.createPipeline({
          label: 'shadow',
          layout: self.shadowLayout,
          vertex: vsOf(mods[1]),
          fragment: {
            module: mods[1], entryPoint: 'fs_main',
            targets: [{ format: SHADOW_FORMAT }]
          },
          primitive: { topology: 'triangle-list' }
        });
        // light: одна цель — слой граней (освещённый цвет + маска неба)
        var light = await self.createPipeline({
          label: 'light',
          layout: self.lightLayout,
          vertex: vsOf(mods[2]),
          fragment: {
            module: mods[2], entryPoint: 'fs_main',
            targets: [{ format: self.format }]
          },
          primitive: { topology: 'triangle-list' }
        });
        self.facePipes = { gbuf: gbuf, shadow: shadow, light: light };
        self.faceBaking = false;
        var dt = nowMs() - t0;
        self.setBake('gbuf', 'ok', dt);
        self.setBake('shadow', 'ok', dt);
        self.setBake('light', 'ok', dt);
        self.forceDraw();            // пайплайны готовы позже кадра — перерисовать
      } catch (err) {
        self.faceBaking = false;
        self.faceFailed = true;
        self.facePipes = null;
        var dtf = nowMs() - t0;
        self.setBake('gbuf', 'fail', dtf);
        self.setBake('shadow', 'fail', dtf);
        self.setBake('light', 'fail', dtf);
        console.error('[faces] шейдер не собрался', err);
        GE.gpuFail('shader', err, { soft: true });
      }
    })();
  };

  // Включили грани (или рёбра) после отказа — пробуем собрать заново.
  Renderer.prototype.retryScene = function () {
    if (this.rasterFailed) {
      this.rasterFailed = false;
      this.rasterPipe = null;
      this.rasterEdgePipe = null;
      this.setBake('raster', 'idle');
    }
    if (this.faceFailed) {
      this.faceFailed = false;
      this.facePipes = null;
      for (var fi = 0; fi < FACE_PARTS.length; fi++) this.setBake(FACE_BAKE[FACE_PARTS[fi]], 'idle');
    }
    if (this.facePipes) {
      for (var fj = 0; fj < FACE_PARTS.length; fj++) {
        var fk = FACE_BAKE[FACE_PARTS[fj]];
        this.setBake(fk, 'ok', this.bake[fk].ms);
      }
    }
    if (this.rasterPipe) this.setBake('raster', 'ok', this.bake.raster.ms);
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

  // Готовые пайплайны граней. Точного варианта нет — один набор; пока он печётся,
  // кадр собирается без граней (небо + рёбра).
  Renderer.prototype.pipelineFor = function () {
    if (this.facePipes) return this.facePipes;
    if (!this.faceFailed) this.addFacePipes();
    return null;
  };

  // ---- растеризатор моделей (shaders/raster.wgsl, wire_raster.wgsl) --------
  //
  // Два пайплайна: треугольники в свои карты (albedo, нормаль, расстояние +
  // аппаратная глубина depth32float) и рёбра моделей линиями в свои текстуры.
  // Собираются вместе, по требованию (бит 10/11 counts.w — модели рисует
  // растеризатор); выключенные шейдеры не компилируются.
  Renderer.prototype.addRasterPipes = function () {
    if (this.rasterPipe || this.rasterFailed || this.rasterBaking) return;
    var self = this;
    var device = this.device;
    this.rasterBaking = true;
    var t0 = nowMs();
    this.setBake('raster', 'baking');
    (async function () {
      try {
        var keys = ['scene', 'edges'];
        var codes = await Promise.all(keys.map(function (k) {
          return GE.loadShader(RASTER_URLS[k], {});
        }));
        var mods = [];
        for (var i = 0; i < keys.length; i++) {
          var name = keys[i] === 'scene' ? 'raster.wgsl' : 'wire_raster.wgsl';
          var mod = await GE.shaderModule(device, codes[i], name);
          await GE.assertCompiles(mod, name, true);
          mods.push(mod);
        }
        // треугольники: свои карты + аппаратная глубина (пишет проход)
        var triTargets = [
          { format: ALBEDO_FORMAT },
          { format: NORMAL_FORMAT },
          { format: self.distFormat },
          { format: 'r32uint' },
          { format: 'r32uint' }
        ];
        var triDepth = {
          format: RASTER_DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less'
        };
        var tri = await self.createPipeline({
          label: 'raster',
          layout: self.rasterLayout,
          vertex: { module: mods[0], entryPoint: 'vs_tri' },
          fragment: { module: mods[0], entryPoint: 'fs_tri', targets: triTargets },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: triDepth
        });
        // та же программа в ОБЩИЕ карты видимости (albedo, нормаль, расстояние, id, материал):
        // аппаратная глубина общая с проходом заполнения аналитики (v2_geom → VIS_DEPTH)
        var triVis = await self.createPipeline({
          label: 'raster vis',
          layout: self.rasterLayout,
          vertex: { module: mods[0], entryPoint: 'vs_tri' },
          fragment: { module: mods[0], entryPoint: 'fs_tri', targets: triTargets },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: triDepth
        });
        // рёбра: свои цвет+маска и расстояние; глубина читается, но не пишется
        var edge = await self.createPipeline({
          label: 'raster edges',
          layout: self.rasterLayout,
          vertex: { module: mods[1], entryPoint: 'vs_edge' },
          fragment: {
            module: mods[1], entryPoint: 'fs_edge',
            targets: [{ format: self.format }, { format: self.distFormat }]
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: {
            format: RASTER_DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'less-equal'
          }
        });
        self.rasterPipe = tri;
        self.rasterVisPipe = triVis;
        self.rasterEdgePipe = edge;
        self.rasterBaking = false;
        self.setBake('raster', 'ok', nowMs() - t0);
        self.forceDraw();
      } catch (err) {
        self.rasterBaking = false;
        self.rasterFailed = true;
        self.rasterPipe = null;
        self.rasterVisPipe = null;
        self.rasterEdgePipe = null;
        self.setBake('raster', 'fail', nowMs() - t0);
        console.error('[raster] шейдер не собрался', err);
        GE.gpuFail('shader', err, { soft: true });
      }
    })();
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

  // Группа сборки рёбер: шесть текстур трёх компонентов, рубильник растровых
  // рёбер (params) и сами растровые рёбра (цвет, расстояние).
  Renderer.prototype.createWireMergeGroup = function () {
    if (!this.wireMergeBGL || !this.viewRoundDyn || !this.uniformBuffer) return null;
    if (!this.viewRastColor || !this.viewRastColorZ) return null;
    return this.device.createBindGroup({
      label: 'wire merge bindings',
      layout: this.wireMergeBGL,
      entries: [
        { binding: 0, resource: this.viewRoundDyn },
        { binding: 1, resource: this.viewRoundZDyn },
        { binding: 2, resource: this.viewPolyDyn },
        { binding: 3, resource: this.viewPolyZDyn },
        { binding: 4, resource: this.viewBoxDyn },
        { binding: 5, resource: this.viewBoxZDyn },
        { binding: 6, resource: { buffer: this.uniformBuffer } },
        { binding: 7, resource: this.viewRastColor },
        { binding: 8, resource: this.viewRastColorZ }
      ]
    });
  };

  // Группы компонентов рёбер: читают z-буфер граней (расстояния из gbuf.wgsl);
  // сборка читает текстуры компонентов.
  Renderer.prototype.refreshWireGroups = function () {
    for (var i = 0; i < WIRE_PARTS.length; i++) {
      var which = WIRE_PARTS[i];
      this.wireCompGroupDyn[which] = this.createWireGroup(this.viewTDyn);
    }
    this.wireMergeGroupDyn = this.createWireMergeGroup();
  };

  // ---- группы привязок граней -----------------------------------------------

  // общие буферы сцены для всех трёх проходов граней
  Renderer.prototype.faceBufferEntries = function () {
    return [
      { binding: 0, resource: { buffer: this.uniformBuffer } },
      { binding: 1, resource: { buffer: this.primBuffer } },
      { binding: 2, resource: { buffer: this.csgBuffer } },
      { binding: 3, resource: { buffer: this.modelsBuffer } },
      { binding: 4, resource: { buffer: this.wireBuffer } },
      { binding: 5, resource: { buffer: this.nodeBuffer } },
      { binding: 6, resource: { buffer: this.nodeAuxBuffer } }
    ];
  };

  Renderer.prototype.createGbufGroup = function () {
    if (!this.gbufBGL || !this.uniformBuffer) return null;
    if (!this.viewRastAlbedo || !this.viewRastNormal || !this.viewRastZ) return null;
    var e = this.faceBufferEntries();
    e.push({ binding: 7, resource: this.viewRastAlbedo });
    e.push({ binding: 8, resource: this.viewRastNormal });
    e.push({ binding: 9, resource: this.viewRastZ });
    if (this.viewRastObjId) e.push({ binding: 10, resource: this.viewRastObjId });
    if (this.viewRastMatId) e.push({ binding: 11, resource: this.viewRastMatId });
    return this.device.createBindGroup({
      label: 'gbuf bindings',
      layout: this.gbufBGL,
      entries: e
    });
  };

  // растеризатор: буферы сцены + список экземпляров моделей
  Renderer.prototype.createRasterGroup = function () {
    if (!this.rasterBGL || !this.uniformBuffer || !this.rasterListBuffer) return null;
    return this.device.createBindGroup({
      label: 'raster bindings',
      layout: this.rasterBGL,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.primBuffer } },
        { binding: 2, resource: { buffer: this.csgBuffer } },
        { binding: 3, resource: { buffer: this.modelsBuffer } },
        { binding: 4, resource: { buffer: this.wireBuffer } },
        { binding: 5, resource: { buffer: this.nodeBuffer } },
        { binding: 6, resource: { buffer: this.nodeAuxBuffer } },
        { binding: 7, resource: { buffer: this.rasterListBuffer } }
      ]
    });
  };

  // тени: буферы сцены + нормаль и расстояние геометрического буфера
  Renderer.prototype.createShadowGroup = function () {
    if (!this.shadowBGL || !this.uniformBuffer || !this.viewNormal || !this.viewTDyn) return null;
    var e = this.faceBufferEntries();
    e.push({ binding: 7, resource: this.viewNormal });
    e.push({ binding: 8, resource: this.viewTDyn });
    return this.device.createBindGroup({
      label: 'shadow bindings',
      layout: this.shadowBGL,
      entries: e
    });
  };

  // свет: albedo, нормаль, расстояние, тень и небо (с сэмплером)
  Renderer.prototype.createLightGroup = function () {
    if (!this.lightBGL || !this.uniformBuffer || !this.skyView) return null;
    if (!this.viewAlbedo || !this.viewNormal || !this.viewTDyn || !this.viewShadow) return null;
    return this.device.createBindGroup({
      label: 'light bindings',
      layout: this.lightBGL,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: this.viewAlbedo },
        { binding: 2, resource: this.viewNormal },
        { binding: 3, resource: this.viewTDyn },
        { binding: 4, resource: this.viewShadow },
        { binding: 5, resource: this.skyView },
        { binding: 6, resource: this.sampler }
      ]
    });
  };

  // Перед перезапуском: отпустить текстуры и ссылки. Само устройство гасит app.js —
  // оно владеет всем, что здесь нарисовано.
  Renderer.prototype.dispose = function () {
    var tex = [this.texAlbedo, this.texNormal, this.texShadow,
      this.texDyn, this.texAA, this.texTDyn, this.texWireDyn, this.texTWireDyn,
      this.texRastAlbedo, this.texRastNormal, this.texRastZ, this.texRastDepth,
      this.texRastObjId, this.texRastMatId,
      this.texRastColor, this.texRastColorZ];
    for (var i = 0; i < tex.length; i++) {
      try { if (tex[i]) tex[i].destroy(); } catch (e) {}
    }
    this.texAlbedo = null; this.viewAlbedo = null;
    this.texNormal = null; this.viewNormal = null;
    this.texShadow = null; this.viewShadow = null;
    this.texRastAlbedo = null; this.viewRastAlbedo = null;
    this.texRastNormal = null; this.viewRastNormal = null;
    this.texRastZ = null; this.viewRastZ = null;
    this.texRastObjId = null; this.viewRastObjId = null;
    this.texRastMatId = null; this.viewRastMatId = null;
    this.texRastDepth = null; this.viewRastDepth = null;
    this.texRastColor = null; this.viewRastColor = null;
    this.texRastColorZ = null; this.viewRastColorZ = null;
    this.texDyn = null; this.viewDyn = null;
    this.texAA = null; this.viewAA = null;
    this.texTDyn = null; this.viewTDyn = null;
    this.texWireDyn = null; this.viewWireDyn = null;
    this.texTWireDyn = null; this.viewTWireDyn = null;
    // текстуры рёбер: компоненты (round/poly/box) и итоговый слой одинаково —
    // цвет+маска и расстояния
    var extra = [];
    for (var wc = 0; wc < WIRE_PARTS.length; wc++) {
      var capd = WIRE_CAP[WIRE_PARTS[wc]];
      extra.push(this['tex' + capd + 'Dyn'], this['tex' + capd + 'ZDyn']);
    }
    for (var we = 0; we < extra.length; we++) {
      try { if (extra[we]) extra[we].destroy(); } catch (e) {}
    }
    for (var wv = 0; wv < WIRE_PARTS.length; wv++) {
      var capv = WIRE_CAP[WIRE_PARTS[wv]];
      this['tex' + capv + 'Dyn'] = null; this['view' + capv + 'Dyn'] = null;
      this['tex' + capv + 'ZDyn'] = null; this['view' + capv + 'ZDyn'] = null;
    }
    if (this.pvBuf) { try { this.pvBuf.destroy(); } catch (e) {} }
    this.pvBuf = null; this.pvSize = 0;
    if (this.skyTex) { try { this.skyTex.destroy(); } catch (e) {} }
    this.skyTex = null; this.skyView = null; this.bgSky = null;
    this.bgPresentDyn = null; this.bgPresentAA = null;
    this.aaPipeline = null; this.aaBGL = null; this.aaLayout = null;
    this.aaBaking = false; this.aaFailed = false; this.aaDone = false;
    this.facesFresh = false;
    this.facePipes = null; this.faceFailed = false; this.faceBaking = false;
    this.rasterPipe = null; this.rasterEdgePipe = null;
    this.rasterFailed = false; this.rasterBaking = false;
    this.rasterGroup = null; this.rasterListBuffer = null;
    this.gbufGroup = null; this.shadowGroup = null; this.lightGroup = null;
    this.blitPipeline = null;
    this.presentPipeline = null; this.presentSkyPipeline = null;
    this.viewDepthPipeline = null; this.skyPipeline = null; this.skyBaking = false;
    this.timing = null;
    this.wirePipe = {}; this.wireFailed = {}; this.wireBaking = {};
    this.wireCompGroupDyn = {};
    this.wireMergeGroupDyn = null;
    this.bake = { sky: { state: 'idle', ms: 0 },
                  raster: { state: 'idle', ms: 0 },
                  gbuf: { state: 'idle', ms: 0 }, shadow: { state: 'idle', ms: 0 },
                  light: { state: 'idle', ms: 0 },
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

  // Текстуры кадра: один набор (кадр движения), пересоздаются, только когда
  // действительно поменялся размер. Грани: albedo, нормаль, расстояние (= z-буфер
  // граней), маска теней и слой faces (освещённый цвет + маска неба). Рёбра:
  // итоговый слой и по паре текстур у каждого компонента (round/poly/box).
  Renderer.prototype.ensureTextures = function () {
    var d = this.device, f = this.format;

    var dynNew = !this.texDyn || this.texDyn.width !== this.dynW || this.texDyn.height !== this.dynH;

    if (dynNew) {
      var oldD = [this.texAlbedo, this.texNormal, this.texShadow,
        this.texDyn, this.texAA, this.texTDyn, this.texWireDyn, this.texTWireDyn,
        this.texRastAlbedo, this.texRastNormal, this.texRastZ, this.texRastDepth,
        this.texRastObjId, this.texRastMatId,
        this.texRastColor, this.texRastColorZ];
      for (var a = 0; a < oldD.length; a++) { try { if (oldD[a]) oldD[a].destroy(); } catch (e) {} }
      for (var wa = 0; wa < WIRE_PARTS.length; wa++) {
        var capa = WIRE_CAP[WIRE_PARTS[wa]];
        var oldA = [this['tex' + capa + 'Dyn'], this['tex' + capa + 'ZDyn']];
        for (var ab = 0; ab < oldA.length; ab++) { try { if (oldA[ab]) oldA[ab].destroy(); } catch (e) {} }
      }
      // геометрический буфер граней (gbuf.wgsl) и маска теней (shadow.wgsl)
      this.texAlbedo = tex(d, 'gbuf: albedo + sky mask', this.dynW, this.dynH, ALBEDO_FORMAT);
      this.viewAlbedo = this.texAlbedo.createView();
      this.texNormal = tex(d, 'gbuf: normal', this.dynW, this.dynH, NORMAL_FORMAT);
      this.viewNormal = this.texNormal.createView();
      this.texShadow = tex(d, 'shadow mask', this.dynW, this.dynH, SHADOW_FORMAT);
      this.viewShadow = this.texShadow.createView();
      // v2 (2.0): карты id, поверхность, отражения и пара текстур под модификаторы
      if (this.v2Tex) {
        var oldV = [this.v2Tex.objId, this.v2Tex.matId, this.v2Tex.surface, this.v2Tex.refl,
          this.v2Tex.modA, this.v2Tex.modB];
        for (var vi = 0; vi < oldV.length; vi++) { try { if (oldV[vi]) oldV[vi].destroy(); } catch (e) {} }
      }
      this.v2Tex = {};
      this.v2Tex.objId = tex(d, 'v2: object id', this.dynW, this.dynH, 'r32uint');
      this.v2Tex.viewObjId = this.v2Tex.objId.createView();
      this.v2Tex.matId = tex(d, 'v2: material id', this.dynW, this.dynH, 'r32uint');
      this.v2Tex.viewMatId = this.v2Tex.matId.createView();
      this.v2Tex.surface = tex(d, 'v2: surface (albedo + spec)', this.dynW, this.dynH, ALBEDO_FORMAT);
      this.v2Tex.viewSurface = this.v2Tex.surface.createView();
      this.v2Tex.refl = tex(d, 'v2: reflection', this.dynW, this.dynH, 'rgba16float');
      this.v2Tex.viewRefl = this.v2Tex.refl.createView();
      this.v2Tex.modA = tex(d, 'v2: modifier A', this.dynW, this.dynH, SHADOW_FORMAT);
      this.v2Tex.viewModA = this.v2Tex.modA.createView();
      this.v2Tex.modB = tex(d, 'v2: modifier B', this.dynW, this.dynH, SHADOW_FORMAT);
      this.v2Tex.viewModB = this.v2Tex.modB.createView();
      // верхнеуровневые ссылки: по ним идут превью и учёт памяти
      this.texV2Surface = this.v2Tex.surface;
      this.texV2Refl = this.v2Tex.refl;
      this.texDyn = tex(d, 'faces: colour + sky mask', this.dynW, this.dynH, f);
      this.viewDyn = this.texDyn.createView();
      this.texAA = tex(d, 'faces: anti-aliased', this.dynW, this.dynH, f);
      this.viewAA = this.texAA.createView();
      this.texTDyn = tex(d, 'gbuf: distances', this.dynW, this.dynH, this.distFormat);
      this.viewTDyn = this.texTDyn.createView();
      this.texWireDyn = tex(d, 'edges: colour + mask', this.dynW, this.dynH, f);
      this.viewWireDyn = this.texWireDyn.createView();
      this.texTWireDyn = tex(d, 'edges: distances', this.dynW, this.dynH, this.distFormat);
      this.viewTWireDyn = this.texTWireDyn.createView();
      // растеризатор моделей: свои карты (albedo, нормаль, расстояние), аппаратная
      // глубина depth32float и слой растровых рёбер (цвет+маска, расстояние)
      this.texRastAlbedo = tex(d, 'raster: albedo', this.dynW, this.dynH, ALBEDO_FORMAT);
      this.viewRastAlbedo = this.texRastAlbedo.createView();
      this.texRastNormal = tex(d, 'raster: normal', this.dynW, this.dynH, NORMAL_FORMAT);
      this.viewRastNormal = this.texRastNormal.createView();
      this.texRastZ = tex(d, 'raster: distances', this.dynW, this.dynH, this.distFormat);
      this.viewRastZ = this.texRastZ.createView();
      this.texRastObjId = tex(d, 'raster: object id', this.dynW, this.dynH, 'r32uint');
      this.viewRastObjId = this.texRastObjId.createView();
      this.texRastMatId = tex(d, 'raster: material id', this.dynW, this.dynH, 'r32uint');
      this.viewRastMatId = this.texRastMatId.createView();
      this.texRastDepth = tex(d, 'raster: depth (hw)', this.dynW, this.dynH, RASTER_DEPTH_FORMAT);
      this.viewRastDepth = this.texRastDepth.createView();
      this.texRastColor = tex(d, 'raster edges: colour + mask', this.dynW, this.dynH, f);
      this.viewRastColor = this.texRastColor.createView();
      this.texRastColorZ = tex(d, 'raster edges: distances', this.dynW, this.dynH, this.distFormat);
      this.viewRastColorZ = this.texRastColorZ.createView();
      for (var wi = 0; wi < WIRE_PARTS.length; wi++) {
        var parti = WIRE_PARTS[wi];
        var capi = WIRE_CAP[parti];
        this['tex' + capi + 'Dyn'] = tex(d, 'wire ' + parti + ': colour + mask', this.dynW, this.dynH, f);
        this['view' + capi + 'Dyn'] = this['tex' + capi + 'Dyn'].createView();
        this['tex' + capi + 'ZDyn'] = tex(d, 'wire ' + parti + ': distances', this.dynW, this.dynH, this.distFormat);
        this['view' + capi + 'ZDyn'] = this['tex' + capi + 'ZDyn'].createView();
      }
    }

    if (dynNew) this.rebuildGroups();
  };

  Renderer.prototype.rebuildGroups = function () {
    // Первые кадры жизни: полотно уже размечено, а пайплайны ещё собираются
    // (init — это await). Без этой проверки смена сцены в этот момент валила кадр
    // на getBindGroupLayout у пустого пайплайна. Вернёмся сюда сами: как только
    // пайплайны есть, размер полотна ещё раз попросит сборку — init кончает uploadAll.
    if (!this.blitPipeline || !this.presentPipeline) return;
    // текстуры ещё не созданы (первый кадр жизни, resize не дошёл) —
    // тогда привязывать нечего и незачем: ensureTextures позовёт нас снова
    if (!this.viewDyn || !this.viewAA || !this.viewWireDyn || !this.viewAlbedo ||
      !this.viewNormal || !this.viewShadow) return;
    if (!this.viewRastAlbedo || !this.viewRastNormal || !this.viewRastZ ||
      !this.viewRastObjId || !this.viewRastMatId ||
      !this.viewRastColor || !this.viewRastColorZ) return;
    if (!this.sampler || !this.uniformBuffer || !this.viewBuffer || !this.skyView) return;
    var d = this.device;
    var self = this;

    // Сборка кадра: цвет граней, их z-буфер, цвет рёбер, их z-буфер, небо,
    // значения кадра и параметры показа.
    this.bgPresentDyn = d.createBindGroup({
      label: 'present',
      layout: self.presentBGL,
      entries: [
        { binding: 0, resource: self.viewDyn },
        { binding: 1, resource: self.sampler },
        { binding: 2, resource: self.skyView },
        { binding: 3, resource: { buffer: self.uniformBuffer } },
        { binding: 4, resource: self.viewTDyn },
        { binding: 5, resource: self.viewWireDyn },
        { binding: 6, resource: self.viewTWireDyn },
        { binding: 7, resource: { buffer: self.viewBuffer } }
      ]
    });
    // Та же сборка, но грани — сглаженные (shaders/v2_aa.wgsl): её берут,
    // когда рубильник v2AA включён и проход сглаживания прошёл в этом кадре.
    this.bgPresentAA = d.createBindGroup({
      label: 'present (aa)',
      layout: self.presentBGL,
      entries: [
        { binding: 0, resource: self.viewAA },
        { binding: 1, resource: self.sampler },
        { binding: 2, resource: self.skyView },
        { binding: 3, resource: { buffer: self.uniformBuffer } },
        { binding: 4, resource: self.viewTDyn },
        { binding: 5, resource: self.viewWireDyn },
        { binding: 6, resource: self.viewTWireDyn },
        { binding: 7, resource: { buffer: self.viewBuffer } }
      ]
    });

    // привязки трёх проходов граней и растеризатора
    this.gbufGroup = this.createGbufGroup();
    this.shadowGroup = this.createShadowGroup();
    this.lightGroup = this.createLightGroup();
    this.rasterGroup = this.createRasterGroup();
    // привязки проходов рёбер: z-буфер граней у компонентов, текстуры компонентов у сборки
    this.refreshWireGroups();
  };

  // кадр обязательно нарисовать, даже если числа те же: сменился размер полотна
  // или вернулись на вкладку — содержимое экрана могло пропасть
  Renderer.prototype.forceDraw = function () {
    this.forced = true;
  };

  // ---- модели ----------------------------------------------------------------

  // Пересобрать группы привязок проходов граней и рёбер: буфер модели мог
  // вырасти (новый GPUBuffer) — старые группы смотрели бы на старый.
  Renderer.prototype.rebuildBindGroups = function () {
    if (!this.gbufBGL || !this.uniformBuffer) return;
    this.gbufGroup = this.createGbufGroup();
    this.shadowGroup = this.createShadowGroup();
    this.lightGroup = this.createLightGroup();
    this.rasterGroup = this.createRasterGroup();
    // группы линий держат тот же буфер моделей — он мог вырасти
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
    var eVec = res.edges || 0;
    var vBase = this.modelVec4;
    var triBase = vBase + vVec;
    var nodeBase = triBase + tVec;
    var edgeBase = nodeBase + nVec;
    var need = edgeBase + eVec;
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
    this.modelData[hw + 8] = edgeBase;
    this.modelData[hw + 9] = eVec;
    this.modelData.set(res.vertsData, vBase * 4);
    this.modelData.set(res.trisData, triBase * 4);
    this.modelData.set(res.nodesData, nodeBase * 4);
    if (eVec > 0) this.modelData.set(res.edgesData, edgeBase * 4);
    this.modelVec4 = need;
    this.modelSlots[res.uid] = id;
    this.modelNextId = id + 1;
    this.modelCount = id + 1;
    if (!this.modelInfo) this.modelInfo = {};
    this.modelInfo[id] = { tris: res.tris, edges: eVec, size: (vVec + tVec + nVec + eVec) * 16 };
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
    if (!this.wirePacking && obj.kind !== 'model') return -1;   // каркасы не нужны — и не собираем
    if (this.wireCount >= WIRE_MAX) { this.wireOverflow += 1; return -1; }
    // у плоскости каркаса нет: её граница — не ребра (см. README)
    if (obj.kind === 'plane') return -1;
    // мёртвый слот не рисуется и в каркасах
    if (obj.dead) return -1;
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
      type = 5;                                   // рёбра модели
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
      this.contentHash !== this.lastContentHash ||
      this.csgVersion !== this.lastCsgVersion ||
      this.dirtyPrims.length > 0 || this.dirtyNodes.length > 0 ||
      this.primAll || this.nodeAll || this.csgDirty || this.wiresDirty || this.rastDirty;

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

    // Примитивы и CSG-программа поштучно больше не сверяются: ключи кадра уже
    // посчитаны при упаковке (js/scene/pack.js → GE.packScene) — геометрия и вид
    // отдельно, а здесь только смесь и номер версии CSG.

    if (!changed) return false;

    this.forced = false;
    this.lastModelVersion = this.modelVersion;
    this.lastWireCount = this.wireCount;
    this.lastNodeCount = this.nodeCount;
    this.lastParams.set(this.params);
    this.lastCount = this.primCount;
    this.lastContentHash = this.contentHash;
    this.lastCsgVersion = this.csgVersion;
    return true;
  };

  // Список экземпляров моделей для растеризатора: записи каркасов вида 5
  // (WIRE_MODEL) собираются в группы по модели — одна модель = один вызов draw,
  // её экземпляры идут подряд (shaders/raster_common.wgsl → rasterList).
  Renderer.prototype.buildRasterList = function () {
    var d = this.wireData;
    var pu = this.primU32;
    var groups = [];
    var byMid = {};
    var n = this.wireCount | 0;
    for (var i = 0; i < n; i++) {
      var o = i * WIRE_FLOATS;
      if (d[o] !== 5) continue;                  // только модели (WIRE_MODEL = 5)
      var pid = d[o + 4] | 0;                    // w1.x — номер примитива
      if (pid < 0 || pid >= this.primCount) continue;
      if ((this.primU32[pid * PRIM_FLOATS + 3] >>> 24) & 1) continue;   // мёртвый слот
      var mid = (pu[pid * PRIM_FLOATS + 3] >>> 8) & 255;
      var info = this.modelInfo[mid];
      if (!info || !(info.tris > 0)) continue;
      var g = byMid[mid];
      if (!g) {
        g = byMid[mid] = { mid: mid, tris: info.tris, edges: info.edges,
          first: 0, count: 0, recs: [] };
        groups.push(g);
      }
      g.recs.push(i);
    }
    var list = this.rasterListData;
    var k = 0;
    for (var gi = 0; gi < groups.length; gi++) {
      var gg = groups[gi];
      gg.first = k;
      gg.count = gg.recs.length;
      for (var ri = 0; ri < gg.count; ri++) list[k++] = gg.recs[ri];
      delete gg.recs;
    }
    if (k > list.length) k = list.length;        // буфер списка — WIRE_MAX записей
    this.rasterListCount = k;
    this.rasterGroups = groups;
    // счётчики для схемы и отладочной строки: что реально уходит в draw за кадр
    var st = { models: groups.length, instances: 0, calls: 0, tris: 0, edges: 0, verts: 0 };
    for (var si = 0; si < groups.length; si++) {
      var sg = groups[si];
      st.instances += sg.count;
      st.calls += 2;                             // один draw на треугольники, один на рёбра
      st.tris += (sg.tris | 0) * sg.count;
      st.edges += (sg.edges | 0) * sg.count;
    }
    st.verts = st.tris * 3 + st.edges * 6;       // 3 вершины на треугольник, 6 на ребро-квад
    this.rasterStats = st;
  };

  // ---- частичная доставка: грязные диапазоны --------------------------------
  Renderer.prototype.markPrimDirty = function (i) {
    if (this._primSet[i]) return;
    this._primSet[i] = 1;
    this.dirtyPrims.push(i);
  };
  Renderer.prototype.markNodeDirty = function (i) {
    if (this._nodeSet[i]) return;
    this._nodeSet[i] = 1;
    this.dirtyNodes.push(i);
  };

  // Записать в буфер только грязные диапазоны: соседние номера склеиваются в один
  // writeBuffer. stride — сколько элементов данных на запись (примитив 32, узел 8).
  function writeRanges(queue, buffer, data, stride, indices) {
    if (!indices.length) return 0;
    indices.sort(function (a, b) { return a - b; });
    var calls = 0;
    var start = indices[0], prev = start;
    for (var k = 1; k <= indices.length; k++) {
      var cur = k < indices.length ? indices[k] : -1;
      if (cur === prev) continue;
      if (cur !== prev + 1) {
        var n = prev - start + 1;
        queue.writeBuffer(buffer, start * stride * 4, data, start * stride, n * stride);
        calls += 1;
        if (k < indices.length) start = cur;
      }
      prev = cur;
    }
    return calls;
  }

  // Значения кадра (uniform) уходят всегда; всё остальное — только изменившееся:
  // примитивы и узлы — грязными диапазонами, CSG/каркасы/список моделей — по флагу,
  // модели и таблица материалов — один раз при загрузке/запросе изменения.
  Renderer.prototype.uploadAll = function () {
    var queue = this.device.queue;
    queue.writeBuffer(this.uniformBuffer, 0, this.params);
    this.markBuffer('params');

    // примитивы: целиком при пересборке сцены, иначе — только грязные диапазоны
    if (this.primAll) {
      if (this.primCount > 0) {
        queue.writeBuffer(this.primBuffer, 0, this.primData, 0, this.primCount * PRIM_FLOATS);
        this.markBuffer('prim');
      }
      this.primAll = false;
      this.dirtyPrims.length = 0; this._primSet = {};
    } else if (this.dirtyPrims.length) {
      writeRanges(queue, this.primBuffer, this.primData, PRIM_FLOATS, this.dirtyPrims);
      this.markBuffer('prim');
      this.dirtyPrims.length = 0; this._primSet = {};
    }

    // CSG-программа: только когда изменилась (структурная сборка/удаление/восстановление)
    if (this.csgDirty) {
      if (this.csgCount > 0) {
        queue.writeBuffer(this.csgBuffer, 0, this.csgData, 0, this.csgCount * 2);
        this.markBuffer('csg');
      }
      this.csgDirty = false;
    }

    // модели: один раз при загрузке/изменении (modelVersion)
    if (this.modelVec4 > MODEL_DATA_BASE && this.modelUploaded !== this.modelVersion) {
      queue.writeBuffer(this.modelsBuffer, 0, this.modelData, 0, this.modelVec4 * 4);
      this.modelUploaded = this.modelVersion;
      this.markBuffer('models');
    }

    // каркасы: только когда пересобраны (движение, смена вида, удаление)
    if (this.wiresDirty) {
      if (this.wireCount > 0) {
        queue.writeBuffer(this.wireBuffer, 0, this.wireData, 0, this.wireCount * WIRE_FLOATS);
        this.markBuffer('wires');
      }
      this.wiresDirty = false;
    }

    // список экземпляров моделей для растеризатора — при смене каркасов/моделей
    if (this.rasterListBuffer && this.rastDirty) {
      this.buildRasterList();
      if (this.rasterListCount > 0) {
        queue.writeBuffer(this.rasterListBuffer, 0, this.rasterListData, 0, this.rasterListCount);
        this.markBuffer('rastList');
      }
      this.rastDirty = false;
    }

    // дерево: целиком при пересборке, иначе — только изменившиеся узлы (их коробки,
    // программы и флаги). На 37 тыс. узлов полная пересылка — 2.4 МБ, теперь нет.
    if (this.nodeAll) {
      if (this.nodeCount > 0 && this.treeUploaded !== this.treeBuilds) {
        queue.writeBuffer(this.nodeBuffer, 0, this.nodeMinMax, 0, this.nodeCount * 8);
        queue.writeBuffer(this.nodeAuxBuffer, 0, this.nodeAux, 0, this.nodeCount * 8);
        this.treeUploaded = this.treeBuilds;
        this.markBuffer('nodes');
        this.markBuffer('nodeAux');
        if (this.v2) this.v2.matDirty = true;   // состав сцены новый — таблица материалов тоже
      }
      this.nodeAll = false;
      this.dirtyNodes.length = 0; this._nodeSet = {};
    } else if (this.dirtyNodes.length) {
      writeRanges(queue, this.nodeBuffer, this.nodeMinMax, 8, this.dirtyNodes);
      writeRanges(queue, this.nodeAuxBuffer, this.nodeAux, 8, this.dirtyNodes);
      this.markBuffer('nodes');
      this.markBuffer('nodeAux');
      this.dirtyNodes.length = 0; this._nodeSet = {};
    }
  };

  // ---- состояние ветвей, заморозка/разморозка, мёртвые слоты -----------------
  // Снимок для сцен и отладки: узлы дерева (active/frozen/dead, коробка,
  // родитель, дети, программа) и листья-объекты (слот, узел, мёртв, динамичен).
  Renderer.prototype.nodeStates = function () {
    var tr = this.treeData;
    var NF = GE.Tree || { NF_ACTIVE: 1, NF_FROZEN: 2, NF_DEAD: 4 };
    var out = { builds: this.treeBuilds, nodes: [], leaves: [] };
    if (!tr || !tr.nodes) return out;
    var so = this.treeOrigin || [0, 0, 0];
    var i, k;
    for (i = 0; i < tr.nodes.length; i++) {
      var nd = tr.nodes[i];
      var f = nd.flags || 0;
      var members = 0;
      for (k = 0; k < nd.groups.length; k++) members += nd.groups[k].members.length;
      out.nodes.push({
        index: i,
        state: (f & NF.NF_DEAD) ? 'dead' : ((f & NF.NF_FROZEN) ? 'frozen' : 'active'),
        active: (f & NF.NF_ACTIVE) !== 0,
        frozen: (f & NF.NF_FROZEN) !== 0,
        dead: (f & NF.NF_DEAD) !== 0,
        depth: nd.depth, parent: nd.parent, children: nd.childCount,
        groups: nd.groups.length, objects: members,
        box: [nd.mn[0] - so[0], nd.mn[1] - so[1], nd.mn[2] - so[2],
          nd.mx[0] - nd.mn[0], nd.mx[1] - nd.mn[1], nd.mx[2] - nd.mn[2]],
        program: { base: nd.progBase, count: nd.progCount },
        // размер ветви на момент последней заморозки (пустое место в ней)
        born: nd.born || null
      });
    }
    var objs = this.objectsRef || [];
    for (k = 0; k < objs.length; k++) {
      var obj = objs[k];
      if (!obj) continue;
      var ni = this.treeObjNode ? this.treeObjNode[k] : -1;
      var nf = (ni >= 0 && tr.nodes[ni]) ? (tr.nodes[ni].flags || 0) : 0;
      var st = obj.dead ? 'dead' : (ni < 0 ? 'loose' :
        ((nf & NF.NF_DEAD) ? 'dead' : ((nf & NF.NF_FROZEN) ? 'frozen' : 'active')));
      out.leaves.push({
        index: k, node: ni, dead: !!obj.dead, dynamic: obj.dynamic !== 0,
        inTree: ni >= 0, kind: obj.kind || 'floor', state: st
      });
    }
    return out;
  };
  Renderer.prototype.branchStates = function () { return this.nodeStates().nodes; };
  Renderer.prototype.leafStates = function () { return this.nodeStates().leaves; };

  // Одно слово флагов узла сразу на GPU (4 Б): ветвь помечается/снимается одним
  // битом без пересылки буфера (js/scene/tree.js: NF_DEAD читает шейдер).
  Renderer.prototype.pushNodeFlags = function (ni) {
    var tr = this.treeData;
    if (!tr || !tr.nodes || !tr.nodes[ni]) return;
    this.nodeAux[ni * 8 + 7] = tr.nodes[ni].flags >>> 0;
    if (this.device && this.nodeAuxBuffer) {
      this.device.queue.writeBuffer(this.nodeAuxBuffer, ni * 8 * 4 + 28,
        this.nodeAux, ni * 8 + 7, 1);
      this.markBuffer('nodeAux');
    }
  };

  // Заморозка узла: он и всё поддерево обновлены последний раз и запечены
  // (active → frozen). В корень ветви записывается её размер на этот момент
  // (born: узлы/объекты) — по нему видно свободное место при временном росте.
  Renderer.prototype.freezeBranch = function (ni) {
    var tr = this.treeData, NF = GE.Tree;
    if (!tr || !tr.nodes || !NF || !tr.nodes[ni]) return 0;
    var nodes = tr.nodes, stack = [ni], cnt = 0, subNodes = 0, subObjects = 0;
    while (stack.length) {
      var k = stack.pop();
      var n = nodes[k];
      if (!n) continue;
      subNodes += 1;
      for (var g = 0; g < n.groups.length; g++) subObjects += n.groups[g].members.length;
      var want = ((n.flags & ~NF.NF_ACTIVE) | NF.NF_FROZEN) >>> 0;
      if (want !== n.flags) { n.flags = want; this.pushNodeFlags(k); cnt += 1; }
      for (var c = 0; c < n.childCount; c++) stack.push(n.childBase + c);
    }
    nodes[ni].born = { nodes: subNodes, objects: subObjects };
    return cnt;
  };

  // Разморозка ребёнка размораживает и родителей до корня (frozen → active).
  Renderer.prototype.unfreezeBranch = function (ni) {
    var tr = this.treeData, NF = GE.Tree;
    if (!tr || !tr.nodes || !NF) return 0;
    var nodes = tr.nodes, cnt = 0, k = ni, guard = 0;
    while (k >= 0 && guard < 512) {
      guard += 1;
      var n = nodes[k];
      if (!n) break;
      var want = ((n.flags & ~NF.NF_FROZEN) | ((n.flags & NF.NF_DEAD) ? 0 : NF.NF_ACTIVE)) >>> 0;
      if (want !== n.flags) { n.flags = want; this.pushNodeFlags(k); cnt += 1; }
      k = n.parent;
    }
    return cnt;
  };

  // Удалить ветвь целиком: один бит DEAD в буфере узлов — шейдер пропускает
  // узел со всем поддеревом. Восстановление — reviveBranch.
  Renderer.prototype.killBranch = function (ni) {
    var tr = this.treeData, NF = GE.Tree;
    if (!tr || !tr.nodes || !NF || !tr.nodes[ni]) return false;
    var n = tr.nodes[ni];
    if (n.flags & NF.NF_DEAD) return false;
    n.flags = ((n.flags | NF.NF_DEAD) & ~NF.NF_ACTIVE) >>> 0;
    this.pushNodeFlags(ni);
    this.forced = true;
    return true;
  };
  Renderer.prototype.reviveBranch = function (ni) {
    var tr = this.treeData, NF = GE.Tree;
    if (!tr || !tr.nodes || !NF || !tr.nodes[ni]) return false;
    var n = tr.nodes[ni];
    if (!(n.flags & NF.NF_DEAD)) return false;
    n.flags = ((n.flags & ~NF.NF_DEAD) |
      ((n.flags & NF.NF_FROZEN) ? 0 : NF.NF_ACTIVE)) >>> 0;
    this.pushNodeFlags(ni);
    this.forced = true;
    return true;
  };

  // Мёртвый слот объекта: бит 24 в m.w примитива (шейдер пропускает лист),
  // слот остаётся под восстановление или загрузку нового объекта
  // (takeDeadSlot → reuseSlot). Каркасы/растр/CSG пересобираются.
  Renderer.prototype.writePrimWord = function (i, dead) {
    var o = i * PRIM_FLOATS + 3;
    if (o < 0 || o >= this.primU32.length) return;
    var w = this.primU32[o];
    w = dead ? (w | 0x01000000) : (w & ~0x01000000);
    this.primU32[o] = w >>> 0;
    if (this.device && this.primBuffer) {
      this.device.queue.writeBuffer(this.primBuffer, o * 4, this.primU32, o, 1);
      this.markBuffer('prim');
    }
  };

  Renderer.prototype.syncAfterDeadChange = function (objects, i) {
    var tr = this.treeData;
    if (tr && tr.nodes) {
      var ni = this.treeObjNode ? this.treeObjNode[i] : -1;
      if (ni >= 0) this.unfreezeBranch(ni);
    }
    if (GE.packActive) GE.packActive(this, objects, [i], []);
    if (GE.repackCsg) GE.repackCsg(this, objects);
    if (GE.packWires) GE.packWires(objects, this, (this.packCount || 0) + 1);
    this.rastDirty = true;
    this.forced = true;
  };

  // Удалить объект со сцены: слот помечается мёртвым (данные сохраняются).
  Renderer.prototype.killObject = function (i) {
    var objects = this.objectsRef;
    var obj = objects && objects[i];
    if (!obj || obj.dead) return false;
    obj.dead = 1;
    this.deadSlots.push(i);
    this.slotsKilled += 1;
    this.writePrimWord(i, true);
    this.syncAfterDeadChange(objects, i);
    return true;
  };

  // Вернуть удалённый объект на место (из того же слота, данные целы).
  Renderer.prototype.restoreObject = function (i) {
    var objects = this.objectsRef;
    var obj = objects && objects[i];
    if (!obj || !obj.dead) return false;
    obj.dead = 0;
    var k = this.deadSlots.lastIndexOf(i);
    if (k >= 0) this.deadSlots.splice(k, 1);
    this.slotsRestored += 1;
    this.writePrimWord(i, false);
    this.syncAfterDeadChange(objects, i);
    return true;
  };

  // Список мёртвых слотов и загрузка нового объекта в слот удалённого.
  Renderer.prototype.freeSlots = function () { return this.deadSlots.slice(); };
  Renderer.prototype.takeDeadSlot = function () {
    return this.deadSlots.length ? this.deadSlots[this.deadSlots.length - 1] : -1;
  };
  Renderer.prototype.reuseSlot = function (i, obj) {
    var objects = this.objectsRef;
    if (!objects || i < 0 || i >= objects.length || !obj) return false;
    var k = this.deadSlots.lastIndexOf(i);
    if (k >= 0) this.deadSlots.splice(k, 1);
    obj.dead = 0;
    objects[i] = obj;
    this.slotsRestored += 1;
    this.writePrimWord(i, false);
    this.syncAfterDeadChange(objects, i);
    return true;
  };

  // Свободное место в замороженных ветвях: мёртвые слоты (их можно переиспользовать
  // под временный рост без пересборки дерева) и сколько слотов было при заморозке.
  Renderer.prototype.treeFreeSpace = function () {
    var tr = this.treeData, NF = GE.Tree;
    var out = { dead: 0, frozenDead: 0, branches: [], born: [] };
    if (!tr || !tr.nodes || !NF) return out;
    var objs = this.objectsRef || [];
    var byNode = {};
    var i;
    for (i = 0; i < objs.length; i++) {
      var o = objs[i];
      if (!o || !o.dead) continue;
      out.dead += 1;
      var ni = this.treeObjNode ? this.treeObjNode[i] : -1;
      if (ni >= 0 && tr.nodes[ni] && (tr.nodes[ni].flags & NF.NF_FROZEN)) {
        out.frozenDead += 1;
        byNode[ni] = (byNode[ni] || 0) + 1;
      }
    }
    for (i = 0; i < tr.nodes.length; i++) {
      var n = tr.nodes[i];
      if (!n || !(n.flags & NF.NF_FROZEN) || n.born == null) continue;
      out.born.push({ node: i, nodes: n.born.nodes, objects: n.born.objects });
    }
    for (var k in byNode) out.branches.push({ node: k | 0, deadSlots: byNode[k] });
    out.freeSlots = this.freeSlots();
    return out;
  };

  // Запрос пересылки ресурсов: материалы/модели остаются на GPU до этого вызова.
  Renderer.prototype.requestUpload = function (what) {
    if (what === 'materials' || what === 'all') { if (this.v2) this.v2.matDirty = true; }
    if (what === 'models' || what === 'all') { this.modelUploaded = -1; this.modelVersion += 1; }
    if (what === 'scene' || what === 'all') {
      this.primAll = true; this.nodeAll = true; this.csgDirty = true;
      this.wiresDirty = true; this.rastDirty = true;
    }
    this.forced = true;
    return true;
  };

  // сколько байт ушло на GPU: примитивы, CSG-программа, модели (те — разом, при загрузке)
  Renderer.prototype.primBytes = function () {
    return this.primCount * PRIM_FLOATS * 4 + this.csgCount * 2 * 4 +
      this.wireCount * WIRE_FLOATS * 4 + this.nodeCount * NODE_FLOATS * 4 +
      (this.modelVec4 > 0 ? this.modelVec4 * 16 : 0);
  };

  // ---- проходы ------------------------------------------------------------

  // ---- растеризатор моделей: проходы ---------------------------------------

  // треугольники моделей в СВОИ карты (albedo, нормаль, расстояние + аппаратная
  // глубина depth32float). Идёт, только когда модели рисует растеризатор
  // (бит 10 counts.w); иначе модели рисует луч (shaders/gbuf.wgsl).
  Renderer.prototype.drawRasterFaces = function (encoder) {
    // новая видимость: растр пишет сразу в общие карты и в общий depth-буфер,
    // аналитика потом добивает своей глубиной (v2_geom → VIS_DEPTH)
    if (this.visActive()) { this.drawRasterFacesVis(encoder); return; }
    var flags = this.paramsU32[35] | 0;
    if (!this.facesOn || (flags & 1024) === 0) return;
    if (!this.rasterPipe) {
      this.addRasterPipes();
      this.clearRasterFaces(encoder);
      return;
    }
    if (!this.rasterGroup) this.rebuildGroups();
    if (!this.rasterGroup || !this.viewRastDepth) { this.clearRasterFaces(encoder); return; }
    this.stampStage('raster', 0, encoder, null);
    var desc = {
      label: 'raster',
      colorAttachments: [
        { view: this.viewRastAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastZ, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastObjId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastMatId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ],
      depthStencilAttachment: {
        view: this.viewRastDepth, depthClearValue: 1.0,
        depthLoadOp: 'clear', depthStoreOp: 'store'
      }
    };
    var tw = this.timingWrites('raster');
    if (tw) desc.timestampWrites = tw;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage('raster', 0, encoder, pass);
    pass.setPipeline(this.rasterPipe);
    pass.setBindGroup(0, this.rasterGroup);
    var groups = this.rasterGroups || [];
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if ((g.tris | 0) > 0) pass.draw(g.tris * 3, g.count, 0, g.first);
    }
    this.stampStage('raster', 1, encoder, pass);
    pass.end();
    this.stampStage('raster', 1, encoder, null);
  };

  // НОВАЯ ВИДИМОСТЬ (vis): полигональные модели — растеризатором сразу в общие карты
  // g-буфера (albedo, нормаль, расстояние, objId, matId) и в общий depth-буфер.
  // Аналитику добивает полноэкранный проход с depth-тестом (v2_geom → VIS_DEPTH).
  Renderer.prototype.drawRasterFacesVis = function (encoder) {
    if (!this.viewAlbedo || !this.viewNormal || !this.viewTDyn || !this.viewRastDepth) return;
    if (!this.v2Tex || !this.v2Tex.viewObjId || !this.v2Tex.viewMatId) return;
    if (!this.rasterVisPipe) { this.addRasterPipes(); }
    if (!this.rasterGroup) this.rebuildGroups();
    this.stampStage('raster', 0, encoder, null);
    var desc = {
      label: 'vis raster',
      colorAttachments: [
        { view: this.viewAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewTDyn, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.v2Tex.viewObjId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.v2Tex.viewMatId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ],
      depthStencilAttachment: {
        view: this.viewRastDepth, depthClearValue: 1.0,
        depthLoadOp: 'clear', depthStoreOp: 'store'
      }
    };
    var tw = this.timingWrites('raster');
    if (tw) desc.timestampWrites = tw;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage('raster', 0, encoder, pass);
    if (this.rasterVisPipe && this.rasterGroup) {
      pass.setPipeline(this.rasterVisPipe);
      pass.setBindGroup(0, this.rasterGroup);
      var groups = this.rasterGroups || [];
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        if ((g.tris | 0) > 0) pass.draw(g.tris * 3, g.count, 0, g.first);
      }
    }
    this.stampStage('raster', 1, encoder, pass);
    pass.end();
    this.stampStage('raster', 1, encoder, null);
  };

  // пустые карты растеризатора (пока шейдер печётся или не собрался): расстояние −1,
  // глубина 1 — полноэкранный рейкаст видит «растровой поверхности нет»
  Renderer.prototype.clearRasterFaces = function (encoder) {
    if (!this.viewRastAlbedo || !this.viewRastNormal || !this.viewRastZ || !this.viewRastDepth) return;
    var pass = encoder.beginRenderPass({
      label: 'raster (empty)',
      colorAttachments: [
        { view: this.viewRastAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastZ, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastObjId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastMatId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ],
      depthStencilAttachment: {
        view: this.viewRastDepth, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store'
      }
    });
    pass.end();
  };

  // рёбра моделей линиями (shaders/wire_raster.wgsl): свои цвет+маска и расстояние;
  // глубина читается из прохода треугольников (своя или чистая)
  Renderer.prototype.drawRasterEdges = function (encoder) {
    var flags = this.paramsU32[35] | 0;
    if ((flags & 2048) === 0) return;             // рёбра моделей рисует старый проход
    if (!this.rasterEdgePipe) {
      this.addRasterPipes();
      this.clearRasterEdges(encoder);
      return;
    }
    if (!this.rasterGroup) this.rebuildGroups();
    if (!this.rasterGroup || !this.viewRastDepth) { this.clearRasterEdges(encoder); return; }
    var facesRaster = this.facesOn && (flags & 1024) !== 0 && !!this.rasterPipe;
    // видимость (vis): глубина растра ещё нужна проходу заполнения аналитики — не теряем её
    var keepDepth = this.visActive() ? 'store' : 'discard';
    this.stampStage('rasterEdge', 0, encoder, null);
    var desc = {
      label: 'raster edges',
      colorAttachments: [
        { view: this.viewRastColor, clearValue: WIRE_CLEAR, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastColorZ, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ],
      depthStencilAttachment: {
        view: this.viewRastDepth, depthClearValue: 1.0,
        depthLoadOp: facesRaster ? 'load' : 'clear', depthStoreOp: keepDepth
      }
    };
    var tw = this.timingWrites('rasterEdge');
    if (tw) desc.timestampWrites = tw;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage('rasterEdge', 0, encoder, pass);
    pass.setPipeline(this.rasterEdgePipe);
    pass.setBindGroup(0, this.rasterGroup);
    var groups = this.rasterGroups || [];
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if ((g.edges | 0) > 0) pass.draw(g.edges * 6, g.count, 0, g.first);
    }
    this.stampStage('rasterEdge', 1, encoder, pass);
    pass.end();
    this.stampStage('rasterEdge', 1, encoder, null);
  };

  Renderer.prototype.clearRasterEdges = function (encoder) {
    if (!this.viewRastColor || !this.viewRastColorZ) return;
    var pass = encoder.beginRenderPass({
      label: 'raster edges (empty)',
      colorAttachments: [
        { view: this.viewRastColor, clearValue: WIRE_CLEAR, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewRastColorZ, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]
    });
    pass.end();
  };

  // Проходы граней: геометрия (gbuf) → тени (shadow) → свет (light).
  // Пока пайплайны печутся (pipelineFor → null), слои граней чистятся:
  // сборка видит пустой слой (небо + рёбра) до готовности.
  Renderer.prototype.drawFaces = function (encoder) {
    if (!this.facesOn) return;
    if (this.v2On) {
      if (this.drawFacesV2(encoder)) { this.facesFresh = true; return; }
      // варианта ещё нет (первая сборка) — рисуем старым кадром, пока он не готов
      var pipes0 = this.pipelineFor();
      if (pipes0) {
        this.drawGbuf(encoder, pipes0);
        this.drawShadow(encoder, pipes0);
        this.drawLight(encoder, pipes0);
        this.facesFresh = true;
      } else {
        this.clearFaceLayers(encoder);
      }
      return;
    }
    var pipes = this.pipelineFor();    // просит собрать шейдеры, если их ещё нет
    if (!pipes) { this.clearFaceLayers(encoder); return; }
    this.drawGbuf(encoder, pipes);
    this.drawShadow(encoder, pipes);
    this.drawLight(encoder, pipes);
    this.facesFresh = true;
  };

  // ---- v2: варианты, проходы, пул (2.0) ------------------------------------

  // План варианта: всё, от чего зависит СОБРАННАЯ программа.
  //   L — тир дерева k×k (k ветвей, k уровней, TREE_STACK_MAX = k+1);
  //   s — тени: 0 нет, 1 жёсткие, 2 мягкие (V2_SOFT);
  //   r — отражения/перенаправление луча (V2_REFL_ALL);
  //   k — виды рендера сцены (1 аналитика, 2 модели);
  //   m — ёмкость таблицы материалов.
  Renderer.prototype.v2Plan = function () {
    var st = this.treeStats || {};
    var level = st.level || (GE.Tree && GE.Tree.LEVEL) || 4;
    if (this.v2LevelOverride) level = this.v2LevelOverride;
    var shadow = (this.params[36] > 0.5) ? (this.v2Soft ? 2 : 1) : 0;
    var refl = this.v2Refl ? 1 : 0;
    if (this.v2KindsBuild !== this.treeBuilds) {
      this.v2KindsBuild = this.treeBuilds;
      var k = 1;
      for (var i = 0; i < this.primCount; i++) {
        var w = this.primU32[i * 8 + 3];
        if (((w >>> 16) & 255) === 2) { k |= 2; break; }
      }
      this.v2Kinds = k;
      this.v2.matDirty = true;
    }
    var kinds = this.v2Kinds || 1;
    var cap = 256;
    var vis = (this.visOn && ((this.paramsU32[35] | 0) & 1024) !== 0) ? 1 : 0;
    return {
      level: level, shadow: shadow, refl: refl, kinds: kinds, cap: cap, soft: shadow === 2,
      vis: vis,
      key: 'L' + level + '.s' + shadow + '.r' + refl + '.k' + kinds + '.m' + cap + '.v' + vis
    };
  };

  // Выбранный вариант кадра (без запуска сборки): план готов — он, иначе активный,
  // но только с тем же способом первичной видимости (vis), иначе ждём сборку.
  Renderer.prototype.v2Pick = function () {
    var v2 = this.v2;
    if (!v2) return null;
    var plan = this.v2Plan();
    var key = v2.variants[plan.key] ? plan.key : v2.active;
    var v = key ? v2.variants[key] : null;
    if (!v || ((v.vis ? 1 : 0) !== plan.vis)) return null;
    return { key: key, v: v };
  };

  // Активна ли новая видимость (растр в общие карты + depth-тест аналитики).
  Renderer.prototype.visActive = function () {
    var flags = this.paramsU32[35] | 0;
    if (!this.visOn || !this.v2On || !this.facesOn || (flags & 1024) === 0) return null;
    var sel = this.v2Pick();
    return sel && sel.v ? sel.v : null;
  };

  // Запросить сборку варианта, если его ещё нет (один в работе за раз;
  // пока он собирается, рисует активный/старый).
  Renderer.prototype.v2Ensure = function (plan) {
    var v2 = this.v2;
    if (v2.compiling) return;
    if (v2.variants[plan.key]) return;
    if (v2.failedKey === plan.key) return;
    this.v2Compile(plan);
  };

  Renderer.prototype.v2SetBake = function (state, ms) {
    var keys = ['v2geom', 'v2mat', 'v2shadow', 'v2refl', 'v2light', 'v2mod'];
    for (var i = 0; i < keys.length; i++) this.setBake(keys[i], state, ms);
  };

  // Сборка одного варианта: WGSL-файлы с константами тира, свои раскладки
  // привязок и пайплайны. Всё асинхронно; готовый вариант кладётся в пул.
  Renderer.prototype.v2Compile = function (plan) {
    var self = this, device = this.device, v2 = this.v2;
    v2.compiling = plan.key;
    var t0 = nowMs();
    this.v2SetBake('baking', 0);
    if (device.pushErrorScope) device.pushErrorScope('validation');
    (async function () {
      try {
        var stack = Math.min(24, Math.max(3, plan.level + 1));
        var base = { TREE_STACK_MAX: stack, TREE_LEVEL: plan.level, TREE_STEPS: plan.level * plan.level };
        function defs(extra) {
          var o = {};
          for (var k in base) o[k] = base[k];
          for (var k2 in extra) o[k2] = extra[k2];
          return o;
        }
        var codes = await Promise.all([
          GE.loadShader('./shaders/v2_geom.wgsl', defs(plan.vis ? { VIS_DEPTH: 1 } : {})),
          GE.loadShader('./shaders/v2_mat.wgsl', defs({ V2_MAT_CAP: plan.cap })),
          plan.shadow ? GE.loadShader('./shaders/v2_shadow.wgsl', defs(plan.soft ? { V2_SOFT: 1 } : {})) : null,
          GE.loadShader('./shaders/v2_refl.wgsl', defs({ V2_REFL_ALL: plan.refl ? '0.35' : '0.0' })),
          GE.loadShader('./shaders/v2_light.wgsl', defs({})),
          GE.loadShader('./shaders/v2_mod.wgsl', defs({}))
        ]);
        var names = ['v2_geom.wgsl', 'v2_mat.wgsl', plan.shadow ? 'v2_shadow.wgsl' : '',
          'v2_refl.wgsl', 'v2_light.wgsl', 'v2_mod.wgsl'];
        var mods = [];
        for (var i = 0; i < codes.length; i++) {
          if (!codes[i]) { mods.push(null); continue; }
          var md = await GE.shaderModule(device, codes[i], names[i]);
          await GE.assertCompiles(md, names[i], true);
          mods.push(md);
        }

        // раскладки привязок v2
        var FR = GPUShaderStage.FRAGMENT;
        function texF(b) { return { binding: b, visibility: FR, texture: { sampleType: 'float' } }; }
        function texU(b) { return { binding: b, visibility: FR, texture: { sampleType: 'unfilterable-float' } }; }
        function texI(b) { return { binding: b, visibility: FR, texture: { sampleType: 'uint' } }; }
        function stR(b) { return { binding: b, visibility: FR, buffer: { type: 'read-only-storage' } }; }
        function uni(b) { return { binding: b, visibility: FR, buffer: { type: 'uniform' } }; }
        var matBGL = device.createBindGroupLayout({ label: 'v2_mat', entries: [
          uni(0), texF(1), texI(2), texI(3), stR(4), stR(5)
        ] });
        var matLayout = device.createPipelineLayout({ label: 'v2_mat', bindGroupLayouts: [matBGL] });
        var reflBGL = device.createBindGroupLayout({ label: 'v2_refl', entries: [
          uni(0), stR(1), stR(2), stR(3), stR(4), stR(5), stR(6),
          texF(7), texF(8), texU(9), texF(10),
          { binding: 11, visibility: FR, sampler: { type: 'filtering' } }
        ] });
        var reflLayout = device.createPipelineLayout({ label: 'v2_refl', bindGroupLayouts: [reflBGL] });
        var lightBGL = device.createBindGroupLayout({ label: 'v2_light', entries: [
          uni(0), texF(1), texF(2), texU(3), texF(4), texF(5),
          { binding: 6, visibility: FR, sampler: { type: 'filtering' } },
          texF(7)
        ] });
        var lightLayout = device.createPipelineLayout({ label: 'v2_light', bindGroupLayouts: [lightBGL] });
        var modBGL = device.createBindGroupLayout({ label: 'v2_mod', entries: [
          texF(0), uni(1)
        ] });
        var modLayout = device.createPipelineLayout({ label: 'v2_mod', bindGroupLayouts: [modBGL] });

        var vsOf = function (m) { return { module: m, entryPoint: 'vs_main' }; };
        var pipes = {};
        var geomDesc = {
          label: 'v2_geom', layout: self.gbufLayout,
          vertex: vsOf(mods[0]),
          fragment: { module: mods[0], entryPoint: 'fs_main', targets: [
            { format: ALBEDO_FORMAT }, { format: NORMAL_FORMAT }, { format: self.distFormat },
            { format: 'r32uint' }, { format: 'r32uint' }] },
          primitive: { topology: 'triangle-list' }
        };
        // новая видимость: глубина пишется в общий depth-буфер и сравнивается с растром
        if (plan.vis) geomDesc.depthStencil = {
          format: RASTER_DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less-equal'
        };
        pipes.geom = await self.createPipeline(geomDesc);
        pipes.mat = await self.createPipeline({
          label: 'v2_mat', layout: matLayout,
          vertex: vsOf(mods[1]),
          fragment: { module: mods[1], entryPoint: 'fs_main', targets: [{ format: ALBEDO_FORMAT }] },
          primitive: { topology: 'triangle-list' }
        });
        if (mods[2]) {
          pipes.shadow = await self.createPipeline({
            label: 'v2_shadow', layout: self.shadowLayout,
            vertex: vsOf(mods[2]),
            fragment: { module: mods[2], entryPoint: 'fs_main', targets: [{ format: SHADOW_FORMAT }] },
            primitive: { topology: 'triangle-list' }
          });
        }
        pipes.refl = await self.createPipeline({
          label: 'v2_refl', layout: reflLayout,
          vertex: vsOf(mods[3]),
          fragment: { module: mods[3], entryPoint: 'fs_main', targets: [{ format: 'rgba16float' }] },
          primitive: { topology: 'triangle-list' }
        });
        pipes.light = await self.createPipeline({
          label: 'v2_light', layout: lightLayout,
          vertex: vsOf(mods[4]),
          fragment: { module: mods[4], entryPoint: 'fs_main', targets: [{ format: self.format }] },
          primitive: { topology: 'triangle-list' }
        });
        pipes.mod = await self.createPipeline({
          label: 'v2_mod', layout: modLayout,
          vertex: vsOf(mods[5]),
          fragment: { module: mods[5], entryPoint: 'fs_main', targets: [{ format: SHADOW_FORMAT }] },
          primitive: { topology: 'triangle-list' }
        });

        var verr = device.popErrorScope ? await device.popErrorScope() : null;
        if (verr) throw verr;
        var ms = nowMs() - t0;
        v2.variants[plan.key] = {
          key: plan.key, plan: plan, pipes: pipes, vis: plan.vis,
          bgl: { mat: matBGL, refl: reflBGL, light: lightBGL, mod: modBGL },
          ms: ms
        };
        if (v2.compiling === plan.key) v2.compiling = null;
        v2.failedKey = null;
        self.v2SetBake('ok', ms);
        self.v2.log.push('+' + plan.key + ' ' + ms.toFixed(0) + ' ms');
        if (self.v2.log.length > 12) self.v2.log.shift();
        self.forceDraw();
      } catch (err) {
        if (device.popErrorScope) { try { await device.popErrorScope(); } catch (e2) {} }
        if (v2.compiling === plan.key) v2.compiling = null;
        v2.failedKey = plan.key;
        self.v2SetBake('fail', nowMs() - t0);
        console.error('[v2] шейдер не собрался', plan.key, err);
        GE.gpuFail('shader', err, { soft: true });
      }
    })();
  };

  // Привязки пяти проходов варианта: собираются на кадр, чтобы не держать
  // устаревшие группы после смены буферов/текстур (они дёшевы).
  Renderer.prototype.v2Groups = function (v, shadowView, reflView) {
    var d = this.device;
    if (!this.uniformBuffer || !this.v2MatBuf || !this.v2Tex) return null;
    if (!this.viewRastAlbedo || !this.viewRastNormal || !this.viewRastZ ||
      !this.viewRastObjId || !this.viewRastMatId) return null;
    var e = this.faceBufferEntries();
    var geom = d.createBindGroup({ label: 'v2_geom bindings', layout: this.gbufBGL,
      entries: e.concat([
        { binding: 7, resource: this.viewRastAlbedo },
        { binding: 8, resource: this.viewRastNormal },
        { binding: 9, resource: this.viewRastZ },
        { binding: 10, resource: this.viewRastObjId },
        { binding: 11, resource: this.viewRastMatId }
      ]) });
    var mat = d.createBindGroup({ label: 'v2_mat bindings', layout: v.bgl.mat, entries: [
      { binding: 0, resource: { buffer: this.uniformBuffer } },
      { binding: 1, resource: this.viewAlbedo },
      { binding: 2, resource: this.v2Tex.viewObjId },
      { binding: 3, resource: this.v2Tex.viewMatId },
      { binding: 4, resource: { buffer: this.primBuffer } },
      { binding: 5, resource: { buffer: this.v2MatBuf } }
    ] });
    var shadow = d.createBindGroup({ label: 'v2_shadow bindings', layout: this.shadowBGL,
      entries: e.concat([
        { binding: 7, resource: this.viewNormal },
        { binding: 8, resource: this.viewTDyn }
      ]) });
    var refl = d.createBindGroup({ label: 'v2_refl bindings', layout: v.bgl.refl,
      entries: e.concat([
        { binding: 7, resource: this.v2Tex.viewSurface },
        { binding: 8, resource: this.viewNormal },
        { binding: 9, resource: this.viewTDyn },
        { binding: 10, resource: this.skyView },
        { binding: 11, resource: this.sampler }
      ]) });
    var light = d.createBindGroup({ label: 'v2_light bindings', layout: v.bgl.light, entries: [
      { binding: 0, resource: { buffer: this.uniformBuffer } },
      { binding: 1, resource: this.v2Tex.viewSurface },
      { binding: 2, resource: this.viewNormal },
      { binding: 3, resource: this.viewTDyn },
      { binding: 4, resource: shadowView || this.viewShadow },
      { binding: 5, resource: this.skyView },
      { binding: 6, resource: this.sampler },
      { binding: 7, resource: reflView || this.v2Tex.viewRefl }
    ] });
    return { geom: geom, mat: mat, shadow: shadow, refl: refl, light: light };
  };

  // Таблица материалов: запись vec4f (rgb цвет, w — сила отражения) на каждый
  // ненулевой matId. Строится из примитивов, когда сцена упакована заново.
  Renderer.prototype.v2UploadMaterials = function () {
    if (!this.v2 || !this.v2.matDirty || !this.v2MatBuf) return;
    this.v2.matDirty = false;
    if (!this.v2MatData) this.v2MatData = new Float32Array(256 * 4);
    var tab = this.v2MatData;
    tab.fill(0);
    for (var i = 0; i < this.primCount; i++) {
      var w = this.primU32[i * 8 + 3];
      var m = w & 255;
      if (m === 0) continue;
      var o = m * 4;
      if (tab[o] === 0 && tab[o + 1] === 0 && tab[o + 2] === 0) {
        var go = i * PRIM_FLOATS + 28;   // g = восьмой vec4 примитива (цвет)
        tab[o] = this.primData[go];
        tab[o + 1] = this.primData[go + 1];
        tab[o + 2] = this.primData[go + 2];
        tab[o + 3] = 0.0;                // spec: отражения включает рубильник/материал
      }
    }
    this.device.queue.writeBuffer(this.v2MatBuf, 0, tab);
    this.markBuffer('v2mat');
  };

  // Пустой проход очистки текстуры (маска теней, отражения).
  Renderer.prototype.v2Clear = function (encoder, view, value, label) {
    var pass = encoder.beginRenderPass({ label: label, colorAttachments: [
      { view: view, clearValue: value, loadOp: 'clear', storeOp: 'store' }
    ] });
    pass.end();
  };

  // Цепочка v2: геометрия (2 карты id) → материалы → тени (вариант) →
  // модификатор маски (ping-pong) → отражения (перенаправление луча) → свет.
  Renderer.prototype.drawFacesV2 = function (encoder) {
    if (!this.v2Tex || !this.v2Tex.objId) return false;
    var v2 = this.v2;
    var plan = this.v2Plan();
    v2.want = plan.key;
    if (!v2.variants[plan.key]) this.v2Ensure(plan);
    var activeKey = v2.variants[plan.key] ? plan.key : v2.active;
    var v = activeKey ? v2.variants[activeKey] : null;
    if (!v || !v.pipes) return false;
    if ((v.vis ? 1 : 0) !== plan.vis) return false;   // ждём вариант с нужной видимостью
    v2.active = activeKey;
    this.v2UploadMaterials();

    var shadowView = this.viewShadow;
    var reflView = this.v2Tex.viewRefl;
    var g = this.v2Groups(v, shadowView, reflView);
    if (!g) return false;

    // 1) геометрия: albedo, нормаль, расстояние + две карты id
    //    новая видимость (VIS_DEPTH): растр уже в этих картах и в depth-буфере;
    //    проход добивает только аналитику с depth-тестом «меньше-или-равно»
    var useVis = !!v.vis && this.visOn && ((this.paramsU32[35] | 0) & 1024) !== 0;
    if (useVis) {
      this.fullPass(encoder, 'v2geom', 'vis fill', v.pipes.geom, g.geom, [
        { view: this.viewAlbedo, loadOp: 'load', storeOp: 'store' },
        { view: this.viewNormal, loadOp: 'load', storeOp: 'store' },
        { view: this.viewTDyn, loadOp: 'load', storeOp: 'store' },
        { view: this.v2Tex.viewObjId, loadOp: 'load', storeOp: 'store' },
        { view: this.v2Tex.viewMatId, loadOp: 'load', storeOp: 'store' }
      ], {
        view: this.viewRastDepth, depthLoadOp: 'load', depthStoreOp: 'store'
      });
    } else {
      this.fullPass(encoder, 'v2geom', 'v2_geom', v.pipes.geom, g.geom, [
        { view: this.viewAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.viewTDyn, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.v2Tex.viewObjId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.v2Tex.viewMatId, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]);
    }

    // 2) материалы: по двум картам id собрать поверхность (цвет + spec)
    this.fullPass(encoder, 'v2mat', 'v2_mat', v.pipes.mat, g.mat, [
      { view: this.v2Tex.viewSurface, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ]);

    // 3) тени: жёсткие или мягкие по варианту; выключены — маска 1
    var shadowsOn = this.params[36] > 0.5;
    if (shadowsOn && v.pipes.shadow) {
      this.fullPass(encoder, 'shadow', 'v2_shadow', v.pipes.shadow, g.shadow, [
        { view: this.viewShadow, clearValue: { r: 1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]);
    } else {
      this.v2Clear(encoder, this.viewShadow, { r: 1, g: 0, b: 0, a: 0 }, 'v2 shadow (off)');
    }

    // 3b) модификатор: размытие маски теней. Та же программа v2_mod.wgsl дважды:
    //     shadow → modA, modA → modB (ping-pong, читаем одну, пишем другую)
    if (this.v2MaskBlur && shadowsOn && v.pipes.mod) {
      var gm1 = this.device.createBindGroup({ label: 'v2_mod A', layout: v.bgl.mod, entries: [
        { binding: 0, resource: this.viewShadow },
        { binding: 1, resource: { buffer: this.v2ModUBA } }
      ] });
      this.fullPass(encoder, 'v2mod', 'v2_mod blur H', v.pipes.mod, gm1, [
        { view: this.v2Tex.viewModA, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]);
      var gm2 = this.device.createBindGroup({ label: 'v2_mod B', layout: v.bgl.mod, entries: [
        { binding: 0, resource: this.v2Tex.viewModA },
        { binding: 1, resource: { buffer: this.v2ModUBB } }
      ] });
      this.fullPass(encoder, 'v2mod', 'v2_mod blur V', v.pipes.mod, gm2, [
        { view: this.v2Tex.viewModB, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]);
      shadowView = this.v2Tex.viewModB;
    }

    // 4) отражения/перенаправление луча: пишут в свою текстуру; выключены — чёрное
    if (plan.refl) {
      var gr = this.v2Groups(v, shadowView, reflView);
      this.fullPass(encoder, 'v2refl', 'v2_refl', v.pipes.refl, gr.refl, [
        { view: reflView, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
      ]);
    } else {
      this.v2Clear(encoder, reflView, { r: 0, g: 0, b: 0, a: 0 }, 'v2 refl (off)');
    }

    // 5) свет: поверхность + нормаль + расстояние + маска + отражения + небо
    var gl = this.v2Groups(v, shadowView, reflView);
    this.fullPass(encoder, 'light', 'v2_light', v.pipes.light, gl.light, [
      { view: this.viewDyn, clearValue: FACE_CLEAR, loadOp: 'clear', storeOp: 'store' }
    ]);
    return true;
  };

  // Ручное переключение тира в схеме: 2 → 3 → … → 8 → авто; вариант
  // собирается, если его ещё нет в пуле. Возвращает новый уровень (0 — авто).
  Renderer.prototype.v2CycleLevel = function () {
    var cur = this.v2LevelOverride || (this.treeStats && this.treeStats.level) || 4;
    var next = cur + 1;
    if (next > 8) next = 0;     // круг замкнулся — вернуться к автоматике
    this.v2LevelOverride = next;
    this.forceDraw();
    return next;
  };

  // Что показать в узле вариантов схемы.
  Renderer.prototype.v2Info = function () {
    var plan = this.v2Plan();
    var st = this.treeStats || {};
    var keys = Object.keys(this.v2.variants);
    var desc = GE.V2Scale ? GE.V2Scale.describe(plan.level) : { text: String(plan.level) };
    return {
      level: plan.level,
      autoLevel: st.level || plan.level,
      scale: desc.text,
      key: plan.key,
      active: this.v2.active || '',
      compiling: this.v2.compiling || '',
      variants: keys,
      objects: st.groups || 0,
      leavesUsed: st.leavesUsed || 0,
      steps: plan.level * plan.level,
      autoDown: !!this.v2AutoDown,
      override: this.v2LevelOverride || 0
    };
  };


  // один полноэкранный проход (общий код всех проходов): метки времени,
  // описание целей, один вызов draw(3)
  Renderer.prototype.fullPass = function (encoder, stage, label, pipe, group, attachments, depth) {
    this.stampStage(stage, 0, encoder, null);
    var desc = { label: label, colorAttachments: attachments };
    if (depth) desc.depthStencilAttachment = depth;
    var tw = this.timingWrites(stage);
    if (tw) desc.timestampWrites = tw;
    var pass = encoder.beginRenderPass(desc);
    this.stampStage(stage, 0, encoder, pass);
    pass.setPipeline(pipe);
    pass.setBindGroup(0, group);
    pass.draw(3);
    this.stampStage(stage, 1, encoder, pass);
    pass.end();
    this.stampStage(stage, 1, encoder, null);
  };

  // gbuf: три цели — albedo (цвет + маска неба), нормаль, расстояние (= z-буфер граней)
  Renderer.prototype.drawGbuf = function (encoder, pipes) {
    if (!this.gbufGroup) this.rebuildGroups();
    if (!this.gbufGroup || !this.viewAlbedo || !this.viewNormal || !this.viewTDyn) return;
    this.fullPass(encoder, 'gbuf', 'gbuf', pipes.gbuf, this.gbufGroup, [
      { view: this.viewAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' },
      { view: this.viewNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      { view: this.viewTDyn, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ]);
  };

  // shadow: маска теней по нормали и расстоянию (1 — свет проходит, 0 — тень)
  Renderer.prototype.drawShadow = function (encoder, pipes) {
    if (!this.shadowGroup) this.rebuildGroups();
    if (!this.shadowGroup || !this.viewShadow) return;
    this.fullPass(encoder, 'shadow', 'shadow', pipes.shadow, this.shadowGroup, [
      { view: this.viewShadow, clearValue: { r: 1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ]);
  };

  // light: свет и дымка в слой граней (faces: освещённый цвет + маска неба)
  Renderer.prototype.drawLight = function (encoder, pipes) {
    if (!this.lightGroup) this.rebuildGroups();
    if (!this.lightGroup || !this.viewDyn) return;
    this.fullPass(encoder, 'light', 'light', pipes.light, this.lightGroup, [
      { view: this.viewDyn, clearValue: FACE_CLEAR, loadOp: 'clear', storeOp: 'store' }
    ]);
  };

  // пустые слои граней (пока шейдеры печутся или не собрались): сборка видит
  // «здесь небо», а проход рёбер не берёт расстояния от прошлого кадра
  Renderer.prototype.clearFaceLayers = function (encoder) {
    if (!this.viewDyn || !this.viewTDyn) return;
    var att = [
      { view: this.viewDyn, clearValue: FACE_CLEAR, loadOp: 'clear', storeOp: 'store' },
      { view: this.viewTDyn, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ];
    if (this.viewAlbedo) att.push({ view: this.viewAlbedo, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' });
    if (this.viewNormal) att.push({ view: this.viewNormal, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' });
    if (this.viewShadow) att.push({ view: this.viewShadow, clearValue: { r: 1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' });
    var pass = encoder.beginRenderPass({ label: 'faces (empty)', colorAttachments: att });
    pass.end();
  };

  // Проход одного компонента рёбер (shaders/wire_round.wgsl, wire_poly.wgsl,
  // wire_box.wgsl) в СВОИ текстуры: свой кадр и свой z-буфер, читает z-буфер граней.
  // Выключенный компонент или ещё не собранный пайплайн дают пустые цели.
  Renderer.prototype.drawWireComp = function (encoder, which) {
    var cap = WIRE_CAP[which];
    var colorView = this['view' + cap + 'Dyn'];
    var distView = this['view' + cap + 'ZDyn'];
    if (!colorView || !distView) return;
    if (!this.wireCompWanted(which)) {
      this.clearPair(encoder, colorView, distView, 'wire ' + which + ' (off)');
      return;
    }
    if (!this.wirePipe[which]) {
      this.addWirePass(which);             // собирается — этот кадр без этой компоненты
      this.clearPair(encoder, colorView, distView, 'wire ' + which + ' (waiting)');
      return;
    }
    var group = this.wireCompGroupDyn[which];
    if (!group) { this.refreshWireGroups(); group = this.wireCompGroupDyn[which]; }
    if (!group) return;
    this.fullPass(encoder, 'wire' + cap, 'wire ' + which, this.wirePipe[which], group, [
      { view: colorView, clearValue: WIRE_CLEAR, loadOp: 'clear', storeOp: 'store' },
      { view: distView, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ]);
  };

  // Проход рёбер: три компонента (каждый в свои текстуры), затем сборка
  // (shaders/wire_merge.wgsl) — она выбирает компонент с лучшим покрытием и пишет
  // итоговый слой в СВОИ текстуры (wire/wireZ).
  Renderer.prototype.drawWire = function (encoder) {
    if (!this.wantWires()) return;
    var colorView = this.viewWireDyn;
    var distView = this.viewTWireDyn;
    var i;
    for (i = 0; i < WIRE_PARTS.length; i++) this.drawWireComp(encoder, WIRE_PARTS[i]);
    if (!this.wirePipe.merge) {
      this.addWirePass('merge');           // собирается — итоговый слой пуст
      this.clearWire(encoder, colorView, distView);
      return;
    }
    var group = this.wireMergeGroupDyn;
    if (!group) { this.refreshWireGroups(); group = this.wireMergeGroupDyn; }
    if (!group) return;
    this.fullPass(encoder, 'wireMerge', 'wire merge', this.wirePipe.merge, group, [
      { view: colorView, clearValue: WIRE_CLEAR, loadOp: 'clear', storeOp: 'store' },
      { view: distView, clearValue: { r: -1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }
    ]);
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
  // в counts.w: 7 — round, 8 — poly, 9 — box; вид тел — биты 1–3:
  // 1 — каркас примитивов, 2 — коробки дерева, 3 — рёбра сетки).
  //   round — сферы и тела вращения (бит 1);
  //   poly  — кубы/прямоугольники (бит 1) и рёбра сеток (бит 3);
  //   box   — коробки дерева (бит 2).
  Renderer.prototype.wireCompWanted = function (which) {
    var flags = this.paramsU32[35] | 0;
    if (which === 'round') return (flags & 128) !== 0 && (flags & 2) !== 0;
    if (which === 'poly') return (flags & 256) !== 0 && (flags & 10) !== 0;
    if (which === 'box') return (flags & 512) !== 0 && (flags & 4) !== 0;
    return false;
  };

  // Есть ли что рисовать линиями (ни одна компонента не запущена — проход не идёт).
  // Растровые рёбра моделей (бит 11) — тоже повод запустить сборку рёбер.
  Renderer.prototype.wantWires = function () {
    var flags = this.paramsU32[35] | 0;
    if ((flags & 2048) !== 0) return true;
    return this.wireCompWanted('round') || this.wireCompWanted('poly') ||
      this.wireCompWanted('box');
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
  Renderer.prototype.present = function (encoder, group, which) {
    this.shown = which || 'dyn';
    this.screenSet = which || 'dyn';
    if (this.presentView(encoder)) return;
    this.drawScreen(encoder, this.presentPipeline, group);
  };

  // ---- сглаживание граней перед сборкой кадра (shaders/v2_aa.wgsl) --------
  // Пайплайн собирается только когда сглаживание включили (как небо):
  // выключенный шейдер при запуске не компилируется.
  Renderer.prototype.ensureAAPipeline = async function () {
    if (this.aaPipeline || this.aaBaking || this.aaFailed) return;
    var device = this.device;
    this.aaBaking = true;
    var t0 = nowMs();
    this.setBake('v2aa', 'baking');
    try {
      var code = await GE.loadShader('./shaders/v2_aa.wgsl');
      var aaModule = await GE.shaderModule(device, code, 'v2_aa.wgsl');
      await GE.assertCompiles(aaModule, 'v2_aa.wgsl', true);
      // раскладка: грани (цвет+маска неба), их расстояния, нормали и параметры
      // кадра (лучи через центры пикселей)
      var FR = GPUShaderStage.FRAGMENT;
      this.aaBGL = device.createBindGroupLayout({ label: 'v2_aa', entries: [
        { binding: 0, visibility: FR, texture: { sampleType: 'float' } },
        { binding: 1, visibility: FR, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: FR, texture: { sampleType: 'float' } },
        { binding: 3, visibility: FR, buffer: { type: 'uniform' } }
      ] });
      this.aaLayout = device.createPipelineLayout({ label: 'v2_aa', bindGroupLayouts: [this.aaBGL] });
      this.aaPipeline = await this.createPipeline({
        label: 'v2_aa',
        layout: this.aaLayout,
        vertex: { module: aaModule, entryPoint: 'vs_main' },
        fragment: { module: aaModule, entryPoint: 'fs_main', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' }
      });
      this.aaBaking = false;
      this.aaFailed = false;
      this.setBake('v2aa', 'ok', nowMs() - t0);
      this.forceDraw();
    } catch (err) {
      this.aaBaking = false;
      this.aaPipeline = null;
      this.aaFailed = true;
      this.setBake('v2aa', 'fail', nowMs() - t0);
      console.error('[v2_aa] шейдер не собрался', err);
      GE.gpuFail('shader', err, { soft: true });
    }
  };

  // Проход сглаживания: слой граней + их расстояния → своя текстура (texAA).
  // Зовётся после граней и рёбер, перед сборкой; сборка при включённом
  // рубильнике читает именно результат (bgPresentAA). Есть что сглаживать
  // только если грани в этом кадре действительно рисовались (facesFresh).
  Renderer.prototype.runAA = function (encoder) {
    this.aaDone = false;
    if (!this.v2AA || !this.facesFresh) return;
    if (!this.viewDyn || !this.viewTDyn || !this.viewAA || !this.viewNormal) return;
    if (!this.aaPipeline || !this.aaBGL) {
      // первый заход после включения: собираем пайплайн; пока его нет,
      // кадр идёт без сглаживания (следующий — со сглаживанием)
      this.ensureAAPipeline();
      return;
    }
    var g = this.device.createBindGroup({ label: 'v2_aa', layout: this.aaBGL, entries: [
      { binding: 0, resource: this.viewDyn },
      { binding: 1, resource: this.viewTDyn },
      { binding: 2, resource: this.viewNormal },
      { binding: 3, resource: { buffer: this.uniformBuffer } }
    ] });
    this.fullPass(encoder, 'v2aa', 'v2_aa', this.aaPipeline, g, [
      { view: this.viewAA, clearValue: FACE_CLEAR, loadOp: 'clear', storeOp: 'store' }
    ]);
    this.aaDone = true;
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

  // кадр движения: грани — в свой набор текстур (gbuf → shadow → light),
  // рёбра — в свой набор по z-буферу граней, небо — если устарело,
  // затем сборка слоёв на экран.
  Renderer.prototype.render = function () {
    this.ensureTextures();
    this.ensureSky(this.dynW, this.dynH);   // группы сборки пересоберутся сами, если размер сменился
    this.setParams(this.dynW, this.dynH);   // один раз на команду: все проходы читают одни числа
    var encoder = this.device.createCommandEncoder({ label: 'frame' });
    this.timingBegin(encoder);
    if (this.skyKey !== this.skyKeyNow()) this.drawSky(encoder);
    this.drawRasterFaces(encoder);
    this.drawRasterEdges(encoder);
    this.facesFresh = false;          // грани ещё не рисовались в этом кадре
    this.drawFaces(encoder);
    this.drawWire(encoder);
    // сглаживание граней до сборки: смягчает ступеньки краёв (лесенки),
    // особенно заметные при масштабе кадра меньше 1
    this.aaDone = false;
    if (this.v2AA) this.runAA(encoder);
    this.present(encoder, (this.aaDone && this.bgPresentAA) ? this.bgPresentAA : this.bgPresentDyn, 'dyn');
    this.submit(encoder);
  };

  // ---- промежуточные текстуры: показать, ничего не перерисовывая -------------
  // У каждого прохода своя текстура (см. шапку файла): небо, кадр движения,
  // геометрический буфер (albedo, нормаль, расстояние), маска теней и буферы
  // расстояний рёбер.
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
  //   mask  — маска (r8unorm, серым): тень или маска неба;
  //   normal — нормаль (rgba16float): показ картой нормалей 0.5 + 0.5·n;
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

  // полуточность (float16, формат rgba16float) → число: карта нормалей в узле схемы
  function halfVal(h) {
    var s = (h & 0x8000) ? -1 : 1;
    var e = (h >> 10) & 0x1f;
    var f = h & 0x3ff;
    if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + f / 1024);
  }

  // что вообще есть в текстурах: id, надпись, откуда брать, как читать.
  // by — файл шейдера, который сюда пишет: по нему видно, чья это картинка.
  // Список НЕЗАВИСИМ от схемы в панели (js/ui/textures.js → NODES): схема его
  // описывает, а чего она не описала — видно отдельным рядом «не на схеме»
  Renderer.prototype.previewSources = function () {
    return [
      { id: 'sky', label: 'game-engine.texSky', fb: 'sky texture', by: 'sky.wgsl',
        tex: 'skyTex', kind: 'color', upd: 'ondemand' },
      { id: 'albedo', label: 'game-engine.texAlbedo',
        fb: 'gbuf: albedo + sky mask (moving frame)', by: 'gbuf.wgsl',
        tex: 'texAlbedo', kind: 'color', upd: 'frame' },
      { id: 'normal', label: 'game-engine.texNormal',
        fb: 'gbuf: world normal (moving frame)', by: 'gbuf.wgsl',
        tex: 'texNormal', kind: 'normal', upd: 'frame' },
      { id: 'facesZ', label: 'game-engine.texFacesZ',
        fb: 'gbuf: distance, z-buffer (moving frame)', by: 'gbuf.wgsl',
        tex: 'texTDyn', kind: 'depth', upd: 'frame' },
      { id: 'shadow', label: 'game-engine.texShadow',
        fb: 'shadow mask: 1 lit, 0 in shadow (moving frame)', by: 'shadow.wgsl',
        tex: 'texShadow', kind: 'mask', upd: 'frame' },
      { id: 'faces', label: 'game-engine.texFaces',
        fb: 'faces: lit colour + sky mask (moving frame)', by: 'light.wgsl',
        tex: 'texDyn', kind: 'color', upd: 'frame' },
      { id: 'facesAA', label: 'game-engine.texFacesAA',
        fb: 'faces: anti-aliased colour + sky mask (moving frame)', by: 'v2_aa.wgsl',
        tex: 'texAA', kind: 'color', upd: 'frame' },
      { id: 'surface', label: 'game-engine.texSurface',
        fb: 'v2_mat: material colour + reflection strength (moving frame)', by: 'v2_mat.wgsl',
        tex: 'texV2Surface', kind: 'color', upd: 'frame' },
      { id: 'refl', label: 'game-engine.texRefl',
        fb: 'v2_refl: reflected ray colour × mask (moving frame)', by: 'v2_refl.wgsl',
        tex: 'texV2Refl', kind: 'color', upd: 'frame' },
      { id: 'rastAlbedo', label: 'game-engine.texRastAlbedo',
        fb: 'raster: model albedo (moving frame)', by: 'raster.wgsl',
        tex: 'texRastAlbedo', kind: 'color', upd: 'frame' },
      { id: 'rastNormal', label: 'game-engine.texRastNormal',
        fb: 'raster: model normal, flat faces (moving frame)', by: 'raster.wgsl',
        tex: 'texRastNormal', kind: 'normal', upd: 'frame' },
      { id: 'rastZ', label: 'game-engine.texRastZ',
        fb: 'raster: model distance, z-buffer (moving frame)', by: 'raster.wgsl',
        tex: 'texRastZ', kind: 'depth', upd: 'frame' },
      { id: 'rastEdges', label: 'game-engine.texRastEdges',
        fb: 'raster edges: colour x cover + sky mask (moving frame)', by: 'wire_raster.wgsl',
        tex: 'texRastColor', kind: 'color', upd: 'frame' },
      { id: 'rastEdgesZ', label: 'game-engine.texRastEdgesZ',
        fb: 'raster edges: distance, z-buffer (moving frame)', by: 'wire_raster.wgsl',
        tex: 'texRastColorZ', kind: 'depth', upd: 'frame' },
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
        tex: 'texTWireDyn', kind: 'depth', upd: 'frame' }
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
        role: 'game-engine.bufPrimRole', roleFb: 'binding 1 · read by gbuf.wgsl, shadow.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufPrim1', fb: 'one primitive = 8 vec4 (128 B)' },
          { key: 'game-engine.bufPrim2', fb: 'kind: sphere, box, cone, cylinder, plane, rect, model' },
          { key: 'game-engine.bufPrim3', fb: 'shape geometry: centre, radius, axes, half-sizes' },
          { key: 'game-engine.bufPrim4', fb: 'colour, face flag, matId · modelId · type' }
        ] },
      { id: 'csg', buffer: 'csgBuffer', bytes: size(this.csgBuffer),
        label: 'game-engine.bufCsg', fb: 'csg · storage',
        role: 'game-engine.bufCsgRole', roleFb: 'binding 2 · read by gbuf.wgsl and shadow.wgsl',
        items: [
          { key: 'game-engine.bufCsg1', fb: 'flat postfix boolean program' },
          { key: 'game-engine.bufCsg2', fb: 'instruction = 2 u32 (8 B): op and argument' },
          { key: 'game-engine.bufCsg3', fb: 'cap 131072 instructions' }
        ] },
      { id: 'models', buffer: 'modelsBuffer', bytes: size(this.modelsBuffer),
        label: 'game-engine.bufModels', fb: 'models · storage',
        role: 'game-engine.bufModelsRole', roleFb: 'binding 3 · read by gbuf.wgsl, shadow.wgsl and wire_*.wgsl',
        items: [
          { key: 'game-engine.bufModels1', fb: 'headers of 255 models: 2 vec4 each' },
          { key: 'game-engine.bufModels2', fb: 'vertices (pos, normal), triangle indices, BVH nodes' },
          { key: 'game-engine.bufModels3', fb: 'grows with loaded models, cap 32 MB' }
        ] },
      { id: 'wires', buffer: 'wireBuffer', bytes: size(this.wireBuffer),
        label: 'game-engine.bufWires', fb: 'wires · storage',
        role: 'game-engine.bufWiresRole', roleFb: 'binding 4 · read by wire_*.wgsl',
        items: [
          { key: 'game-engine.bufWires1', fb: 'debug wireframe overlays: 1024 records × 96 B' },
          { key: 'game-engine.bufWires2', fb: 'kind and width in px, centre and radius' },
          { key: 'game-engine.bufWires3', fb: 'three axes with half-sizes, colour, top radius' }
        ] },
      { id: 'nodes', buffer: 'nodeBuffer', bytes: size(this.nodeBuffer),
        label: 'game-engine.bufNodes', fb: 'tree nodes · storage',
        role: 'game-engine.bufNodesRole', roleFb: 'binding 5 · read by gbuf.wgsl and shadow.wgsl',
        items: [
          { key: 'game-engine.bufNodes1', fb: 'box tree: 2 vec4 per node' },
          { key: 'game-engine.bufNodes2', fb: 'node origin (relative to scene start) + depth' },
          { key: 'game-engine.bufNodes3', fb: 'box size + node kind' }
        ] },
      { id: 'nodeAux', buffer: 'nodeAuxBuffer', bytes: size(this.nodeAuxBuffer),
        label: 'game-engine.bufNodeAux', fb: 'tree aux · storage',
        role: 'game-engine.bufNodeAuxRole', roleFb: 'binding 6 · read by gbuf.wgsl and shadow.wgsl',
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
      { id: 'rastList', buffer: 'rasterListBuffer', bytes: size(this.rasterListBuffer),
        label: 'game-engine.bufRastList', fb: 'raster list · storage',
        role: 'game-engine.bufRastListRole', roleFb: 'binding 7 · read by raster.wgsl and wire_raster.wgsl',
        items: [
          { key: 'game-engine.bufRastList1', fb: 'model instances for draw calls: a wire record index per instance' },
          { key: 'game-engine.bufRastList2', fb: 'instances of one model go together: one draw call per model' }
        ] },
      { id: 'service', bytes: service,
        label: 'game-engine.bufService', fb: 'service · staging',
        role: 'game-engine.bufServiceRole', roleFb: 'no bindings: timestamps and preview readback',
        items: [
          { key: 'game-engine.bufService1', fb: 'timestamps: 20 marks, resolve + read (168 B each)' },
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
      var bpp = TEX_BPP[t.format] || 4;                  // байт на пиксель формата текстуры
      var bpr = Math.ceil(t.width * bpp / 256) * 256;   // строки выравниваются на 256 Б
      var rows = Math.max(1, Math.ceil(t.height / step));
      var e = { tex: t, w: t.width, h: t.height, step: step, bpr: bpr, rows: rows,
        bpp: bpp, fmt: t.format, base: 0, bytes: bpr * rows };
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
      } else if (src.kind === 'normal') {
        // нормаль хранится в rgba16float (четыре полуточности на пиксель): в узел
        // схемы она идёт обычной картой нормалей 0.5 + 0.5·n
        var rawU16 = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
        var anyN = false;
        for (var y3 = 0; y3 < oh; y3++) {
          var off3 = (base + y3 * bpr) >> 1;
          for (var x3 = 0; x3 < ow; x3++) {
            var o3 = off3 + Math.min(w - 1, x3 * step) * 4;
            var nx = halfVal(rawU16[o3]), ny = halfVal(rawU16[o3 + 1]), nz = halfVal(rawU16[o3 + 2]);
            var q3 = (y3 * ow + x3) * 4;
            if (!anyN && (nx !== 0 || ny !== 0 || nz !== 0)) anyN = true;
            pix[q3] = (nx * 0.5 + 0.5) * 255;
            pix[q3 + 1] = (ny * 0.5 + 0.5) * 255;
            pix[q3 + 2] = (nz * 0.5 + 0.5) * 255;
            pix[q3 + 3] = 255;
          }
        }
        empty = !anyN;
      } else if (src.kind === 'mask') {
        // маска r8unorm (тень): один байт на пиксель, серым
        var anyM = false;
        for (var y4 = 0; y4 < oh; y4++) {
          var off4 = base + y4 * bpr;
          for (var x4 = 0; x4 < ow; x4++) {
            var c4 = raw[off4 + Math.min(w - 1, x4 * step)];
            var q4 = (y4 * ow + x4) * 4;
            if (c4 !== 0) anyM = true;
            pix[q4] = c4; pix[q4 + 1] = c4; pix[q4 + 2] = c4; pix[q4 + 3] = 255;
          }
        }
        empty = !anyM;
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
            pix[q] = rr; pix[q + 1] = c1; pix[q + 2] = bb; pix[q + 3] = 255;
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
    // против z-буфера граней, мягкий край линии — по её маске.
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
    var gf = facesOn ? got.faces : null;
    var gfz = facesOn ? got.facesZ : null;
    var gw = wireOn ? got.wire : null;
    var gwz = wireOn ? got.wireZ : null;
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
