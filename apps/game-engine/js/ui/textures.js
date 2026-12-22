/* textures.js — раздел панели «промежуточные текстуры»: блок-схема всего рендера.
   Что нарисовал каждый проход, лежит в своей текстуре (см. js/gfx/renderer.js).

   Как читается схема (слева направо, в порядке выполнения): выполнение
   линейное (renderer.render()), и проходы в NODES идут в этом же порядке;
     • слева — столбец буферов GPU (storage, uniform, служебные): картинки у
       них нет, вместо неё список данных и размер (сколько байт занимает);
     • дальше слева направо проход за проходом: sky.wgsl → небо; raster.wgsl /
       wire_raster.wgsl → карты растеризатора; gbuf.wgsl → albedo, нормаль,
       расстояние (z-буфер); shadow.wgsl → маска теней; light.wgsl → грани;
       wire_round.wgsl / wire_poly.wgsl / wire_box.wgsl → текстуры компонентов
       рёбер; wire_merge.wgsl → итоговые рёбра; blit.wgsl → экран;
     • текстуры стоят столбцом СПРАВА от своего материнского прохода, а сам
       проход — по середине высоты этого столбца; все станции (проход +
       его текстуры) выровнены по общей горизонтальной оси.
     В шапке каждого узла-буфера и узла-текстуры — сколько места он занимает;
     сумма всех размеров (буферы + текстуры) = занятая видеопамять, она же в
     заголовке раздела. На узлах шейдеров — выключатели и значок сборки (печётся ✓ провал).

   Раздел раскрывается на весь экран (плашка-заголовок кликабельна по всей
   ширине); схема лежит на поле, которое можно двигать: левая кнопка мыши на
   пустом месте тянет поле (pan), колесо мыши — зум к курсору (0.4×–2×).
   Масштаб — CSS zoom, а не transform: буквы остаются чёткими. Текст в узлах
   выделяется мышью. Клик по узлу подсвечивает связи от него и к нему;
   в правом верхнем углу строки состояния — номер кадра, fps и время кадра,
   занятая видеопамять. Поле условно бесконечное, граница — когда самый крайний
   узел доведён до середины поля. В правом верхнем углу — окно основного вида (живая картинка холста
   движка), его размер меняется за левый нижний угол. В левом нижнем углу —
   кнопка фокуса на узле «экран» (зум 1×), «?» со справкой (три абзаца,
   открывается по нажатию) и рядом с ним кнопка паузы движка.

   Значок у имени текстуры говорит, когда она обновляется:
     ↻ кадр    — каждый отрисованный кадр;
     ⏱ треб.   — по требованию (небо: камера, солнце, размер слоя);
     ▦ плитки  — копится между кадрами (полный кадр на паузе).

   Клик по текстуре показывает её НА ВЕСЬ ЭКРАН вместо финального кадра (тот же
   размер и пропорции полотна, обновляется каждый кадр); повторный клик по ней —
   вернуть финальный кадр. Клик по узлу «экран» — тоже финальный кадр. Подпись
   показа — в отладочной строке поверх кадра.

   Все миниатюры обновляются КАЖДЫЙ ОТРИСОВАННЫЙ КАДР (пока раздел раскрыт):
   холст движка зовёт frame() после кадра, забор идёт одним буфером и одним
   ожиданием. Свёрнут раздел — ни одной копии. Сцена не перерисовывается:
   текстуры копируются (copyTextureToBuffer) и раскладываются по пикселям.

   Связи разведены шинами (принцип конвейера в Factorio) и не проходят под
   узлами: у буфера/текстуры один ствол; если следующий справа проход читает
   её — короткая ветка сразу в него, остальные потребители уходят в шину —
   горизонтальную дорожку над станцией (верхняя шина) или под ней (нижняя,
   только рёберные данные: rastEdges* и wire_*), а из шины к проходу идёт
   вертикальное ответвление в его верхний/нижний край. Связи «проход → его
   текстуры» остаются короткими ветками вправо. Цвет ствола — по виду
   источника (буфер/текстура), выделение подсвечивает и ствол, и ветки.

   ПРАВИЛО (то же — в README, «Промежуточные текстуры»): новый проход или
   новая текстура — это новый узел в NODES (id, вид, подпись, тумблеры)
   плюс запись в LINKS (что проход читает и что пишет); для текстуры — ещё запись
   в renderer.previewSources (id, tex, kind, upd). Новый проход ставится в NODES
   в нужное место ПОРЯДКА ВЫПОЛНЕНИЯ (как в renderer.render()), его выходные
   текстуры перечисляются в LINKS[pass].out — layoutGraph() сам поставит его
   столбец, столбец текстур справа и выровняет по середине. Координат, стрелок
   и разметки руками не рисуется. Текстура, которой нет узлом в NODES, не
   пропадает — она падает в пунктирный ряд «не на схеме» как напоминание. */
(function (GE) {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';

  // ---- сетка схемы ---------------------------------------------------------
  var CELL_W = 256;      // ширина узла
  var COL_GAP = 92;      // зазор между столбцами: в нём идут стрелки
  var ROW_GAP = 26;      // зазор между узлами в столбце
  var PAD = 28;
  var ZOOM_MIN = 0.4, ZOOM_MAX = 2.0;   // пределы зума колёсиком

  // Узлы схемы. kind:
  //   pass — шейдер-проход (связи — в LINKS; bake — чей значок сборки,
  //          toggles — строки с тумблерами внизу узла, как у нод Blender);
  //   tex  — текстура (id совпадает с id в renderer.previewSources);
  //   buf  — буфер GPU (id совпадает с id в renderer.bufferSources): список
  //          данных и размер вместо картинки;
  //   stat — блок-счётчик растеризатора: сколько моделей, экземпляров, вызовов draw,
  //          треугольников, рёбер-линий и вершин уходит в draw за кадр
  //          (renderer.rasterStats); картинки и связей у него нет;
  //   screen — экран, финальный рендер.
  // Место на поле здесь НЕ задаётся: проходы идут в NODES в порядке выполнения
  // (как вызовы в renderer.render()), а текстуры справа от материнского прохода
  // расставляет layoutGraph() по LINKS[pass].out. near — для узла без связей
  // (счётчик растеризатора): встать под своим проходом в том же столбце.
  var NODES = [
    // источники: буферы GPU (слева от всех проходов)
    { id: 'prim', kind: 'buf' },
    { id: 'csg', kind: 'buf' },
    { id: 'models', kind: 'buf' },
    { id: 'params', kind: 'buf' },
    { id: 'wires', kind: 'buf' },
    { id: 'nodes', kind: 'buf' },
    { id: 'nodeAux', kind: 'buf' },
    { id: 'rastList', kind: 'buf' },
    { id: 'service', kind: 'buf' },
    // поток данных идёт слева направо: проход → его текстуры → следующий проход
    { id: 'skyP', kind: 'pass', label: 'sky.wgsl', bake: 'sky', stage: 'sky',
      role: 'game-engine.tfSkyPass', roleFb: 'sky: gradient, sun, stars',
      toggles: [{ key: 'sky', label: 'game-engine.skyBox', fb: 'sky', main: true }] },
    // небо (по требованию) и растеризатор моделей (шаг 2)
    { id: 'sky', kind: 'tex' },
    { id: 'rasterP', kind: 'pass', label: 'raster.wgsl', bake: 'raster', stage: 'raster',
      role: 'game-engine.tfRasterPass', roleFb: 'rasterizer: models as triangles into albedo, normal, distance',
      toggles: [
        { key: 'facesRaster', label: 'game-engine.facesRasterOn', fb: 'faces: rasterizer', main: true },
        { key: 'edgesRaster', label: 'game-engine.edgesRasterOn', fb: 'model edges: rasterizer' }
      ] },
    { id: 'rasterWireP', kind: 'pass', label: 'wire_raster.wgsl', bake: 'raster', stage: 'rasterEdge',
      role: 'game-engine.tfRasterWirePass', roleFb: 'rasterizer: model edges as screen quads into own colour and distance' },
    { id: 'rasterStat', kind: 'stat', near: 'rasterP' },
    // слой 2 (элементы BVH): движок v2 — геометрия с двумя картами id, материалы,
    // тени (вариант сборки), модификатор маски (ping-pong), отражения, свет
    { id: 'v2geomP', kind: 'pass', label: 'v2_geom.wgsl', bake: 'v2geom', stage: 'v2geom',
      role: 'game-engine.tfV2GeomPass',
      roleFb: 'layer 2: geometry → albedo, normal, distance, objectId, materialId',
      toggles: [
        { key: 'faces', label: 'game-engine.facesOn', fb: 'faces', main: true },
        { key: 'v2', label: 'game-engine.v2On', fb: 'v2 core (2.0)' },
        { key: 'vis', label: 'game-engine.visOn', fb: 'visibility: raster + depth fill' }
      ] },
    { id: 'v2var', kind: 'stat', varNode: true, near: 'v2geomP' },
    { id: 'v2matP', kind: 'pass', label: 'v2_mat.wgsl', bake: 'v2mat', stage: 'v2mat',
      role: 'game-engine.tfV2MatPass',
      roleFb: 'materials: objectId + materialId → surface (colour + reflection strength)' },
    { id: 'v2shadowP', kind: 'pass', label: 'v2_shadow.wgsl', bake: 'v2shadow', stage: 'shadow',
      role: 'game-engine.tfV2ShadowPass',
      roleFb: 'shadows: hard or soft (compile-time variant) → shadow mask',
      toggles: [
        { key: 'shadows', label: 'game-engine.shadows', fb: 'shadows' },
        { key: 'v2Soft', label: 'game-engine.v2Soft', fb: 'soft shadows (4 rays)' }
      ] },
    { id: 'v2modP', kind: 'pass', label: 'v2_mod.wgsl', bake: 'v2mod', stage: 'v2mod',
      role: 'game-engine.tfV2ModPass',
      roleFb: 'modifier: one texture in, another out (ping-pong), reusable on any mask',
      toggles: [
        { key: 'v2MaskBlur', label: 'game-engine.v2MaskBlur', fb: 'blur shadow mask (ping-pong)' }
      ] },
    { id: 'v2reflP', kind: 'pass', label: 'v2_refl.wgsl', bake: 'v2refl', stage: 'v2refl',
      role: 'game-engine.tfV2ReflPass',
      roleFb: 'redirect ray from a surface: reflection → refl texture (mask + colour)',
      toggles: [
        { key: 'v2Refl', label: 'game-engine.v2Refl', fb: 'reflections everywhere' }
      ] },
    { id: 'v2lightP', kind: 'pass', label: 'v2_light.wgsl', bake: 'v2light', stage: 'light',
      role: 'game-engine.tfV2LightPass',
      roleFb: 'light: surface + normal + shadow + reflections + sky → faces' },
    // сглаживание краёв фигур перед сборкой: нормаль + расстояние → доля площади края
    { id: 'v2aaP', kind: 'pass', label: 'v2_aa.wgsl', bake: 'v2aa', stage: 'v2aa',
      role: 'game-engine.tfV2AAPass',
      roleFb: 'anti-aliasing of figure edges: silhouette and crease area fraction from normal and depth',
      toggles: [
        { key: 'v2AA', label: 'game-engine.v2AA', fb: 'anti-aliasing of figure edges (normal + depth)' }
      ] },
    // текстуры граней (кадр движения) — геометрический буфер, id, поверхность, тень, свет
    { id: 'albedo', kind: 'tex' },
    { id: 'normal', kind: 'tex' },
    { id: 'facesZ', kind: 'tex' },
    { id: 'surface', kind: 'tex' },
    { id: 'shadow', kind: 'tex' },
    { id: 'refl', kind: 'tex' },
    { id: 'faces', kind: 'tex' },
    { id: 'facesAA', kind: 'tex' },
    // карты растеризатора: сцена (albedo, нормаль, расстояние) и рёбра (цвет, расстояние)
    { id: 'rastAlbedo', kind: 'tex' },
    { id: 'rastNormal', kind: 'tex' },
    { id: 'rastZ', kind: 'tex' },
    { id: 'rastEdges', kind: 'tex' },
    { id: 'rastEdgesZ', kind: 'tex' },
    // три компонента прохода рёбер + их текстуры
    { id: 'wireRoundP', kind: 'pass', label: 'wire_round.wgsl',
      bake: 'wireRound', stage: 'wireRound',
      role: 'game-engine.tfWireRoundPass', roleFb: 'curved lines: rings and silhouettes of spheres and bodies of revolution',
      toggles: [
        { key: 'wireRound', label: 'game-engine.wireRoundOn', fb: 'curved lines pass', main: true },
        { key: 'wirePrims', label: 'game-engine.wirePrims', fb: 'primitive wireframe' }
      ] },
    { id: 'wirePolyP', kind: 'pass', label: 'wire_poly.wgsl',
      bake: 'wirePoly', stage: 'wirePoly',
      role: 'game-engine.tfWirePolyPass', roleFb: 'polygons: cubes, rectangles, mesh edges',
      toggles: [
        { key: 'wirePoly', label: 'game-engine.wirePolyOn', fb: 'polygons pass', main: true },
        { key: 'wireMesh', label: 'game-engine.wireMesh', fb: 'model wireframe' }
      ] },
    { id: 'wireBoxP', kind: 'pass', label: 'wire_box.wgsl',
      bake: 'wireBox', stage: 'wireBox',
      role: 'game-engine.tfWireBoxPass', roleFb: 'boxes: scene tree boxes',
      toggles: [
        { key: 'wireBox', label: 'game-engine.wireBoxOn', fb: 'boxes pass', main: true },
        { key: 'wireBoxes', label: 'game-engine.wireBoxes', fb: 'tree boxes' }
      ] },
    // текстуры компонентов — по паре на компонент (цвет+маска и z-буфер)
    { id: 'wireRound', kind: 'tex' },
    { id: 'wireRoundZ', kind: 'tex' },
    { id: 'wirePoly', kind: 'tex' },
    { id: 'wirePolyZ', kind: 'tex' },
    { id: 'wireBox', kind: 'tex' },
    { id: 'wireBoxZ', kind: 'tex' },
    // сборка рёбер (wire_merge.wgsl) — соединяет выходы трёх компонентов
    { id: 'wireMergeP', kind: 'pass', label: 'wire_merge.wgsl',
      bake: 'wireMerge', stage: 'wireMerge',
      role: 'game-engine.tfWireMergePass', roleFb: 'assembly of edges: best cover of the three components, own z-buffer',
      toggles: [
        { key: 'edges', label: 'game-engine.edgesOn', fb: 'edges', main: true },
        { key: 'wireNoDepth', label: 'game-engine.wireNoDepth', fb: 'edges through bodies' }
      ] },
    // итоговые текстуры рёбер (кадр движения)
    { id: 'wire', kind: 'tex' },
    { id: 'wireZ', kind: 'tex' },
    // blit.wgsl (сборка) и буфер шкалы расстояний view
    { id: 'presentP', kind: 'pass', label: 'blit.wgsl', bake: null, stage: 'present',
      role: 'game-engine.tfPresentPass', roleFb: 'assembly: faces + edges + sky by z and masks' },
    { id: 'view', kind: 'buf' },
    // слой 3: интерфейс — место в графе после сборки кадра (пока не реализован)
    { id: 'uiNote', kind: 'note', near: 'presentP' },
    // экран
    { id: 'screen', kind: 'screen' }
  ];

  // Связи проходов: что проход читает (in) и что пишет (out). Стрелки строятся
  // отсюда; пара встречных связей рисуется одной стрелкой с двумя наконечниками.
  // Полные текстуры пишут те же scene.wgsl и компоненты рёбер (на паузе, плитками),
  // поэтому у них те же проходы-источники. В in — и textures, и буферы GPU:
  // storage-буферы сцены читают оба прохода тел, params — все, view — сборка.
  var LINKS = {
    skyP: { in: ['params'], out: ['sky'] },
    rasterP: {
      in: ['params', 'prim', 'models', 'wires', 'rastList'],
      out: ['rastAlbedo', 'rastNormal', 'rastZ']
    },
    rasterWireP: {
      in: ['params', 'prim', 'models', 'wires', 'rastList'],
      out: ['rastEdges', 'rastEdgesZ']
    },
    gbufP: {
      in: ['params', 'prim', 'csg', 'models', 'wires', 'nodes', 'nodeAux',
        'rastAlbedo', 'rastNormal', 'rastZ'],
      out: ['albedo', 'normal', 'facesZ']
    },
    v2geomP: {
      in: ['params', 'prim', 'csg', 'models', 'wires', 'nodes', 'nodeAux',
        'rastAlbedo', 'rastNormal', 'rastZ'],
      out: ['albedo', 'normal', 'facesZ']
    },
    v2matP: {
      in: ['params', 'albedo'],
      out: ['surface']
    },
    v2shadowP: {
      in: ['params', 'prim', 'csg', 'models', 'nodes', 'nodeAux', 'normal', 'facesZ'],
      out: ['shadow']
    },
    v2modP: {
      in: ['params', 'shadow'],
      out: []
    },
    v2reflP: {
      in: ['params', 'prim', 'csg', 'models', 'nodes', 'nodeAux', 'surface', 'normal', 'facesZ', 'sky'],
      out: ['refl']
    },
    v2lightP: {
      in: ['params', 'surface', 'normal', 'facesZ', 'shadow', 'refl', 'sky'],
      out: ['faces']
    },
    v2aaP: {
      in: ['faces', 'facesZ'],
      out: ['facesAA']
    },
    shadowP: {
      in: ['params', 'prim', 'csg', 'models', 'nodes', 'nodeAux', 'normal', 'facesZ'],
      out: ['shadow']
    },
    lightP: {
      in: ['params', 'albedo', 'normal', 'facesZ', 'shadow', 'sky'],
      out: ['faces']
    },
    wireRoundP: {
      in: ['params', 'prim', 'wires', 'facesZ'],
      out: ['wireRound', 'wireRoundZ']
    },
    wirePolyP: {
      in: ['params', 'wires', 'models', 'facesZ'],
      out: ['wirePoly', 'wirePolyZ']
    },
    wireBoxP: {
      in: ['params', 'wires', 'models', 'nodes', 'nodeAux', 'facesZ'],
      out: ['wireBox', 'wireBoxZ']
    },
    wireMergeP: {
      in: ['wireRound', 'wireRoundZ', 'wirePoly', 'wirePolyZ', 'wireBox', 'wireBoxZ',
        'rastEdges', 'rastEdgesZ', 'params'],
      out: ['wire', 'wireZ']
    },
    presentP: {
      in: ['sky', 'faces', 'facesAA', 'facesZ', 'wire', 'wireZ', 'params', 'view'],
      out: ['screen']
    }
  };

  var UPD_KEYS = { frame: 'game-engine.tfUpdFrame', ondemand: 'game-engine.tfUpdOnDemand' };
  var UPD_FB = { frame: 'every frame', ondemand: 'on demand' };

  // Взаимно исключающие пары галочек: грани и рёбра моделей рисует либо рейкаст,
  // либо растеризатор. Переключение одной галочки автоматически переключает вторую
  // (js/scene/pack.js читает facesRay/facesRaster, wireMesh/edgesRaster).
  var TOGGLE_PAIRS = {
    facesRay: 'facesRaster', facesRaster: 'facesRay',
    wireMesh: 'edgesRaster', edgesRaster: 'wireMesh'
  };

  // размер в удобных единицах: байты → КБ → МБ → ГБ (единицы — через GE.t)
  function numFixed(v, d) {
    var s = v.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/\.?0+$/, '');
    return s;
  }
  function fmtBytes(n) {
    if (!(n > 0)) return '0 ' + GE.t('game-engine.byteB', 'B');
    if (n < 1024) return String(Math.round(n)) + ' ' + GE.t('game-engine.byteB', 'B');
    if (n < 1024 * 1024) return numFixed(n / 1024, 1) + ' ' + GE.t('game-engine.byteKB', 'KB');
    if (n < 1024 * 1024 * 1024) return numFixed(n / (1024 * 1024), 1) + ' ' + GE.t('game-engine.byteMB', 'MB');
    return numFixed(n / (1024 * 1024 * 1024), 2) + ' ' + GE.t('game-engine.byteGB', 'GB');
  }

  // текст «когда обновлялся буфер» по update из renderer.bufferSources.
  // Время — в секундах, а не в кадрах: число кадров тикает каждый кадр и строка
  // мерцает; секунды меняются раз в секунду, а состояния (кадр / недавно / давно /
  // никогда) — только когда правда что-то поменялось
  function whenInfo(u) {
    if (!u || u.never) return { state: 'never', text: GE.t('game-engine.bufWhenNever', 'never updated') };
    if (u.every) return { state: 'frame', text: GE.t('game-engine.bufWhenFrame', 'updated every frame') };
    if (u.ago === 0) return { state: 'recent', text: GE.t('game-engine.bufWhenNow', 'updated this frame') };
    var ms = u.ms || 0;
    if (ms >= 60000) {
      return { state: 'stale', text: GE.t('game-engine.bufWhenMin', '{0} min ago', [String(Math.floor(ms / 60000))]) };
    }
    if (ms < 1000) return { state: 'recent', text: GE.t('game-engine.bufWhenJust', '< 1 s ago') };
    return { state: 'stale', text: GE.t('game-engine.bufWhenSec', '{0} s ago', [String(Math.floor(ms / 1000))]) };
  }

  // ---- панель ---------------------------------------------------------------

  function TexPanel() {
    this.panel = document.getElementById('tex-panel');
    this.map = document.getElementById('tex-flow');
    this.status = document.getElementById('tex-status');
    this.pip = document.getElementById('tex-pip');
    this.pipCanvas = document.getElementById('tex-pip-canvas');
    this.pipCtx = this.pipCanvas ? this.pipCanvas.getContext('2d') : null;
    this.pipGrip = document.getElementById('tex-pip-grip');
    this.helpBtn = document.getElementById('tex-help-btn');
    this.helpPop = document.getElementById('tex-help-pop');
    this.focusBtn = document.getElementById('tex-focus');
    this.pauseBtn = document.getElementById('tex-pause');

    this.getRenderer = null;   // app.js: () => текущий renderer (после перезапуска он новый)
    this.getGfx = null;        // app.js: () => настройки рендера (gfx)
    this.onChange = null;      // app.js: сохранить gfx и применить (applyGfx)
    this.onPause = null;       // app.js: переключить общую паузу движка
    this.getPaused = null;     // app.js: узнать, на паузе ли движок
    this.cells = null;         // id -> [{ canvas, ctx, info }]
    this.nodes = {};           // id узла -> элемент (для стрелок и выбора)
    this.toggles = [];         // [{ key, box }] — тумблеры на узлах шейдеров
    this.icons = {};           // 'sky' | 'scene' | 'wire' -> значок сборки на узле
    this.bake = {};            // состояние сборки шейдеров (обновляет setBake)
    this.srcById = {};         // id -> описание источника (label и т.п.)
    this.mem = null;           // последний отчёт gpuMemory: буферы, текстуры, суммы
    this.bufSizes = {};        // id буфера -> элемент с размером в шапке узла
    this.bufWhens = {};        // id буфера -> строка «когда обновлялся»
    this.shares = {};          // стадия ('sky'|'scene'|'wire'|'present') -> доля кадра на узле прохода
    this.memTimer = null;      // обновление надписей памяти, пока раздел открыт
    this.sig = '';             // из чего собрана схема
    this.frames = 0;           // сколько кадров показано (счётчик в заголовке)
    this.pending = false;      // был отрисован кадр, который ещё не прочитан
    this.busy = false;         // забор уже идёт
    this.pan = { x: 0, y: 0 }; // сдвиг поля схемы
    this.zoom = 1;             // масштаб поля (колесо мыши)
    this.panInit = false;      // поле ещё не центрировано
    this.bounds = null;        // габариты узлов внутри .dg-stage
    this.drag = null;          // перетаскивание поля мышью/пальцем
    this.sel = null;           // выбранный узел: его связи подсвечены
    this.edges = [];           // [{ el, a, b }] — линии связей для подсветки
    this.getStats = null;      // app.js: () => перф-статистика (fps, среднее время кадра)

    var self = this;
    if (this.panel) {
      this.bindPan();
      this.bindPip();
      this.bindTools();
      var syncOpen = function () {
        if (document.body) document.body.classList.toggle('tex-open', !!self.panel.open);
      };
      // раздел раскрыли — читаем сразу; свернули — забор остановится сам
      this.panel.addEventListener('toggle', function () {
        syncOpen();
        if (self.panel.open) {
          self.frame();
          self.layoutView();
          self.startMemTimer();
          requestAnimationFrame(function () { self.layoutView(); });
        } else {
          self.stopMemTimer();
          if (self.helpPop) self.helpPop.hidden = true;
        }
      });
      syncOpen();
      // раздел мог быть раскрыт ещё до нас (браузер помнит состояние)
      if (this.panel.open) {
        setTimeout(function () { self.frame(); self.layoutView(); }, 0);
        this.startMemTimer();
      }
      if (window.ResizeObserver && this.map) {
        this.observer = new ResizeObserver(function () {
          self.layoutView();
          self.fitPip();
        });
        this.observer.observe(this.map);
      }
    }
  }

  // кто отдаёт текстуры и настройки: app.js передаёт функции, потому что движок
  // перезапускается и renderer после сбоя уже другой объект; hooks — пауза
  // ({ onPause, getPaused }): кнопка на схеме — та же пауза, что и в панели
  TexPanel.prototype.attach = function (getRenderer, getGfx, onChange, hooks) {
    this.getRenderer = getRenderer;
    this.getGfx = getGfx || null;
    this.onChange = onChange || null;
    this.onPause = (hooks && hooks.onPause) || null;
    this.getPaused = (hooks && hooks.getPaused) || null;
    this.getStats = (hooks && hooks.getStats) || null;
    if (this.pauseBtn) this.setPaused(this.getPaused ? !!this.getPaused() : false);
    return this;
  };

  TexPanel.prototype.renderer = function () {
    var r = null;
    try { r = this.getRenderer ? this.getRenderer() : null; } catch (e) { r = null; }
    return (r && typeof r.previewAll === 'function') ? r : null;
  };

  TexPanel.prototype.gfx = function () {
    var g = null;
    try { g = this.getGfx ? this.getGfx() : null; } catch (e) { g = null; }
    return g;
  };

  TexPanel.prototype.setStatus = function (text) {
    if (this.status) this.status.textContent = text || '';
  };

  // ---- поле схемы: перетаскивание (pan) -------------------------------------

  // левая кнопка на пустом месте тянет поле; узлы и их элементы не трогаем
  TexPanel.prototype.bindPan = function () {
    var self = this;
    var vp = this.map;
    if (!vp || vp.__panBound) return;
    vp.__panBound = true;

    vp.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (t && t.closest && t.closest('.dg-node, .dg-extra, button, a, input')) return;
      // выделение узла и его связей не снимается при перетаскивании поля:
      // оно остаётся, пока не выберут другую ноду
      if (!self.panInit) self.layoutView();
      if (!self.bounds) return;
      self.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY,
        px: self.pan.x, py: self.pan.y };
      if (vp.setPointerCapture) { try { vp.setPointerCapture(e.pointerId); } catch (err) {} }
      vp.classList.add('panning');
      e.preventDefault();
    });
    vp.addEventListener('pointermove', function (e) {
      var d = self.drag;
      if (!d || d.id !== e.pointerId) return;
      self.pan.x = d.px + (e.clientX - d.sx);
      self.pan.y = d.py + (e.clientY - d.sy);
      self.clampPan();
      self.applyPan();
    });
    function end(e) {
      var d = self.drag;
      if (!d || d.id !== e.pointerId) return;
      self.drag = null;
      vp.classList.remove('panning');
      if (vp.releasePointerCapture) { try { vp.releasePointerCapture(e.pointerId); } catch (err) {} }
    }
    vp.addEventListener('pointerup', end);
    vp.addEventListener('pointercancel', end);

    // колесо мыши — зум к курсору
    vp.addEventListener('wheel', function (e) {
      if (!self.bounds) return;
      if (!self.panInit) self.layoutView();
      e.preventDefault();
      var dy = e.deltaY || 0;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 400;
      var old = self.zoom;
      var k = Math.exp(-dy * 0.0015);
      var z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, old * k));
      if (Math.abs(z - old) < 0.0001) return;
      var rect = vp.getBoundingClientRect();
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      var wx = (cx - self.pan.x) / old, wy = (cy - self.pan.y) / old;
      self.zoom = z;
      self.pan.x = cx - wx * z;
      self.pan.y = cy - wy * z;
      self.clampPan();
      self.applyPan();
    }, { passive: false });
  };

  // окно основного вида: размер тянется за левый нижний угол
  TexPanel.prototype.bindPip = function () {
    var self = this;
    var pip = this.pip, grip = this.pipGrip;
    if (!pip || !grip || grip.__pipBound) return;
    grip.__pipBound = true;
    var drag = null;
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY,
        w: pip.offsetWidth, h: pip.offsetHeight };
      if (grip.setPointerCapture) { try { grip.setPointerCapture(e.pointerId); } catch (err) {} }
      e.preventDefault();
      e.stopPropagation();
    });
    grip.addEventListener('pointermove', function (e) {
      if (!drag || drag.id !== e.pointerId) return;
      var box = self.map ? self.map.getBoundingClientRect()
        : { width: window.innerWidth, height: window.innerHeight };
      var maxW = Math.max(160, box.width - 24), maxH = Math.max(90, box.height - 24);
      var w = drag.w - (e.clientX - drag.x);
      var h = drag.h + (e.clientY - drag.y);
      w = Math.max(160, Math.min(maxW, w));
      h = Math.max(90, Math.min(maxH, h));
      pip.style.width = Math.round(w) + 'px';
      pip.style.height = Math.round(h) + 'px';
    });
    function end(e) {
      if (!drag || drag.id !== e.pointerId) return;
      drag = null;
      if (grip.releasePointerCapture) { try { grip.releasePointerCapture(e.pointerId); } catch (err) {} }
    }
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  };

  // окно основного вида не вылезает за поле при уменьшении окна
  TexPanel.prototype.fitPip = function () {
    if (!this.pip || !this.map) return;
    var box = this.map.getBoundingClientRect();
    if (!box.width || !box.height) return;
    var w = Math.min(this.pip.offsetWidth, Math.max(160, box.width - 24));
    var h = Math.min(this.pip.offsetHeight, Math.max(90, box.height - 24));
    this.pip.style.width = Math.round(Math.max(160, w)) + 'px';
    this.pip.style.height = Math.round(Math.max(90, h)) + 'px';
  };

  // кнопки в левом нижнем углу: фокус на узле «экран», справка и пауза движка
  TexPanel.prototype.bindTools = function () {
    var self = this;
    if (this.focusBtn) {
      this.focusBtn.addEventListener('click', function (e) {
        e.preventDefault();
        self.focusScreen();
      });
    }
    if (this.helpBtn && this.helpPop) {
      this.helpBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        self.helpPop.hidden = !self.helpPop.hidden;
      });
      document.addEventListener('pointerdown', function (e) {
        if (self.helpPop.hidden) return;
        var t = e.target;
        if (t && ((self.helpBtn.contains && self.helpBtn.contains(t)) ||
                  (self.helpPop.contains && self.helpPop.contains(t)))) return;
        self.helpPop.hidden = true;
      });
    }
    if (this.pauseBtn) {
      this.pauseBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (self.onPause) self.onPause();
      });
    }
  };

  // вид кнопки паузы на схеме: работаем — значок паузы («поставить на паузу»),
  // стоим — значок пуска; подпись и подсказка меняются вместе с состоянием
  TexPanel.prototype.setPaused = function (value) {
    var v = !!value;
    if (this.panel) this.panel.classList.toggle('paused', v);   // анимация связей тоже на паузе
    var b = this.pauseBtn;
    if (!b) return;
    b.classList.toggle('on', v);
    var key = v ? 'game-engine.resume' : 'game-engine.pause';
    var fb = v ? 'Resume' : 'Pause';
    b.setAttribute('data-i18n-title', key);
    b.setAttribute('data-i18n-aria', key);
    b.title = GE.t(key, fb);
    b.setAttribute('aria-label', GE.t(key, fb));
  };

  // фокус на узле «экран» с изначальным зумом (1×)
  TexPanel.prototype.focusScreen = function () {
    if (!this.map || !this.bounds) return;
    var el = this.nodes && this.nodes.screen;
    if (!el) return;
    var vw = this.map.clientWidth, vh = this.map.clientHeight;
    if (!vw || !vh) return;
    this.panInit = true;
    this.zoom = 1;
    this.pan.x = vw / 2 - (el.offsetLeft + el.offsetWidth / 2);
    this.pan.y = vh / 2 - (el.offsetTop + el.offsetHeight / 2);
    this.clampPan();
    this.applyPan();
  };

  // первый показ — схема по центру поля; дальше только поправляем сдвиг
  TexPanel.prototype.layoutView = function () {
    if (!this.map || !this.bounds) return;
    var vw = this.map.clientWidth, vh = this.map.clientHeight;
    if (!vw || !vh) return;
    if (!this.panInit) {
      this.panInit = true;
      this.zoom = 1;
      var b = this.bounds;
      // схема шире экрана — открываем ее с левого верхнего края (поток слева направо),
      // если целиком помещается — по центру поля
      var bw = b.maxX - b.minX, bh = b.maxY - b.minY;
      this.pan.x = bw <= vw ? vw / 2 - (b.minX + b.maxX) / 2 : 0;
      this.pan.y = bh <= vh ? vh / 2 - (b.minY + b.maxY) / 2 : 0;
    }
    this.clampPan();
    this.applyPan();
  };

  // граница поля: крайний узел можно довести до середины, но не дальше
  TexPanel.prototype.clampPan = function () {
    if (!this.map || !this.bounds) return;
    var vw = this.map.clientWidth, vh = this.map.clientHeight;
    if (!vw || !vh) return;
    var b = this.bounds, z = this.zoom;
    var minX = vw / 2 - z * b.maxX, maxX = vw / 2 - z * b.minX;
    var minY = vh / 2 - z * b.maxY, maxY = vh / 2 - z * b.minY;
    this.pan.x = Math.max(minX, Math.min(maxX, this.pan.x));
    this.pan.y = Math.max(minY, Math.min(maxY, this.pan.y));
  };

  // Сдвиг — через left/top, масштаб — через CSS zoom, а не transform: scale().
  // zoom заново раскладывает и растеризует текст под новым размером (буквы
  // чёткие), тогда как transform растягивает уже готовую растровую картинку
  // слоя (на увеличении всё мыльное). Формула та же: экран = pan + поле * zoom,
  // но zoom масштабирует и собственный left/top элемента, поэтому left = pan / zoom.
  TexPanel.prototype.applyPan = function () {
    if (!this.map) return;
    var stage = this.map.querySelector ? this.map.querySelector('.dg-stage') : null;
    if (stage) {
      var z = this.zoom || 1;
      stage.style.left = (this.pan.x / z).toFixed(2) + 'px';
      stage.style.top = (this.pan.y / z).toFixed(2) + 'px';
      stage.style.zoom = this.zoom.toFixed(4);
    }
    var cell = 24 * this.zoom;
    this.map.style.backgroundSize = cell.toFixed(2) + 'px ' + cell.toFixed(2) + 'px';
    this.map.style.backgroundPosition = this.pan.x.toFixed(1) + 'px ' + this.pan.y.toFixed(1) + 'px';
  };

  // живая картинка основного вида в окне PiP (правый верхний угол):
  // готовый образец previewAll — выбранная текстура или финальная сборка
  // (сам холст движка рисовать в 2d-канву нельзя надёжно: WebGPU-снимок
  // отдаёт пустоту вне кадра)
  TexPanel.prototype.paintPip = function (res) {
    var cv = this.pipCanvas, ctx = this.pipCtx;
    if (!cv || !ctx || !res || !res.got) return;
    var r = this.renderer();
    var viewId = r ? (r.viewId || null) : null;
    var g = (viewId && res.got[viewId]) ? res.got[viewId] : res.got.screen;
    if (!g || !g.pix || !g.w || !g.h) return;
    var src = this.pipSrc || (this.pipSrc = document.createElement('canvas'));
    if (src.width !== g.w || src.height !== g.h) { src.width = g.w; src.height = g.h; }
    try {
      src.getContext('2d').putImageData(new ImageData(g.pix, g.w, g.h), 0, 0);
    } catch (e) { return; }
    var dpr = window.devicePixelRatio || 1;
    var cw = Math.max(1, Math.round(cv.clientWidth * dpr));
    var ch = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    var s = Math.min(cw / g.w, ch / g.h);
    var dw = Math.round(g.w * s), dh = Math.round(g.h * s);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, Math.round((cw - dw) / 2), Math.round((ch - dh) / 2), dw, dh);
  };

  // состояние сборки шейдера от рендерера: значок на узле
  TexPanel.prototype.setBake = function (which, state, ms) {
    this.bake[which] = { state: state, ms: ms || 0 };
    this.refreshIcons();
  };

  // тумблеры на узлах повторяют настройки (после «Сброса», пресета, сбоя)
  TexPanel.prototype.sync = function (gfx) {
    var g = gfx || this.gfx();
    if (!g) return;
    for (var i = 0; i < this.toggles.length; i++) {
      var t = this.toggles[i];
      var v = g[t.key];
      t.box.checked = v === undefined ? false : v > 0.5;
    }
    this.refreshIcons();
  };

  // значки сборки у шейдеров: печётся (крутится), готов (✓), провал (✕), выкл
  TexPanel.prototype.refreshIcons = function () {
    var g = this.gfx();
    for (var which in this.icons) {
      var icon = this.icons[which];
      var b = this.bake[which] || { state: 'idle', ms: 0 };
      var en = true;
      if (g) {
        var on = function (v) { return v === undefined || v > 0.5; };
        if (which === 'sky') en = g.sky > 0.5;
        else if (which === 'raster') en = (g.faces > 0.5 && on(g.facesRaster) && !(g.facesRay > 0.5)) ||
          (g.edges > 0.5 && on(g.edgesRaster));
        else if (which === 'gbuf' || which === 'shadow' || which === 'light') en = g.faces > 0.5;
        else if (which === 'v2geom' || which === 'v2mat' || which === 'v2light' || which === 'v2mod' ||
          which === 'v2refl') en = g.faces > 0.5 && (g.v2 === undefined || g.v2 > 0.5);
        else if (which === 'v2aa') en = g.faces > 0.5 && (g.v2 === undefined || g.v2 > 0.5) &&
          g.v2AA > 0.5;
        else if (which === 'v2shadow') en = g.faces > 0.5 && (g.v2 === undefined || g.v2 > 0.5) &&
          g.shadows > 0.5;
        else if (which === 'wireRound') en = g.edges > 0.5 && on(g.wireRound) && on(g.wirePrims);
        else if (which === 'wirePoly') en = g.edges > 0.5 && on(g.wirePoly) &&
          (on(g.wirePrims) || on(g.wireMesh));
        else if (which === 'wireBox') en = g.edges > 0.5 && on(g.wireBox) &&
          g.wireBoxes > 0.5;
        else if (which === 'wireMerge') en = g.edges > 0.5 &&
          ((on(g.wireRound) && on(g.wirePrims)) ||
            (on(g.wirePoly) && (on(g.wirePrims) || on(g.wireMesh))) ||
            (on(g.wireBox) && g.wireBoxes > 0.5));
      }
      var state = b.state;
      if (state !== 'fail') state = en ? state : 'off';
      icon.dataset.state = state;
      icon.title = state === 'fail' ? GE.t('game-engine.tfFail', 'shader failed')
        : state === 'ok' ? GE.t('game-engine.tfOk', 'ready') +
          (b.ms > 0 ? ' · ' + Math.round(b.ms) + ' ms' : '')
          : state === 'baking' ? GE.t('game-engine.tfBaking', 'compiling…')
            : state === 'off' ? GE.t('game-engine.tfOff', 'off')
              : GE.t('game-engine.tfIdle', 'pending');
      if (icon.parentNode && icon.parentNode.parentNode) {
        var node = icon.parentNode.parentNode;
        var off = (state === 'off' || state === 'fail');
        if (node.classList) node.classList.toggle('off', !!off);
      }
    }
  };

  // Холст движка отрисовал кадр — обновляем все узлы. Пока забор идёт, новый
  // кадр только ставит отметку: прочитаем самый свежий, когда кончится этот.
  TexPanel.prototype.frame = function () {
    if (!this.panel || !this.panel.open) return;
    this.pending = true;
    if (this.busy) return;
    this.pump();
  };

  TexPanel.prototype.pump = async function () {
    if (this.busy) return;
    this.busy = true;
    while (this.panel && this.panel.open && this.pending) {
      this.pending = false;
      var r = this.renderer();
      if (!r) {
        this.setStatus(GE.t('game-engine.texNoEngine', 'engine is not running'));
        break;
      }
      var list = r.previewSources();
      var bufList = r.bufferSources ? r.bufferSources() : [];
      // состояние сборки берём у рендерера (события onBake могли прийти до сборки схемы)
      for (var k in r.bake) this.bake[k] = { state: r.bake[k].state, ms: r.bake[k].ms || 0 };
      this.build(list, bufList);
      this.sync();
      this.paintMemory(r.gpuMemory ? r.gpuMemory() : null);
      var res = null;
      try { res = await r.previewAll(); } catch (e) { res = null; }
      if (!this.panel.open) break;      // закрыли, пока читали
      // чтение миниатюр могло создать буфер (preview readback) — память пересчитываем
      this.paintMemory(r.gpuMemory ? r.gpuMemory() : null);
      this.paintPip(res);
      if (res) {
        this.paint(res);
        this.frames += 1;
        this.showStatus();
      }
    }
    this.busy = false;
  };

  // ---- узлы ------------------------------------------------------------------

  // узел-шейдер: заголовок с именем и значком сборки, подпись роли и строки
  // с тумблерами внизу (как у нод Blender; позже там появятся поля значений)
  TexPanel.prototype.passNode = function (n) {
    var self = this;
    var el = document.createElement('div');
    el.className = 'dg-node pass';
    el.dataset.id = n.id;

    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-label';
    name.textContent = n.label;
    head.appendChild(name);
    if (n.stage) {
      var share = document.createElement('span');
      share.className = 'dg-share';
      share.dataset.state = 'off';
      share.textContent = GE.t('game-engine.tfShareOff', '—');
      head.appendChild(share);
      this.shares[n.stage] = share;
    }
    if (n.bake) {
      var ic = document.createElement('i');
      ic.className = 'dg-status';
      ic.dataset.state = 'off';
      ic.title = GE.t('game-engine.tfOff', 'off');
      head.appendChild(ic);
      this.icons[n.bake] = ic;
    }
    el.appendChild(head);

    if (n.role) {
      var role = document.createElement('div');
      role.className = 'dg-role';
      role.setAttribute('data-i18n', n.role);
      role.textContent = GE.t(n.role, n.roleFb || '');
      el.appendChild(role);
    }

    if (n.toggles && n.toggles.length) {
      var rows = document.createElement('div');
      rows.className = 'dg-rows';
      n.toggles.forEach(function (t) {
        var row = document.createElement('label');
        row.className = 'dg-row' + (t.main ? ' main' : '');
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.dataset.key = t.key;
        var g = self.gfx();
        box.checked = g ? g[t.key] > 0.5 : false;
        box.addEventListener('change', function () {
          var gg = self.gfx();
          if (!gg) return;
          gg[t.key] = box.checked ? 1 : 0;
          // пары «рейкаст / растеризация»: включил одну галочку — вторая снимается сама
          var mate = TOGGLE_PAIRS[t.key];
          if (mate) gg[mate] = box.checked ? 0 : 1;
          self.sync(gg);
          self.refreshIcons();
          if (self.onChange) self.onChange(gg);
        });
        var txt = document.createElement('span');
        txt.setAttribute('data-i18n', t.label);
        txt.textContent = GE.t(t.label, t.fb || t.key);
        row.appendChild(box);
        row.appendChild(txt);
        rows.appendChild(row);
        self.toggles.push({ key: t.key, box: box });
      });
      el.appendChild(rows);
    }
    return el;
  };

  // узел-счётчик растеризатора: строки «что — сколько» за кадр. Цифры берутся
  // из renderer.rasterStats (js/gfx/renderer.js → buildRasterList): одна модель —
  // один вызов draw, поэтому «100 тысяч раз по одному полигону» видно как
  // треугольники/линии/вершины и число вызовов draw.
  var STAT_ROWS = [
    ['models', 'game-engine.stRastModels', 'models'],
    ['instances', 'game-engine.stRastInst', 'instances'],
    ['calls', 'game-engine.stRastCalls', 'draw calls'],
    ['tris', 'game-engine.stRastTris', 'triangles'],
    ['edges', 'game-engine.stRastEdges', 'edge lines'],
    ['verts', 'game-engine.stRastVerts', 'vertices']
  ];

  TexPanel.prototype.statNode = function (n) {
    var el = document.createElement('div');
    el.className = 'dg-node stat';
    el.dataset.id = n.id;
    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-name';
    name.setAttribute('data-i18n', 'game-engine.tfRasterStat');
    name.textContent = GE.t('game-engine.tfRasterStat', 'rasterizer per frame');
    head.appendChild(name);
    el.appendChild(head);
    var grid = document.createElement('div');
    grid.className = 'dg-stat';
    if (!this.statVals) this.statVals = {};
    STAT_ROWS.forEach(function (r) {
      var k = document.createElement('span');
      k.setAttribute('data-i18n', r[1]);
      k.textContent = GE.t(r[1], r[2]);
      var v = document.createElement('b');
      v.textContent = '—';
      grid.appendChild(k);
      grid.appendChild(v);
      this.statVals[r[0]] = v;
    }, this);
    el.appendChild(grid);
    return el;
  };

  // цифры счётчика растеризатора (renderer.rasterStats); коротко — GE.fmtShort
  TexPanel.prototype.paintRaster = function (r) {
    if (!this.statVals || !r) return;
    var st = r.rasterStats || {};
    var sh = GE.fmtShort || function (v) { return String(Math.round(v || 0)); };
    for (var k in this.statVals) {
      var v = st[k] || 0;
      this.statVals[k].textContent = k === 'models' || k === 'instances' || k === 'calls'
        ? String(v) : sh(v);
    }
  };

  // узел варианта v2: тир, шкала и пул собранных вариантов; клик — ручное
  // переключение тира (2 → 3 → … → 8 → 2), даже если вариант ещё не собран
  TexPanel.prototype.varNode = function (n) {
    var self = this;
    var el = document.createElement('div');
    el.className = 'dg-node stat';
    el.dataset.id = n.id;
    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-name';
    name.setAttribute('data-i18n', 'game-engine.tfV2Var');
    name.textContent = GE.t('game-engine.tfV2Var', 'v2 variant · click to switch tier');
    head.appendChild(name);
    el.appendChild(head);
    var grid = document.createElement('div');
    grid.className = 'dg-stat';
    var rows = [
      ['level', 'game-engine.v2rLevel', 'tier (k×k)' ],
      ['scale', 'game-engine.v2rScale', 'k × k · leaves · steps · objects'],
      ['used', 'game-engine.v2rUsed', 'leaves used / objects'],
      ['key', 'game-engine.v2rKey', 'variant key'],
      ['pool', 'game-engine.v2rPool', 'compiled variants in memory'],
      ['state', 'game-engine.v2rState', 'state']
    ];
    if (!this.varVals) this.varVals = {};
    rows.forEach(function (r) {
      var k = document.createElement('span');
      k.setAttribute('data-i18n', r[1]);
      k.textContent = GE.t(r[1], r[2]);
      var v = document.createElement('b');
      v.textContent = '—';
      grid.appendChild(k);
      grid.appendChild(v);
      this.varVals[r[0]] = v;
    }, this);
    el.appendChild(grid);
    el.title = GE.t('game-engine.v2VarTitle',
      'The tier is chosen before shader compilation from the number of objects: k branches and k levels give k^k leaves and k² box tests. Click cycles the tier by hand.');
    el.addEventListener('click', function (e) {
      if (nodeClickIgnored(e, el)) return;
      var r = self.renderer();
      if (r && r.v2CycleLevel) { r.v2CycleLevel(); self.paintVariant(r); }
    });
    return el;
  };

  // цифры варианта: renderer.v2Info()
  TexPanel.prototype.paintVariant = function (r) {
    if (!this.varVals || !r || !r.v2Info) return;
    var i = r.v2Info();
    var sh = GE.fmtShort || function (v) { return String(Math.round(v || 0)); };
    var set = function (k, t) { if (this.varVals[k]) this.varVals[k].textContent = t; };
    set.call(this, 'level', i.level + '×' + i.level + (i.override ? ' · manual' : ' · auto ' + i.autoLevel));
    set.call(this, 'scale', (GE.V2Scale ? GE.V2Scale.describe(i.level).text : String(i.level)));
    set.call(this, 'used', sh(i.leavesUsed) + ' / ' + sh(i.objects));
    set.call(this, 'key', i.key);
    set.call(this, 'pool', (i.variants.length ? i.variants.join(', ') : '—'));
    set.call(this, 'state', i.compiling ? 'compiling ' + i.compiling :
      (i.active === i.key ? 'ready' : 'waiting (' + (i.active || 'old v1') + ')'));
  };

  // карточка-заметка: слой интерфейса (3) в графе
  TexPanel.prototype.noteNode = function (n) {
    var el = document.createElement('div');
    el.className = 'dg-node stat';
    el.dataset.id = n.id;
    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-name';
    name.setAttribute('data-i18n', 'game-engine.tfUiLayer');
    name.textContent = GE.t('game-engine.tfUiLayer', 'layer 3 · interface (reserved)');
    head.appendChild(name);
    el.appendChild(head);
    var info = document.createElement('div');
    info.className = 'dg-role';
    info.setAttribute('data-i18n', 'game-engine.tfUiLayerRole');
    info.textContent = GE.t('game-engine.tfUiLayerRole',
      'the third layer: drawn after the frame is assembled, no BVH, no g-buffer; contract reserved, not implemented yet');
    el.appendChild(info);
    return el;
  };

  // узел-буфер: картинки нет — вместо неё список данных, в шапке размер
  TexPanel.prototype.bufNode = function (n, src) {
    var self = this;
    var el = document.createElement('div');
    el.className = 'dg-node buf';
    el.dataset.id = n.id;

    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-name';
    if (src) {
      name.setAttribute('data-i18n', src.label);
      name.textContent = GE.t(src.label, src.fb);
    } else {
      name.textContent = n.id;
    }
    head.appendChild(name);
    var sz = document.createElement('span');
    sz.className = 'dg-size';
    sz.textContent = '—';
    head.appendChild(sz);
    el.appendChild(head);

    if (src && src.role) {
      var role = document.createElement('div');
      role.className = 'dg-role';
      role.setAttribute('data-i18n', src.role);
      role.textContent = GE.t(src.role, src.roleFb || '');
      el.appendChild(role);
    }

    var when = document.createElement('div');
    when.className = 'dg-when';
    when.dataset.state = 'never';
    when.textContent = GE.t('game-engine.bufWhenNever', 'never updated');
    el.appendChild(when);

    if (src && src.items && src.items.length) {
      var list = document.createElement('div');
      list.className = 'dg-list';
      src.items.forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'dg-item';
        row.setAttribute('data-i18n', it.key);
        row.textContent = GE.t(it.key, it.fb || '');
        list.appendChild(row);
      });
      el.appendChild(list);
    }

    if (!this.bufSizes) this.bufSizes = {};
    this.bufSizes[n.id] = sz;
    if (!this.bufWhens) this.bufWhens = {};
    this.bufWhens[n.id] = when;
    return el;
  };

  // узел-текстура: заголовок с именем и значком «когда обновляется», картинка
  // и подпись; клик показывает текстуру на весь экран вместо финального кадра
  TexPanel.prototype.texNode = function (id, src) {
    var self = this;
    var isScreen = id === 'screen';
    var el = document.createElement('div');
    el.className = 'dg-node ' + (isScreen ? 'screen' : 'tex');
    el.dataset.id = id;

    var head = document.createElement('div');
    head.className = 'dg-head';
    var name = document.createElement('span');
    name.className = 'dg-name';
    if (src) {
      name.setAttribute('data-i18n', src.label);
      name.textContent = GE.t(src.label, src.fb);
    } else {
      name.setAttribute('data-i18n', 'game-engine.tfScreen');
      name.textContent = GE.t('game-engine.tfScreen', 'screen: the final render');
    }
    head.appendChild(name);

    if (src && src.upd && UPD_KEYS[src.upd]) {
      var up = document.createElement('i');
      up.className = 'dg-upd';
      up.dataset.upd = src.upd;
      up.setAttribute('data-i18n', UPD_KEYS[src.upd]);
      up.textContent = GE.t(UPD_KEYS[src.upd], UPD_FB[src.upd]);
      head.appendChild(up);
    }
    var sz = document.createElement('span');
    sz.className = 'dg-size';
    sz.textContent = '—';
    head.appendChild(sz);
    el.appendChild(head);

    var cv = document.createElement('canvas');
    cv.width = 16;
    cv.height = 9;
    var info = document.createElement('div');
    info.className = 'tex-info';
    info.textContent = '—';
    el.appendChild(cv);
    el.appendChild(info);

    el.addEventListener('click', function (e) {
      if (nodeClickIgnored(e, el)) return;
      self.pick(isScreen ? 'screen' : id);
    });

    if (!this.cells[id]) this.cells[id] = [];
    this.cells[id].push({ canvas: cv, ctx: cv.getContext('2d'), info: info, size: sz });
    return el;
  };

  // клик по элементу управления или по выделенному тексту — не выбор узла:
  // выделение текста мышью тоже заканчивается click, его нельзя принимать за нажатие
  function nodeClickIgnored(e, el) {
    var t = e && e.target;
    if (t && t.closest && t.closest('input, button, a, label.dg-row')) return true;
    var s = window.getSelection ? window.getSelection() : null;
    if (s && !s.isCollapsed && s.anchorNode && el.contains(s.anchorNode)) return true;
    return false;
  }

  // выбор узла: связи от него и к нему подсвечиваются и держатся, пока кликом
  // не выберут другую ноду (повторный клик по выбранному оставляет его выбранным)
  TexPanel.prototype.bindSelect = function (el, id) {
    var self = this;
    el.addEventListener('click', function (e) {
      if (nodeClickIgnored(e, el)) return;
      self.selectNode(id);
    });
  };

  TexPanel.prototype.selectNode = function (id) {
    this.sel = id || null;
    this.paintSelection();
  };

  TexPanel.prototype.paintSelection = function () {
    var sel = this.sel, id;
    for (id in this.nodes) {
      var n = this.nodes[id];
      if (n && n.classList) n.classList.toggle('picked', id === sel);
    }
    var es = this.edges || [];
    for (var i = 0; i < es.length; i++) {
      var e = es[i];
      var on = !!sel && (e.a === sel || e.b === sel);
      // ствол шины подсвечивается и когда выбран любой её потребитель
      if (!on && sel && e.trunkOf) {
        if (e.trunkOf === sel) on = true;
        else if (e.feeds) {
          for (var k = 0; k < e.feeds.length; k++) {
            if (e.feeds[k] === sel) { on = true; break; }
          }
        }
      }
      e.el.classList.toggle('hl', on);
    }
  };

  // выбор текстуры для показа на весь экран: повторный клик или узел «экран» —
  // вернуть финальный кадр, клик по другой текстуре — показать её
  TexPanel.prototype.pick = function (id) {
    var r = this.renderer();
    if (!r || !r.setView) return;
    var cur = r.viewId || null;
    var next = (id === 'screen' || cur === id) ? null : id;
    r.setView(next);
    this.syncPick();
  };

  TexPanel.prototype.syncPick = function () {
    var r = this.renderer();
    var cur = r ? (r.viewId || null) : null;
    for (var id in this.nodes) {
      var el = this.nodes[id];
      if (!el || !el.classList) continue;
      if (!el.classList.contains('tex') && !el.classList.contains('screen')) continue;
      var sel = (id === 'screen') ? !cur : (cur === id);
      el.classList.toggle('sel', !!sel);
    }
  };

  // ---- раскладка схемы -------------------------------------------------------
  // Выполнение линейное, в порядке вызовов из renderer.render(), и проходы в
  // NODES перечислены именно в этом порядке. Раскладка простая:
  //   • слева — столбец буферов GPU (источники без материнского прохода);
  //   • дальше слева направо идут проходы в порядке выполнения; справа от
  //     каждого прохода — столбец его выходных текстур (LINKS[pass].out);
  //   • проход стоит ровно по середине высоты столбца своих текстур, а все
  //     станции (проход + текстуры) центрированы по общей горизонтальной оси;
  //   • узел без связей с near (счётчик растеризатора) встаёт под своим
  //     проходом в том же столбце.
  // Ручных координат нет: новый проход добавляется в NODES в нужное место
  // порядка выполнения, его выходы — в LINKS[pass].out; столбцы, высоты и
  // размеры поля layoutGraph() считает сам. Возвращает { col, x, y, W, H }.
  function layoutGraph(nodes, heights) {
    var byId = {};
    nodes.forEach(function (n) { byId[n.id] = n; });
    var cols = [[]];                    // 0 — буферы GPU и всё бесхозное
    var colOf = {}, placed = {}, texColOf = {};
    function addTo(c, id) {
      if (!cols[c]) cols[c] = [];
      if (placed[id]) return;
      placed[id] = true;
      colOf[id] = c;
      cols[c].push(id);
    }
    // 1) буферы GPU — левый столбец
    nodes.forEach(function (n) { if (n.kind === 'buf') addTo(0, n.id); });

    // 2) проходы в порядке выполнения + выходные текстуры справа от каждого
    var nextCol = 1;
    nodes.forEach(function (n) {
      if (n.kind !== 'pass') return;
      var pc = nextCol++;
      addTo(pc, n.id);
      nodes.forEach(function (m) {
        if (m.near === n.id && m.kind !== 'pass') addTo(pc, m.id);
      });
      var l = LINKS[n.id];
      var outs = (l && l.out) || [];
      var texs = [];
      for (var i = 0; i < outs.length; i++) {
        var t = byId[outs[i]];
        if (!t || placed[t.id]) continue;
        if (t.kind === 'tex' || t.kind === 'screen') texs.push(t.id);
      }
      if (texs.length) {
        var tc = nextCol++;
        texColOf[pc] = tc;
        for (var k = 0; k < texs.length; k++) addTo(tc, texs[k]);
      }
    });

    // 3) остаток (новая текстура без прохода-родителя и т.п.) — в левый столбец
    nodes.forEach(function (n) { if (!placed[n.id]) addTo(0, n.id); });

    // 4) вертикаль: rel[id] — верх узла относительно оси станции (0 — ось)
    var rel = {}, stationHalf = 0;
    for (var c0 = 1; c0 < cols.length; c0++) {
      var arrP = cols[c0];
      var first = arrP.length ? byId[arrP[0]] : null;
      if (!first || first.kind !== 'pass') continue;
      var passId = arrP[0];
      var passH = heights[passId] || 0;
      rel[passId] = -passH / 2;           // проход — по середине станции
      var lo = -passH / 2, hi = passH / 2;
      var y = passH / 2 + ROW_GAP;
      for (var i = 1; i < arrP.length; i++) {   // near-узлы — под проходом
        var h = heights[arrP[i]] || 0;
        rel[arrP[i]] = y;
        y += h + ROW_GAP;
        if (y - ROW_GAP > hi) hi = y - ROW_GAP;
      }
      var tc = texColOf[c0];
      if (tc !== undefined) {
        var arrT = cols[tc];
        var texH = 0;
        for (var k = 0; k < arrT.length; k++) {
          texH += (heights[arrT[k]] || 0) + (k ? ROW_GAP : 0);
        }
        var ty = -texH / 2;                // столбец текстур — по центру прохода
        for (var j = 0; j < arrT.length; j++) {
          rel[arrT[j]] = ty;
          ty += (heights[arrT[j]] || 0) + ROW_GAP;
        }
        if (texH / 2 > hi) hi = texH / 2;
        if (-texH / 2 < lo) lo = -texH / 2;
      }
      if (hi > stationHalf) stationHalf = hi;
      if (-lo > stationHalf) stationHalf = -lo;
    }

    // 5) общая вертикальная ось: всё центрировано относительно неё;
    //    буферный столбец обычно самый высокий — по нему и растёт поле
    var bufH = 0;
    for (var b = 0; b < cols[0].length; b++) {
      bufH += (heights[cols[0][b]] || 0) + (b ? ROW_GAP : 0);
    }
    var halfH = Math.max(bufH / 2, stationHalf);
    var cy = PAD + halfH;
    var x = {}, y2 = {};
    var by = cy - bufH / 2;
    for (var b2 = 0; b2 < cols[0].length; b2++) {
      var bid = cols[0][b2];
      x[bid] = PAD;
      y2[bid] = by;
      by += (heights[bid] || 0) + ROW_GAP;
    }
    for (var c1 = 1; c1 < cols.length; c1++) {
      for (var k1 = 0; k1 < cols[c1].length; k1++) {
        var id = cols[c1][k1];
        x[id] = PAD + c1 * (CELL_W + COL_GAP);
        y2[id] = cy + (rel[id] || 0);
      }
    }
    var nCols = cols.length;
    var W = PAD * 2 + nCols * CELL_W + Math.max(0, nCols - 1) * COL_GAP;
    var H = PAD * 2 + halfH * 2;
    return { col: colOf, x: x, y: y2, W: W, H: H };
  }

  // ---- связи -----------------------------------------------------------------

  // связи из LINKS: [{a, b, both}]
  function edgesOf() {
    var out = [], seen = {};
    function add(a, b) {
      var k = a + '>' + b, rk = b + '>' + a;
      if (seen[rk]) { seen[rk].both = true; return; }
      if (seen[k]) return;
      var e = { a: a, b: b, both: false };
      seen[k] = e;
      out.push(e);
    }
    NODES.forEach(function (n) {
      var l = n.kind === 'pass' ? LINKS[n.id] : null;
      if (!l) return;
      (l.in || []).forEach(function (id) { add(id, n.id); });
      (l.out || []).forEach(function (id) { add(n.id, id); });
    });
    return out;
  }

  function kindOf(id) {
    for (var i = 0; i < NODES.length; i++) {
      if (NODES[i].id === id) return NODES[i].kind;
    }
    return 'tex';
  }

  // вертикальная полоса между столбцами k и k+1
  function laneX(k) {
    return PAD + k * (CELL_W + COL_GAP) + CELL_W + COL_GAP / 2;
  }

  // источники «рёберных» данных идут в нижнюю шину; остальные — в верхнюю
  function isEdgeBus(id, kind) {
    return kind === 'tex' && (/^wire/.test(id) || /^rastEdges/.test(id));
  }

  // n портов вокруг центра: шаг не больше step и не вылезает из span
  function spreadPorts(n, center, step, span) {
    var out = [];
    if (n <= 0) return out;
    var st = n > 1 ? Math.min(step, span / (n - 1)) : 0;
    for (var i = 0; i < n; i++) out.push(center + (i - (n - 1) / 2) * st);
    return out;
  }

  // Связи «шинами» (принцип конвейера в Factorio). У каждого источника
  // (буфер или текстура) один ствол:
  //   • если следующий справа проход читает источник — короткая ветка прямо в
  //     него (развилка уходит из ствола в полосе между столбцами);
  //   • остальные потребители уходят в шину — горизонтальную дорожку над
  //     станцией (верхняя шина) или под станцией (нижняя — только рёберные
  //     данные: rastEdges* и wire_*), а из шины к каждому проходу идёт
  //     вертикальное ответвление в его верхний/нижний край;
  //   • связи «проход → его текстуры» остаются короткими ветками вправо.
  // Так ни одна линия не проходит под узлами: вертикали идут только по пустым
  // полосам между столбцами, горизонтали — только по полосам шин.
  // Возвращает список путей для SVG.
  function planWires(edges, rects, rectById, stageH) {
    var nodeKind = {}, nodeOrder = {};
    NODES.forEach(function (n, i) { nodeKind[n.id] = n.kind; nodeOrder[n.id] = i; });
    function kind(id) { return nodeKind[id] || kindOf(id); }

    // 1) внутренние связи (проход → его выходные текстуры) и ресурсные
    var internal = [], resEdges = {};
    edges.forEach(function (e) {
      var A = rectById[e.a], B = rectById[e.b];
      if (!A || !B) return;
      var ka = kind(e.a), kb = kind(e.b);
      if (ka === 'pass' && (kb === 'tex' || kb === 'screen')) {
        internal.push(e);
      } else if ((ka === 'buf' || ka === 'tex') && kb === 'pass') {
        if (!resEdges[e.a]) resEdges[e.a] = [];
        resEdges[e.a].push(e);
      }
    });
    var srcIds = Object.keys(resEdges);
    srcIds.forEach(function (id) {
      resEdges[id].sort(function (a, b) { return rectById[a.b].col - rectById[b.b].col; });
    });

    // 2) прямая ветка в соседний проход, остальное — в шину
    var info = {}, topSources = [], botSources = [];
    srcIds.forEach(function (id) {
      var S = rectById[id], list = resEdges[id];
      var direct = null, bus = [];
      if (list.length && rectById[list[0].b].col === S.col + 1) {
        direct = list[0];
        bus = list.slice(1);
      } else {
        bus = list.slice();
      }
      var side = null;
      if (bus.length) {
        side = isEdgeBus(id, kind(id)) ? 'bottom' : 'top';
        // нижняя шина не должна упираться в узел-примечание под проходом
        if (side === 'bottom') {
          for (var bi = 0; bi < bus.length; bi++) {
            var pid = bus[bi].b;
            for (var ni = 0; ni < NODES.length; ni++) {
              if (NODES[ni].near === pid) side = 'top';
            }
          }
        }
        if (side === 'top') topSources.push(id); else botSources.push(id);
      }
      info[id] = { direct: direct, bus: bus, side: side };
    });

    // 3) вертикальные отрезки в полосах между столбцами (своё место каждому)
    var laneSlots = {}, slotX = {};
    function addSlot(lane, key) {
      if (!laneSlots[lane]) laneSlots[lane] = [];
      laneSlots[lane].push(key);
    }
    var passOuts = {};
    internal.forEach(function (e) {
      var key = 'out:' + e.a + '>' + e.b;
      addSlot(rectById[e.a].col, key);
      if (!passOuts[e.a]) passOuts[e.a] = [];
      passOuts[e.a].push(e);
    });
    srcIds.forEach(function (id) {
      var S = rectById[id], inf = info[id];
      if (inf.direct) { inf.dirKey = 'dir:' + id; addSlot(S.col, inf.dirKey); }
      if (inf.bus.length) { inf.trunkKey = 'bus:' + id; addSlot(S.col, inf.trunkKey); }
    });
    Object.keys(laneSlots).forEach(function (lane) {
      var slots = laneSlots[lane], cx = laneX(Number(lane));
      var n = slots.length;
      var st = n > 1 ? Math.min(8, (COL_GAP - 24) / (n - 1)) : 0;
      slots.forEach(function (key, i) {
        slotX[key] = cx + (i - (n - 1) / 2) * st;
      });
    });

    // 4) порты входа: слева — прямые ветки, сверху/снизу — ответвления шин
    var directBy = {}, topBy = {}, botBy = {};
    srcIds.forEach(function (id) {
      var inf = info[id];
      if (inf.direct) {
        var dpid = inf.direct.b;
        if (!directBy[dpid]) directBy[dpid] = [];
        directBy[dpid].push(inf.direct);
      }
      for (var i = 0; i < inf.bus.length; i++) {
        var e = inf.bus[i];
        var bmap = inf.side === 'bottom' ? botBy : topBy;
        if (!bmap[e.b]) bmap[e.b] = [];
        bmap[e.b].push(e);
      }
    });
    var leftPortY = {}, topPortX = {}, botPortX = {};
    Object.keys(directBy).forEach(function (pid) {
      var list = directBy[pid], P = rectById[pid];
      var ys = spreadPorts(list.length, P.y + P.h / 2, 12, Math.max(16, P.h - 24));
      list.forEach(function (e, i) { leftPortY[e.a + '>' + e.b] = ys[i]; });
    });
    function assignPortX(bucket, out) {
      Object.keys(bucket).forEach(function (pid) {
        var list = bucket[pid], P = rectById[pid];
        list.sort(function (a, b) {
          return (nodeOrder[a.a] - nodeOrder[b.a]) || (a.a < b.a ? -1 : 1);
        });
        var xs = spreadPorts(list.length, P.x + P.w / 2, 16, Math.max(24, P.w - 40));
        list.forEach(function (e, i) { out[e.a + '>' + e.b] = xs[i]; });
      });
    }
    assignPortX(topBy, topPortX);
    assignPortX(botBy, botPortX);

    // 5) дорожки шин: верхняя над станцией, нижняя под станцией
    var stTop = Infinity, stBot = -Infinity;
    rects.forEach(function (r) {
      if (r.col > 0) {
        if (r.y < stTop) stTop = r.y;
        if (r.y + r.h > stBot) stBot = r.y + r.h;
      }
    });
    if (!isFinite(stTop)) { stTop = 0; stBot = stageH; }
    var BUS_STEP = 6;
    var topY = {}, botY = {};
    topSources.sort(function (a, b) { return nodeOrder[a] - nodeOrder[b]; });
    botSources.sort(function (a, b) { return nodeOrder[a] - nodeOrder[b]; });
    var topBand = Math.max(0, topSources.length - 1) * BUS_STEP;
    var topStart = stTop - 56 - topBand;
    if (topStart < PAD + 12) topStart = PAD + 12;
    topSources.forEach(function (id, i) { topY[id] = topStart + i * BUS_STEP; });
    var botBand = Math.max(0, botSources.length - 1) * BUS_STEP;
    var botMax = stageH - PAD - 12 - botBand;
    var botStart = Math.min(stBot + 56, botMax);
    if (botStart < PAD + 12) botStart = PAD + 12;
    botSources.forEach(function (id, i) { botY[id] = botStart + i * BUS_STEP; });

    // 6) пути
    var paths = [];
    function add(pts, a, b, cls, opt) {
      var o = { pts: pts, a: a, b: b || '', cls: 'e-' + cls, both: false };
      if (opt) {
        if (opt.noArrow) o.noArrow = true;
        if (opt.both) o.both = true;
        if (opt.bus) o.bus = true;
        if (opt.outArrow) o.outArrow = true;
        if (opt.trunkOf) { o.trunkOf = opt.trunkOf; o.feeds = opt.feeds || []; }
      }
      paths.push(o);
    }

    // проход → его текстуры/экран: короткая ветка вправо в своей полосе
    Object.keys(passOuts).forEach(function (pid) {
      var P = rectById[pid];
      var list = passOuts[pid].slice();
      list.sort(function (a, b) { return rectById[a.b].y - rectById[b.b].y; });
      var firstOut = true;   // выходная стрелка на узле — одна на все ветки
      list.forEach(function (e) {
        var T = rectById[e.b];
        var lx = slotX['out:' + e.a + '>' + e.b];
        add([[P.x + P.w, P.y + P.h / 2], [lx, P.y + P.h / 2],
          [lx, T.y + T.h / 2], [T.x, T.y + T.h / 2]],
          e.a, e.b, kindOf(e.a), { both: e.both, outArrow: firstOut });
        firstOut = false;
      });
    });

    // ресурс (буфер/текстура) → проходы: ствол, прямая ветка и шина
    srcIds.forEach(function (id) {
      var S = rectById[id], inf = info[id];
      var sx = S.x + S.w, sy = S.y + S.h / 2;
      var cls = kindOf(id);
      var trunkX = inf.trunkKey ? slotX[inf.trunkKey] : 0;
      var trackY = 0, portMap = null;
      if (inf.bus.length) {
        trackY = inf.side === 'top' ? topY[id] : botY[id];
        portMap = inf.side === 'top' ? topPortX : botPortX;
        var maxDrop = -Infinity, feeds = [];
        for (var bi = 0; bi < inf.bus.length; bi++) {
          var key = inf.bus[bi].a + '>' + inf.bus[bi].b;
          var dx = portMap[key];
          if (dx > maxDrop) maxDrop = dx;
          feeds.push(inf.bus[bi].b);
        }
        add([[sx, sy], [trunkX, sy], [trunkX, trackY], [maxDrop, trackY]],
          id, '', cls, { noArrow: true, bus: true, outArrow: true, trunkOf: id, feeds: feeds });
      }
      // ветка в соседний проход (развилка сразу у узла)
      if (inf.direct) {
        var e = inf.direct, T = rectById[e.b];
        var dirX = slotX[inf.dirKey];
        var py = leftPortY[e.a + '>' + e.b];
        var pts;
        var outA = false;
        if (inf.bus.length) {
          pts = [[trunkX, sy], [dirX, sy], [dirX, py], [T.x, py]];
        } else {
          pts = [[sx, sy], [dirX, sy], [dirX, py], [T.x, py]];
          outA = true;   // ветка выходит прямо из узла — своя выходная стрелка
        }
        add(pts, e.a, e.b, cls, { both: e.both, outArrow: outA });
      }
      // ответвления от шины — вертикально в верхний/нижний край прохода
      for (var q = 0; q < inf.bus.length; q++) {
        var be = inf.bus[q], BP = rectById[be.b];
        var x = portMap[be.a + '>' + be.b];
        var portY = inf.side === 'top' ? BP.y : BP.y + BP.h;
        add([[x, trackY], [x, portY]], be.a, be.b, cls, { both: be.both });
      }
    });

    return paths;
  }

  // ломаная в SVG-путь со скруглёнными углами
  function pathFrom(pts) {
    var p = [];
    for (var i = 0; i < pts.length; i++) {
      var q = pts[i];
      if (p.length && Math.abs(p[p.length - 1][0] - q[0]) < 0.5 &&
          Math.abs(p[p.length - 1][1] - q[1]) < 0.5) continue;
      p.push(q);
    }
    var o = [p[0]];
    for (var k = 1; k < p.length - 1; k++) {
      var a = o[o.length - 1], b = p[k], c = p[k + 1];
      if ((Math.abs(a[0] - b[0]) < 0.5 && Math.abs(b[0] - c[0]) < 0.5) ||
          (Math.abs(a[1] - b[1]) < 0.5 && Math.abs(b[1] - c[1]) < 0.5)) continue;
      o.push(b);
    }
    o.push(p[p.length - 1]);
    if (o.length < 2) return '';

    var r = 6;
    var d = 'M' + o[0][0].toFixed(1) + ',' + o[0][1].toFixed(1);
    for (var m = 1; m < o.length - 1; m++) {
      var pr = o[m - 1], cu = o[m], nx = o[m + 1];
      var d1 = Math.sqrt(Math.pow(cu[0] - pr[0], 2) + Math.pow(cu[1] - pr[1], 2)) || 1;
      var d2 = Math.sqrt(Math.pow(nx[0] - cu[0], 2) + Math.pow(nx[1] - cu[1], 2)) || 1;
      var rr = Math.min(r, d1 / 2, d2 / 2);
      var ux = (cu[0] - pr[0]) / d1, uy = (cu[1] - pr[1]) / d1;
      var vx = (nx[0] - cu[0]) / d2, vy = (nx[1] - cu[1]) / d2;
      d += ' L' + (cu[0] - ux * rr).toFixed(1) + ',' + (cu[1] - uy * rr).toFixed(1) +
        ' Q' + cu[0].toFixed(1) + ',' + cu[1].toFixed(1) +
        ' ' + (cu[0] + vx * rr).toFixed(1) + ',' + (cu[1] + vy * rr).toFixed(1);
    }
    var last = o[o.length - 1];
    d += ' L' + last[0].toFixed(1) + ',' + last[1].toFixed(1);
    return d;
  }

  // ---- сборка диаграммы ------------------------------------------------------

  // Схема одна на весь рендер: пересобираем, только если сменился набор текстур
  // или буферов. bufList — renderer.bufferSources(): id, подпись, список данных.
  TexPanel.prototype.build = function (list, bufList) {
    if (!this.map) return;
    var self = this;
    bufList = bufList || [];
    var byId = {};
    list.forEach(function (s) { byId[s.id] = s; });
    this.srcById = byId;
    var bufById = {};
    bufList.forEach(function (b) { bufById[b.id] = b; });

    var sig = list.map(function (s) { return s.id; }).join(',') + '|' +
      bufList.map(function (b) { return b.id; }).join(',');
    if (this.cells && this.sig === sig) return;
    this.sig = sig;
    this.cells = {};
    this.nodes = {};
    this.toggles = [];
    this.icons = {};
    this.bufSizes = {};
    this.bufWhens = {};
    this.shares = {};
    this.statVals = {};
    this.edges = [];
    this.map.textContent = '';

    var stage = document.createElement('div');
    stage.className = 'dg-stage';

    // 1) узлы — в порядке NODES, пока без координат (меряем их высоту)
    var made = [];
    NODES.forEach(function (n) {
      var el = null;
      if (n.kind === 'pass') el = self.passNode(n);
      else if (n.kind === 'buf') el = self.bufNode(n, bufById[n.id]);
      else if (n.kind === 'stat') el = n.varNode ? self.varNode(n) : self.statNode(n);
      else if (n.kind === 'note') el = self.noteNode(n);
      else el = self.texNode(n.id, n.kind === 'tex' ? byId[n.id] : null);
      el.style.width = CELL_W + 'px';
      el.style.left = '0px';
      el.style.top = '0px';
      stage.appendChild(el);
      self.nodes[n.id] = el;
      self.bindSelect(el, n.id);
      made.push({ n: n, el: el });
    });
    if (this.sel && !this.nodes[this.sel]) this.sel = null;
    this.map.appendChild(stage);

    // 2) раскладка по графу связей: высоты узлов измерены, столбцы и порядок
    //    в них считает layoutGraph (ручных col/row у узлов больше нет)
    var heights = {};
    made.forEach(function (m) { heights[m.n.id] = m.el.offsetHeight || 0; });
    var edges = edgesOf();
    var lay = layoutGraph(NODES, heights);
    made.forEach(function (m) {
      m.el.style.left = lay.x[m.n.id] + 'px';
      m.el.style.top = lay.y[m.n.id] + 'px';
    });
    var W = lay.W, H = lay.H;
    stage.style.width = W + 'px';
    stage.style.height = H + 'px';

    // прямоугольники узлов для прокладки стрелок
    var rects = NODES.map(function (n) {
      var el = self.nodes[n.id];
      return { id: n.id, col: lay.col[n.id], x: el.offsetLeft, y: el.offsetTop,
        w: el.offsetWidth, h: el.offsetHeight };
    });
    var rectById = {};
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    rects.forEach(function (r) {
      rectById[r.id] = r;
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    });
    this.bounds = { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
    this.layoutView();

    // разводка шинами: ствол от узла, прямая ветка в соседний проход и
    // верхняя/нижняя шины с вертикальными ответвлениями (planWires)
    var wirePaths = planWires(edges, rects, rectById, H);

    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'dg-edges');
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    var defs = document.createElementNS(NS, 'defs');
    // две стрелки: in — наконечник в конце пути (вход в ноду, остриё у края),
    // out — у начала пути (выход из ноды, остриё наружу — видно из-под ноды)
    function mkMarker(id, refX) {
      var marker = document.createElementNS(NS, 'marker');
      marker.setAttribute('id', id);
      marker.setAttribute('viewBox', '0 0 8 8');
      marker.setAttribute('refX', String(refX));
      marker.setAttribute('refY', '4');
      // размер в координатах схемы, а не в толщинах линии: иначе на
      // выделенных путях (толщина 2.8) стрелка раздувается втрое
      marker.setAttribute('markerUnits', 'userSpaceOnUse');
      marker.setAttribute('markerWidth', '8');
      marker.setAttribute('markerHeight', '8');
      marker.setAttribute('orient', 'auto');
      var mp = document.createElementNS(NS, 'path');
      mp.setAttribute('d', 'M0,0 L8,4 L0,8 z');
      mp.setAttribute('fill', 'context-stroke');
      marker.appendChild(mp);
      defs.appendChild(marker);
    }
    mkMarker('dg-arrow', 7);
    mkMarker('dg-arrow-out', 0);
    svg.appendChild(defs);

    wirePaths.forEach(function (w) {
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', pathFrom(w.pts));
      p.setAttribute('class', w.cls + (w.bus ? ' bus' : ''));
      if (w.outArrow) p.setAttribute('marker-start', 'url(#dg-arrow-out)');
      else if (w.both) p.setAttribute('marker-start', 'url(#dg-arrow)');
      if (!w.noArrow) p.setAttribute('marker-end', 'url(#dg-arrow)');
      svg.appendChild(p);
      self.edges.push({ el: p, a: w.a, b: w.b || null,
        trunkOf: w.trunkOf || null, feeds: w.feeds || null });
    });

    stage.insertBefore(svg, stage.firstChild);


    // текстуры, которых нет на схеме, не прячутся: отдельный пунктирный ряд
    var known = {};
    NODES.forEach(function (n) { if (n.kind === 'tex' || n.kind === 'screen') known[n.id] = 1; });
    var extra = list.filter(function (s) { return !known[s.id]; });
    if (extra.length) {
      var box = document.createElement('div');
      box.className = 'dg-extra';
      var note = document.createElement('div');
      note.className = 'tf-warn';
      note.setAttribute('data-i18n', 'game-engine.tfOffline');
      note.textContent = GE.t('game-engine.tfOffline', 'not on the diagram: add a node for this texture');
      box.appendChild(note);
      var row = document.createElement('div');
      row.className = 'dg-extra-row';
      extra.forEach(function (s) {
        var el = self.texNode(s.id, s);
        el.style.width = CELL_W + 'px';
        row.appendChild(el);
      });
      box.appendChild(row);
      this.map.appendChild(box);
    }

    this.refreshIcons();
    this.syncPick();
    this.paintSelection();
    this.layoutView();
  };

  // ---- размеры на узлах и в заголовке ----------------------------------------

  // сколько занимает каждый буфер и текстура (renderer.gpuMemory) — в шапку
  // узла; сумма буферов и текстур — в заголовок раздела
  TexPanel.prototype.paintMemory = function (mem) {
    if (mem) this.mem = mem;
    mem = this.mem;
    if (!mem) return;
    var i;
    for (i = 0; i < mem.buffers.length; i++) {
      var b = mem.buffers[i];
      var sz = this.bufSizes && this.bufSizes[b.id];
      if (sz) {
        sz.textContent = fmtBytes(b.bytes);
        sz.title = (b.buffer || b.id) + ' · ' + b.bytes + ' B';
      }
      var when = this.bufWhens && this.bufWhens[b.id];
      if (when) {
        var wi = whenInfo(b.update);
        when.textContent = wi.text;
        when.dataset.state = wi.state;
      }
    }
    var tex = {};
    for (i = 0; i < mem.textures.length; i++) {
      var t = mem.textures[i];
      tex[t.id] = t;
    }
    this.texMem = tex;
    var rr = this.renderer();
    this.paintStages(rr && rr.gpuStages ? rr.gpuStages() : null);
    this.paintRaster(rr);
    this.paintVariant(rr);
    for (var id in this.cells) {
      var tm = tex[id];
      if (!tm) continue;
      var cells = this.cells[id];
      for (var k = 0; k < cells.length; k++) {
        if (!cells[k].size) continue;
        cells[k].size.textContent = fmtBytes(tm.bytes);
        cells[k].size.title = tm.w + '×' + tm.h + ' · ' + tm.format + ' · ' + tm.bytes + ' B';
      }
    }
    this.showStatus();
  };

  // доля времени кадра GPU на узлах проходов: renderer.gpuStages() →
  // { sky:{ms,share}, scene:…, wire:…, present:… } или null (меток времени нет)
  TexPanel.prototype.paintStages = function (st) {
    if (!this.shares) return;
    for (var id in this.shares) {
      var el = this.shares[id];
      var d = st && st[id];
      if (d) {
        el.textContent = GE.t('game-engine.tfShare', '{0}% · {1} ms',
          [d.share.toFixed(d.share < 10 ? 1 : 0), d.ms.toFixed(2)]);
        el.dataset.state = 'on';
        el.title = GE.t('game-engine.tfShareTitle', 'share of the frame time on the GPU, measured with timestamp queries', []);
      } else {
        el.textContent = GE.t('game-engine.tfShareOff', '—');
        el.dataset.state = 'off';
        el.title = GE.t('game-engine.tfShareOffTitle', 'the pass did not run in this frame, or the browser does not give GPU timestamps', []);
      }
    }
  };

  // Пока раздел открыт, раз в полсекунды обновляем только надписи памяти и
  // «когда обновлялся»: кадры могут не рисоваться (статика), а время идёт.
  TexPanel.prototype.startMemTimer = function () {
    var self = this;
    if (this.memTimer) return;
    this.memTimer = setInterval(function () {
      if (!self.panel || !self.panel.open) { self.stopMemTimer(); return; }
      var r = self.renderer();
      if (!r || !r.gpuMemory) return;
      self.paintMemory(r.gpuMemory());
      if (r.gpuStages) self.paintStages(r.gpuStages());
    }, 500);
  };

  TexPanel.prototype.stopMemTimer = function () {
    if (this.memTimer) { clearInterval(this.memTimer); this.memTimer = null; }
  };

  // текст заголовка: номер кадра, fps и время кадра, показываемая текстура,
  // занятая видеопамять
  TexPanel.prototype.statusText = function () {
    var parts = [];
    if (this.frames > 0) {
      var txt = GE.t('game-engine.tfFrameNo', 'frame {0}', [String(this.frames)]);
      var r = this.renderer();
      var viewId = r ? (r.viewId || null) : null;
      if (viewId && this.srcById[viewId]) {
        var src = this.srcById[viewId];
        txt += ' · ' + GE.t('game-engine.tfViewing', 'viewing: {0}',
          [GE.t(src.label, src.fb || viewId)]);
      }
      parts.push(txt);
    }
    var st = null;
    try { st = this.getStats ? this.getStats() : null; } catch (e) { st = null; }
    if (st && st.fps > 0) {
      parts.push(GE.t('game-engine.tfPerf', '{0} fps · {1} ms',
        [String(Math.round(st.fps)), st.avg.toFixed(1)]));
    }
    if (this.mem && this.mem.bytes) {
      var mb = this.mem.bytes;
      parts.push(GE.t('game-engine.memTotal',
        'video memory {0} ({1} buffers + {2} textures)',
        [fmtBytes(mb.total), fmtBytes(mb.buffers), fmtBytes(mb.textures)]));
    }
    return parts.join(' · ');
  };

  TexPanel.prototype.showStatus = function () {
    this.setStatus(this.statusText());
  };

  // ---- обновление узлов ------------------------------------------------------

  function infoOf(id, g, viewId) {
    var parts = [];
    if (id === 'screen') {
      parts.push(viewId ? GE.t('game-engine.tfViewOn', 'viewing a texture') :
        GE.t('game-engine.tfOnScreen', 'final render'));
      parts.push(g.src[0] + '×' + g.src[1]);
      return parts.join(' · ');
    }
    parts.push(g.src[0] + '×' + g.src[1], g.fmt);
    if (g.empty) parts.push(GE.t('game-engine.texGone', 'pass has not drawn yet'));
    else if (g.allSky) parts.push(GE.t('game-engine.texNoSurfaces', 'no surface hit: sky only'));
    else if (g.note) parts.push(g.note);
    if (g.by) parts.push(g.by);
    return parts.join(' · ');
  }

  TexPanel.prototype.paint = function (res) {
    var got = (res && res.got) || {};
    var r = this.renderer();
    var viewId = r ? (r.viewId || null) : null;
    for (var id in this.cells) {
      var cells = this.cells[id];
      var g = got[id];
      for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        if (!g) {
          c.info.textContent = GE.t('game-engine.texGone', 'pass has not drawn yet');
          continue;
        }
        try {
          var img = new ImageData(g.pix, g.w, g.h);
          if (c.canvas.width !== g.w || c.canvas.height !== g.h) {
            c.canvas.width = g.w;
            c.canvas.height = g.h;
          }
          c.ctx.putImageData(img, 0, 0);
        } catch (e) {
          c.info.textContent = GE.t('game-engine.texGone', 'pass has not drawn yet');
          continue;
        }
        c.info.textContent = infoOf(id, g, viewId);
      }
    }
    this.syncPick();
    // в заголовке — номер кадра, показ текстуры и занятая видеопамять
    this.showStatus();
  };

  GE.TexPanel = TexPanel;
})(window.GE = window.GE || {});
