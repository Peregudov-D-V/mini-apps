/* app.js — точка входа мини-приложения «game engine».
   Здесь только запуск, переключение сцен и цикл кадров: GPU → рендерер → сцена → камера.
   Сами сцены — в js/scene/, настройки рендера — в js/ui/panels.js. */
(function (GE) {
  'use strict';

  var canvas = document.getElementById('gpu-canvas');
  var hud = new GE.HUD();
  var panels = new GE.Panels();
  // раздел «промежуточные текстуры»: показывает то, что уже нарисовано проходами
  // (небо, кадр тел, маску, буферы расстояний) — без повторного рендера сцены
  var texPanel = new GE.TexPanel();

  // Вставка на другую страницу: ?embed=1 — только кадр, без обвязки; сцена и
  // настройки рендера берутся из адреса (?scene=demo&scale=0.5&auto=0), в память
  // браузера ничего не пишется (Store.lock) — у одного домена настройки общие,
  // и вставленный кадр не должен затирать настройки самого движка.
  var EMBED = /[?&]embed=1/.test(location.search);
  if (EMBED) {
    try { document.documentElement.classList.add('embed'); } catch (e) {}
    if (GE.Store) GE.Store.lock = true;
  }

  var renderer = null;
  var camera = null;
  var perf = null;
  var gfx = null;            // настройки рендера, общие для всех сцен
  var touch = null;          // экранное управление (js/ui/touch.js)
  var active = null;         // { def, settings, inst } — открытая сцена
  var paused = false;
  var uiAt = 0;              // когда последний раз обновляли строку состояния и отладку
  var embedOn = true;        // вставка на главной: кадры идут, только пока карточка на экране
  var embedReady = false;    // вставка: первый кадр финальным путём уже нарисован (шейдеры готовы)
  var embedFailed = false;   // вставка: сбой запуска или счёта — хозяин покажет свою надпись

  // Ход кадра. dynamic — содержимое меняется: рисуем кадр движения, авто-масштаб
  // держит частоту в полосе 30…45; static — содержимое застыло, рисовать нечего:
  // проходы не запускаются вовсе (полного кадра с плитками больше нет).
  var mode = 'dynamic';
  var dynScale = 1;          // рабочий масштаб движения: к нему возвращаемся из статики
  var lastWork = 0;          // цена последнего кадра, мс: что дороже — процессор или видеоядро
  // сколько последний кадр занимал видеоядро, мс. Живёт здесь, а не в startEngine:
  // отладочной строке нужно это число, а она объявлена на уровне файла (перед движком)
  var lastWait = 0;
  var auto = null;           // авто-масштаб (js/perf/autoscale.js): ПИД по частоте кадров
  var primsPrev = 0;         // сколько тел было в прошлом кадре
  var costPrev = 0;          // цена прошлого кадра в единицах стоимости (js/scene/cost.js)

  // ---- движок и его перезапуск ----
  var gpu = null;            // адаптер и устройство: после сбоя их делают заново
  var engineRun = 0;         // поколение движка: перезапуск гасит прежний цикл кадров
  var restarting = false;    // перезапуск уже идёт — второй не нужен
  var startSceneId = '';     // сцена, с которой начали (на неё же возвращаемся)
  var FAULT_KINDS = ['compile', 'pipeline', 'lost'];   // виды нарочной поломки (адрес ?crash=)
  var lastFailKind = '';     // вид последнего сбоя: от него зависит, как перезапускать
  var clockReset = null;     // сброс часов кадра своего запуска (возврат на вкладку)

  var SCALE_MIN = 0.01;      // предел авто-масштаба: кадр в единицы пикселей
  var SCALE_MAX = 4;         // верхний предел: 4× — проверка за старое слабое устройство

  // Версия ЭТОГО файла. Поднимается вместе с app.json: страница сравнивает её
  // с версией на сервере и, если они разные, значит в браузере остался старый
  // код из кеша — тогда кеш чистится и страница перезагружается сама (syncBuild).
  var BUILD = '2.2.3';

  // какие старые ползунки переехали в сцену-стенд при миграции
  var LEGACY_SCENE_KEYS = ['sunHeight', 'speed', 'exposure'];

  function clampScale(v) {
    return Math.min(SCALE_MAX, Math.max(SCALE_MIN, isFinite(v) ? v : 1));
  }

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  // ---- старые настройки одной кучей → две рамки: сцена отдельно, рендер отдельно ----
  function migrate() {
    // авто-масштаб стал включённым по умолчанию: у набора настроек старой версии поля v
    // нет — включаем его один раз, дальше уважаем выбор человека
    var rawGfx = GE.Store.raw('gfx');
    var saved = null;
    try { saved = rawGfx ? JSON.parse(rawGfx) : null; } catch (e) { saved = null; }
    if (!saved || saved.v !== 5) {
      var cur = panels.readGfx();
      // авто-масштаб стал включённым по умолчанию: у очень старых настроек поля v
      // нет — включаем его один раз, дальше уважаем выбор человека
      if (!saved || saved.v !== 2) cur.auto = 1;
      // v4: рубильник «objects» (тела целиком) разошёлся на два прохода — грани и рёбра
      if (saved && saved.objects !== undefined && saved.objects < 0.5) {
        cur.faces = 0;
        cur.edges = 0;
      }
      // v5: отладочная строка стала главной галочкой списка отладки — один раз
      // снимаем её, чтобы список был свернут и раскрывался включением
      cur.debug = 0;
      cur.v = 5;
      panels.saveGfx(cur);
    }
    // v6: модели рисует растеризатор — пары «рейкаст / растр» переключаются на него
    if (!saved || (saved.v || 0) < 6) {
      var c6 = panels.readGfx();
      c6.facesRaster = 1; c6.facesRay = 0;
      c6.edgesRaster = 1; c6.wireMesh = 0;
      c6.v = 6;
      panels.saveGfx(c6);
    }

    var raw = GE.Store.raw('settings');
    if (!raw) return;

    var old = null;
    try { old = JSON.parse(raw); } catch (e) { return; }
    if (!old || typeof old !== 'object') return;

    if (!GE.Store.raw('gfx')) {
      var g = panels.readGfx();
      if (isNum(old.scale)) g.scale = clampScale(old.scale);
      if (isNum(old.auto)) g.auto = old.auto > 0.5 ? 1 : 0;
      if (isNum(old.shadows)) g.shadows = old.shadows > 0.5 ? 1 : 0;
      panels.saveGfx(g);
    }

    var demo = GE.Scenes.get('demo');
    if (demo && !GE.Store.raw('scene.demo')) {
      var s = GE.Scenes.defaults(demo);
      for (var i = 0; i < LEGACY_SCENE_KEYS.length; i++) {
        var k = LEGACY_SCENE_KEYS[i];
        if (isNum(old[k]) && (k in s)) s[k] = old[k];
      }
      panels.saveScene(demo, s);
    }

    GE.Store.drop('settings');
  }

  // Есть ли что рисовать рёбрами (общий рубильник + хоть один вид тел + хоть один
  // запущенный компонент). То же правило, что в js/scene/pack.js → counts.w биты 1–3, 7–9.
  function wireWanted() {
    if (!gfx || !(gfx.edges > 0.5)) return false;
    var prims = gfx.wirePrims === undefined || gfx.wirePrims > 0.5;
    var mesh = gfx.wireMesh === undefined || gfx.wireMesh > 0.5;
    var boxes = gfx.wireBoxes > 0.5;
    var round = gfx.wireRound === undefined || gfx.wireRound > 0.5;
    var poly = gfx.wirePoly === undefined || gfx.wirePoly > 0.5;
    var box = gfx.wireBox === undefined || gfx.wireBox > 0.5;
    var shapes = prims || mesh || boxes;
    var comps = (round && prims) || (poly && (prims || mesh)) || (box && boxes);
    // рёбра моделей от растеризатора (шаг 2) — тоже повод запустить сборку рёбер
    var rasterEdges = gfx.edgesRaster === undefined || gfx.edgesRaster > 0.5;
    return (shapes && comps) || rasterEdges;
  }

  // ---- настройки рендера поменялись: масштаб кадра и замеры заново ----
  function applyGfx() {
    // Рубильники проходов — у рендерера; выключенный шейдер не собирается, а
    // включённый после отказа получает ещё один заход (retryScene / ensureSkyShader).
    renderer.skyOn = gfx.sky === undefined ? true : gfx.sky > 0.5;
    renderer.facesOn = gfx.faces === undefined ? true : gfx.faces > 0.5;
    // v2 (2.0): путь кадра, тир дерева, отражения, мягкие тени, авто-понижение
    renderer.v2On = gfx.v2 === undefined ? true : gfx.v2 > 0.5;
    renderer.visOn = gfx.vis === undefined ? true : gfx.vis > 0.5;
    renderer.v2Refl = gfx.v2Refl > 0.5;
    renderer.v2Soft = gfx.v2Soft > 0.5;
    renderer.v2MaskBlur = gfx.v2MaskBlur > 0.5;
    renderer.v2AA = gfx.v2AA > 0.5;
    renderer.v2AutoDown = gfx.v2AutoDown === undefined ? true : gfx.v2AutoDown > 0.5;
    if (GE.Tree) GE.Tree.keepLevel = !renderer.v2AutoDown;
    renderer.wireOn = wireWanted();
    renderer.wirePacking = renderer.wireOn;   // без рёбер и записи каркасов не собираются
    renderer.objectsOn = renderer.facesOn || renderer.wireOn;
    if (renderer.skyOn) renderer.ensureSkyShader();
    if (renderer.facesOn || renderer.wireOn) renderer.retryScene();
    // галочки на узлах схемы повторяют настройки (после «Сброса», пресета, сбоя)
    if (texPanel.sync) texPanel.sync(gfx);

    renderer.pixelScale = clampScale(gfx.scale);
    renderer.resize();
    perf.reset();
    GE.failCtx.scale = renderer.pixelScale;   // сбой запишет, каким было разрешение

    // любая смена настроек — снова работаем как обычно и обязательно перерисовываем:
    // размер кадра мог измениться, а разрешение в сверку содержимого не входит
    mode = 'dynamic';
    dynScale = renderer.pixelScale;
    if (auto) auto.reset();   // у нового набора настроек своя цена кадра
    renderer.forceDraw();
  }

  // отладочная строка поверх кадра: коротко и латиницей, чтобы не мешать переводу.
  // Какие части показывать, решает список отладки (панель → «Отладка», ключи gfx
  // dbgFrame … dbgWork); сняты все — строка пустая и не показывается.
  function debugText(counts) {
    var s = perf.stats;
    var on = function (k) { return gfx[k] === undefined || gfx[k] > 0.5; };
    var short = GE.fmtShort || function (v) { return String(Math.round(v)); };
    var out = [];

    // подпись показа: на экране сейчас промежуточная текстура вместо финального кадра
    if (renderer.viewId) {
      var list = renderer.previewSources();
      var fb = renderer.viewId;
      for (var vi = 0; vi < list.length; vi++) if (list[vi].id === renderer.viewId) fb = list[vi].fb || fb;
      out.push('view: ' + fb);
    }

    if (on('dbgFrame')) {
      out.push('fps ' + s.fps.toFixed(0) + ' · ' + s.avg.toFixed(1) + ' ms');
      // разбивка кадра: cpu — работа страницы, wait — сколько шейдер держал ядро.
      // Рывок видно по тому, что выросло: cpu (страница) или wait (геймкарта)
      out.push('p95 ' + s.p95.toFixed(1) + ' · max ' + s.worst.toFixed(1) +
        ' · cpu ' + s.cpu.toFixed(1) + ' · wait ' + lastWait.toFixed(1));
    }

    if (on('dbgCam') || on('dbgScene')) {
      var shown = renderer.pixelScale;
      var p3 = [];
      if (on('dbgCam')) {
        // угол обзора ведёт dolly zoom: по нему видно, где сейчас камера между телевиком и широким углом
        p3.push('fov ' + Math.round(camera.fov * 180 / Math.PI) + '°');
        p3.push(renderer.renderW + '×' + renderer.renderH);
        p3.push(shown.toFixed(2) + '×');
      }
      if (on('dbgScene')) {
        // цена кадра — в условных единицах стоимости (js/scene/cost.js), а не в телах:
        // 12 сфер и одна модель на 20 тыс. треугольников — не «13 тел»
        p3.push(short(Math.round(counts.cost || counts.total)) + ' cost');
        p3.push(short(counts.total) + ' prim');
        p3.push(short(counts.nodes) + ' node');
      }
      out.push(p3.join(' · '));
    }

    if (on('dbgTree')) {
      // Заполнение дерева: на экран — только доля от теоретического предела
      // (8^8 = 16 777 216 листьев). По уровням — GE.treeFill() в консоли.
      var fill = renderer.treeStats ? renderer.treeStats.fill * 100 : 0;
      var fillText = (fill >= 0.01 ? fill.toFixed(2) : fill.toPrecision(2)) + '%';
      out.push('tree ' + fillText + ' of ' + short(renderer.treeStats ? renderer.treeStats.leaves : 16777216) +
        ' · builds ' + renderer.treeBuilds +
        // каркасы: сколько записей линий читает шейдер и сколько не влезло в буфер
        // (второе число — цена за размер буфера, а не за сцену)
        ' · wire ' + short(renderer.wireCount) +
        (renderer.wireOverflow ? '+' + short(renderer.wireOverflow) : '') +
        (renderer.treeStats && renderer.treeStats.ms ? ' · ' + renderer.treeStats.ms.toFixed(1) + ' ms' : '') +
        // сколько тел в сцене динамичные: остальные лежат в буфере с первого кадра
        // (js/scene/pack.js → dynamic: 0)
        (renderer.treeStats && renderer.treeStats.dynamic < counts.total - 1 ?
          ' · dyn ' + short(renderer.treeStats.dynamic) : '') +
        // сторож систем координат (js/scene/pack.js): тело вне своей коробки —
        // ошибка, из-за которой отсев режет геометрию; в норме этой части строки нет
        (renderer.packOutside ? GE.t('game-engine.outOfBox', ' · OUT OF BOXES ') + renderer.packOutside +
          ' (' + renderer.packGap.toFixed(2) + ')' : ''));
    }

    // экранные данные (js/scene/screen.js): сколько объектов в кадре, какую долю
    // экрана занимают их коробки и описанные сферы, ближайшая грань и цена теста
    if (on('dbgScreen') && counts.view && counts.view.entities > 0) {
      out.push('vis ' + short(counts.view.visible) + '/' + short(counts.view.entities) +
        ' · box ' + counts.view.boxPct.toFixed(1) + '% · sph ' + counts.view.spherePct.toFixed(1) + '%' +
        ' · near ' + counts.view.near.toFixed(1) + ' m' +
        (counts.view.csgGroups ? ' · csg ' + short(counts.view.csgGroups) + '/' + short(counts.view.csgParts) : '') +
        (counts.view.hidden ? ' · hid ' + short(counts.view.hidden) : '') +
        ' · ' + counts.view.ms.toFixed(2) + ' ms');
    }

    if (on('dbgGpu')) {
      var gpuMs = (s.gpu === null || s.gpu === undefined) ? '—' : s.gpu.toFixed(2);
      // доли времени кадра GPU по стадиям (метки времени вокруг проходов)
      var gs = renderer.gpuStages ? renderer.gpuStages() : null;
      var gsText = '';
      if (gs) {
        var gparts = [];
        var gnames = [['sky', 'sky'], ['raster', 'raster'], ['rasterEdge', 'r-edge'],
          ['gbuf', 'gbuf'], ['shadow', 'shadow'], ['light', 'light'],
          ['wireRound', 'round'], ['wirePoly', 'poly'], ['wireBox', 'box'],
          ['wireMerge', 'merge'], ['present', 'blit']];
        for (var gi = 0; gi < gnames.length; gi++) {
          var gd = gs[gnames[gi][0]];
          if (gd) gparts.push(gnames[gi][1] + ' ' + Math.round(gd.share) + '%');
        }
        if (gparts.length) gsText = ' · gpu stages ' + gparts.join(' · ');
        // счётчики растеризатора: сколько вызовов draw, треугольников и линий за кадр
        var rs = renderer.rasterStats;
        if (rs && rs.models) {
          gsText += ' · rast ' + rs.calls + ' calls · ' + short(rs.tris) + ' tri · ' +
            short(rs.edges) + ' line';
        }
      }
      var occ = s.occ > 0 ? Math.round(s.occ) + '%' : '—';
      var state = mode === 'static' ? ' · idle' : '';
      out.push('cpu ' + s.cpu.toFixed(2) + ' · gpu ' + gpuMs + ' · core ' + occ + state + gsText);
    }

    if (on('dbgWork')) {
      // авто-масштаб: включён — какая полоса, что решил регулятор и какие
      // масштабы сейчас в игре (кадр движения / потолок из ползунка); выключен — просто масштаб
      var autoInfo = gfx.auto > 0.5
        ? 'on · ' + GE.AUTO_FPS_MIN + '–' + GE.AUTO_FPS_MAX + ' fps · ' +
          (auto ? auto.report() + ' · ' : '') +
          renderer.pixelScale.toFixed(2) + '× / ' + clampScale(gfx.scale).toFixed(2) + '×'
        : 'off · ' + clampScale(gfx.scale).toFixed(2) + '×';
      out.push('work ' + lastWork.toFixed(1) + ' ms · auto ' + autoInfo +
        (mode !== 'dynamic' ? ' · move back to ' + dynScale.toFixed(2) + '×' : ''));
    }

    return out.join('\n');
  }

  // ---- открыть сцену: свой набор объектов, своё окружение, своё положение камеры ----
  function switchScene(id) {
    var def = GE.Scenes.get(id) || GE.Scenes.all()[0];
    var settings = EMBED ? GE.Scenes.defaults(def) : panels.readScene(def);
    var inst = def.create();

    active = { def: def, settings: settings, inst: inst };
    // другая сцена — другой набор тел: статичная часть могла не сдвинуться ни на метр,
    // и по ключам этого не видно, поэтому просим полную перекладку явно
    GE.repackAll = true;
    if (!EMBED) GE.Store.setText('activeScene', def.id);
    hud.setScene(def);
    GE.failCtx.scene = def.id;   // сбой запишет, какая сцена была открыта

    camera.reset(def.camera);
    gyroSetup(def);            // сцена с гироскопом: нейтраль от её камеры, датчик заново
    if (touch) touch.reset();   // джойстик и кнопки высоты начинают с нуля
    perf.reset();
    uiAt = 0;

    // новая сцена — снова динамика с выбранного масштаба
    mode = 'dynamic';
    dynScale = clampScale(gfx ? gfx.scale : 1);
    if (auto) auto.reset();   // у новой сцены своя цена кадра
    renderer.forceDraw();

    panels.buildScene(def, settings, inst, null, gfx, applyGfx);
    renderer.resize();

    // первое обновление: окружение (солнце, яркость) приходит из сохранённых ползунков
    inst.update(0, settings);
    panels.setStatus(inst.status ? inst.status(settings) : '');
  }

  // «Сброс»: ползунки этой сцены и камера — к значениям по умолчанию, замеры заново
  function resetScene() {
    if (!active) return;

    var def = active.def;
    var fresh = GE.Scenes.defaults(def);
    for (var k in fresh) active.settings[k] = fresh[k];
    panels.saveScene(def, active.settings);
    panels.syncScene(def, active.settings);

    active.inst.reset();
    active.inst.update(0, active.settings);
    camera.reset(def.camera);
    gyroSetup(def);
    if (touch) touch.reset();

    perf.reset();
    uiAt = 0;
    mode = 'dynamic';
    dynScale = clampScale(gfx ? gfx.scale : 1);
    if (auto) auto.reset();
    renderer.forceDraw();
    panels.setStatus(active.inst.status ? active.inst.status(active.settings) : '');
    renderer.resize();
  }


  // ---- мостик для эталонных кадров (js/test/frames.js) ----------------------
  // Тест ведёт приложение теми же путями, что и игрок: открывает сцену, ставит
  // настройки, останавливает время. Наружу отдаётся только это состояние —
  // своего пути отрисовки у теста нет, иначе он проверял бы не то, что на экране.
  GE.view = {
    scene: function (id) { switchScene(id); },
    sceneId: function () { return active ? active.def.id : ''; },
    inst: function () { return active ? active.inst : null; },
    settings: function () { return active ? active.settings : null; },
    get gfx() { return gfx; },
    get camera() { return camera; },
    applyGfx: applyGfx,
    pause: function (v) { hud.setPaused(!!v); },
    paused: function () { return hud.paused(); },
    gfxSnapshot: function () {
      var o = {};
      for (var k in gfx) o[k] = gfx[k];
      return o;
    },
    // Состояние ветвей дерева и слотов-листьев (активные/запечённые/мёртвые):
    // { builds, nodes:[{index,state,active,frozen,dead,box,parent,children,...}],
    //   leaves:[{index,node,state,dead,dynamic,inTree,kind}] }
    nodeStates: function () { return renderer ? renderer.nodeStates() : null; },
    branchStates: function () { return renderer ? renderer.branchStates() : []; },
    leafStates: function () { return renderer ? renderer.leafStates() : []; },
    // Заморозка/разморозка ветвей и удаление целой ветви одним битом.
    freeze: function (ni) { return renderer ? renderer.freezeBranch(ni) : 0; },
    unfreeze: function (ni) { return renderer ? renderer.unfreezeBranch(ni) : 0; },
    killBranch: function (ni) { return renderer ? renderer.killBranch(ni) : false; },
    reviveBranch: function (ni) { return renderer ? renderer.reviveBranch(ni) : false; },
    // Мёртвые слоты: удалить/восстановить объект, список свободных, загрузка в слот.
    killObject: function (i) { return renderer ? renderer.killObject(i) : false; },
    restoreObject: function (i) { return renderer ? renderer.restoreObject(i) : false; },
    freeSlots: function () { return renderer ? renderer.freeSlots() : []; },
    takeDeadSlot: function () { return renderer ? renderer.takeDeadSlot() : -1; },
    reuseSlot: function (i, obj) { return renderer ? renderer.reuseSlot(i, obj) : false; },
    requestUpload: function (what) { return renderer ? renderer.requestUpload(what) : false; },
    freeSpace: function () { return renderer ? renderer.treeFreeSpace() : null; },
    // гироскоп: нужно ли сцене, стоит ли подписка, поймано ли нейтральное положение
    gyro: function () {
      return { want: gyro.want, on: gyroOn(), listening: gyro.listening, ready: gyro.ready };
    },
    // fps и времена кадра самого движка: их читает отладка страницы-хозяина
    stats: function () { return perf ? perf.stats : null; },
    // состояние для страницы-хозяина: готов ли кадр (шейдеры собраны) и не упал ли движок
    status: function () {
      return { ready: embedReady, failed: embedFailed, kind: lastFailKind || '',
        scene: active ? active.def.id : '' };
    },
    // вернуть как было: настройки рендера, открытую сцену, паузу
    restore: function (sceneId, snapshot) {
      for (var k in snapshot) {
        if (Object.prototype.hasOwnProperty.call(snapshot, k)) gfx[k] = snapshot[k];
      }
      panels.saveGfx(gfx);
      panels.syncGfx(gfx);
      if (sceneId && GE.Scenes.get(sceneId)) switchScene(sceneId);
      applyGfx();
    }
  };

  // ---- вспомогательное вокруг сбоев ------------------------------------------

  // запись о сбое из gpu.js → вид исключения для надписи на экране
  function errorOf(rep) {
    // повтор одного и того же сбоя — числом рядом с сообщением, а не второй записью
    var msg = rep.n > 1
      ? rep.msg + '\n' + GE.t('game-engine.repeat', '(repeat ×{0})', [String(rep.n)])
      : rep.msg;
    var e = new Error(msg);
    if (rep.src) e.src = rep.src;
    e.__reported = true;
    return e;
  }

  // погасить устройство: при перезапуске это наш собственный шаг, а не сбой
  function stopDevice(g) {
    if (!g || !g.device) return;
    try {
      g.device.__restarting = true;
      g.device.destroy();
    } catch (e) {}
  }

  // «Сбросить кэш» вместо Ctrl+F5: чистим Cache Storage и Service Worker,
  // каждый файл страницы (скрипты, шейдеры, стили) заново тянем мимо кэша —
  // так обновляется и HTTP-кэш самого браузера, иначе новая app.js
  // могла остаться старой до 10 минут, а затем открываем страницу по новому адресу.
  // Настройки сцены (localStorage) при этом не трогаются.
  // Зовётся кнопкой и автоматически при смене версии (см. syncBuild).
  function clearCacheAndReload(stamp) {
    var jobs = [];
    if (window.caches && caches.keys) {
      jobs.push(caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) { return caches.delete(k); }));
      }));
    }
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      jobs.push(navigator.serviceWorker.getRegistrations().then(function (list) {
        return Promise.all(list.map(function (reg) { return reg.unregister(); }));
      }));
    }
    // все ресурсы этой страницы: тот же адрес, но с обходом кэша и записью в него
    var urls = [];
    try {
      urls = performance.getEntriesByType('resource').map(function (e) { return e.name; })
        .filter(function (u) { return u.indexOf(location.origin) === 0; });
    } catch (e) {}
    for (var i = 0; i < urls.length; i++) {
      jobs.push(fetch(urls[i], { cache: 'reload' }).catch(function () {}));
    }
    Promise.all(jobs).catch(function () {}).then(function () {
      location.replace(versionedUrl(stamp));
    });
  }

  // адрес страницы с новой меткой версии; прежние параметры (?crash=, ?touch=)
  // сохраняются — иначе авто-обновление стёрло бы нарочно включённое из адреса
  function versionedUrl(stamp) {
    var query = location.search.replace(/^\?/, '').split('&');
    var keep = [];
    for (var i = 0; i < query.length; i++) {
      if (!query[i]) continue;
      if (query[i].split('=')[0] === 'v') continue;
      keep.push(query[i]);
    }
    keep.push('v=' + stamp);
    return location.pathname + '?' + keep.join('&');
  }

  function wireCacheButton() {
    var btnCache = document.getElementById('btn-cache');
    if (!btnCache) return;
    btnCache.addEventListener('click', function () {
      btnCache.disabled = true;
      clearCacheAndReload(Date.now());
    });
  }

  // ---- версия сборки: обновление само чистит кэш --------------------------
  // Зачем. Скрипты и тексты шейдеров лежат в HTTP-кэше браузера: после правки
  // страница молча работает старым кодом, а движок всё равно печёт шейдер по
  // старому тексту — «ничего не изменилось», хотя на сервере файл новый.
  // Кнопка «Сбросить кэш» это лечит, но нажимать её руками каждый раз забывается.
  //
  // Теперь при запуске (и при каждой перезагрузке страницы) своя версия BUILD
  // сверяется с версией на сервере (app.json): не совпали — чистим кеш и
  // перезагружаемся. Метка buildTry помнит попытку: если сервер упорно отдаёт
  // ту же версию, второй перезагрузки не будет (иначе получилось бы кольцо).
  // В песочнице (window.GEDesk) проверка выключена: там своя перезагрузка по
  // номеру правки, и вторая только мешала бы.
  async function syncBuild() {
    if (window.GEDesk) return false;
    if (location.protocol === 'file:') return false;   // без http файлы не скачать
    var fresh = '';
    try {
      var res = await fetch('./app.json', { cache: 'no-store' });
      if (!res.ok) return false;
      fresh = String((await res.json()).version || '');
    } catch (e) { return false; }
    if (!fresh) return false;
    if (EMBED) {
      // вставка на главной: движок обновили — чистим свой кеш и перезагружаемся
      // по новому адресу; метка v не даёт зациклиться, если сервер отдаёт старое
      if (fresh === BUILD) return false;
      if (/[?&]v=/.test(location.search)) return false;
      return true;
    }
    var tried = GE.Store.text('buildTry', '');
    if (fresh === BUILD) {
      GE.Store.setText('build', fresh);        // страница на актуальной версии
      if (tried) GE.Store.setText('buildTry', '');
      return false;
    }
    if (tried === fresh) {                    // под эту версию кеш уже чистили
      GE.Store.setText('build', fresh);        // дальше работаем этой версией
      return false;
    }
    GE.Store.setText('buildTry', fresh);
    return true;
  }

  // ---- настройки из адреса для вставки (?embed=1) ------------------------------
  // ?scene=demo — какую сцену показать, ?scale=0.5 — разрешение кадра,
  // ?auto=0 — без авто-масштаба. Работают только вместе с ?embed=1.
  function embedSceneId() {
    var m = /[?&]scene=([a-z0-9_-]+)/i.exec(location.search);
    return m ? m[1] : '';
  }

  // адрес внешней сцены (?sceneSrc=): сцена и её настройки лежат на странице-хозяине
  // (главной), движок только подключает её скрипт. Только тот же источник:
  // исполнять чужой скрипт внутри движка нельзя.
  function embedSceneSrc() {
    var m = /[?&]sceneSrc=([^&#]+)/i.exec(location.search);
    if (!m) return '';
    var s = '';
    try { s = decodeURIComponent(m[1]); } catch (e) { return ''; }
    if (!s) return '';
    try {
      var u = new URL(s, location.href);
      if (u.origin !== location.origin) return '';
      return u.href;
    } catch (e) { return ''; }
  }

  // Подключить скрипт внешней сцены (он сам зовёт GE.Scenes.define) и
  // дождаться, пока он выполнится; ошибка — просто false, останется своя сцена.
  function loadSceneScript(href) {
    return new Promise(function (resolve) {
      var done = false;
      function fin(ok) { if (done) return; done = true; resolve(ok); }
      try {
        var el = document.createElement('script');
        el.src = href;
        el.onload = function () { fin(true); };
        el.onerror = function () { fin(false); };
        (document.head || document.documentElement).appendChild(el);
        setTimeout(function () { fin(false); }, 5000);
      } catch (e) { fin(false); }
    });
  }

  function embedGfx(g) {
    // вставка по умолчанию: половина разрешения, без авто-масштаба, 75% времени ядра
    g.scale = 0.5;
    g.auto = 0;
    g.duty = 0.75;
    // настройки вставки, объявленные самой сценой (def.gfx): они лежат у неё,
    // на странице-хозяине, а не в движке; параметры адреса их перекрывают
    var def = GE.Scenes.get(embedSceneId());
    if (def && def.gfx) {
      for (var k in def.gfx) {
        if (Object.prototype.hasOwnProperty.call(def.gfx, k)) g[k] = def.gfx[k];
      }
    }
    var m = /[?&]scale=([0-9]*\.?[0-9]+)/.exec(location.search);
    if (m) {
      var v = parseFloat(m[1]);
      if (isFinite(v) && v > 0) g.scale = clampScale(v);
    }
    if (/[?&]auto=0/.test(location.search)) g.auto = 0;
    if (/[?&]auto=1/.test(location.search)) g.auto = 1;
    var dm = /[?&]duty=([0-9]*\.?[0-9]+)/.exec(location.search);
    if (dm) {
      var dv = parseFloat(dm[1]);
      if (isFinite(dv) && dv > 0 && dv <= 1) g.duty = dv;
    }
    // сцена без каркасов (def.plain): линии и растеризатор не собираются вовсе —
    // ни шейдеров, ни проходов, ни записей каркасов в буфере
    if (def && def.plain) {
      g.edges = 0; g.wirePrims = 0; g.wireMesh = 0; g.wireBoxes = 0;
      g.wireRound = 0; g.wirePoly = 0; g.wireBox = 0; g.edgesRaster = 0;
      g.facesRaster = 0; g.facesRay = 0; g.faces = 1;
    }
    return g;
  }

  // ---- гироскоп (сцена с def.gyro): наклон телефона вращает камеру вокруг сцены ------
  // Датчик ориентации шлёт window.deviceorientation. На iOS он просит разрешение
  // жестом (DeviceOrientationEvent.requestPermission), а у вставки pointer-events:
  // none — своих касаний нет, поэтому разрешение спрашивает родительская страница
  // через GE.gyroAsk(). Нейтраль запоминается при первом отсчёте: как телефон
  // держат в начале, от того и считаются отклонения. Влево-вправо — камера едет
  // по кругу (yaw), вперёд-назад — меняется подъём (pitch).
  var gyro = {
    want: false,       // текущей сцене нужен гироскоп (def.gyro)
    listening: false,  // подписка на deviceorientation уже стоит
    ready: false,      // нейтральное положение запомнено
    baseYaw: 0.75, basePitch: 0.32, h0: 0, v0: 0
  };

  function gyroOn() {
    return gyro.want && !/[?&]gyro=0/.test(location.search);
  }

  // экран мог быть повёрнут: в альбомной ориентации оси датчика меняются местами
  function gyroTilt(beta, gamma) {
    var a = 0;
    try { a = (screen.orientation && screen.orientation.angle) || window.orientation || 0; } catch (e) {}
    a = ((a % 360) + 360) % 360;
    if (a === 90) return [-beta, gamma];
    if (a === 180) return [-gamma, -beta];
    if (a === 270) return [beta, -gamma];
    return [gamma, beta];
  }

  function gyroEvent(e) {
    gyroApply(e.beta, e.gamma);
  }

  function gyroListen() {
    if (gyro.listening || !gyroOn()) return;
    gyro.listening = true;
    window.addEventListener('deviceorientation', gyroEvent, { passive: true });
  }

  // Наклон → камера. Зовётся и своим датчиком (страница движка), и хозяином
  // вставки через GE.gyroFeed(beta, gamma): в рамке верхняя страница надёжнее,
  // у неё разрешение на датчик спрашивает сама iOS, а не дочерний документ.
  function gyroApply(beta, gamma) {
    if (!gyroOn() || !camera) return false;
    if (beta == null && gamma == null) return false;
    var t = gyroTilt(beta || 0, gamma || 0);
    var h = t[0], v = t[1];
    if (!gyro.ready) { gyro.h0 = h; gyro.v0 = v; gyro.ready = true; return true; }
    var dh = h - gyro.h0, dv = v - gyro.v0;
    // мёртвая зона: мелкое дрожание руки камеру не двигает
    if (dh > 1.5) dh -= 1.5; else if (dh < -1.5) dh += 1.5;
    if (dv > 1.5) dv -= 1.5; else if (dv < -1.5) dv += 1.5;
    // чувствительность усилена: 30° наклона — почти пол-оборота вокруг сцены
    if (dh > 30) dh = 30; else if (dh < -30) dh = -30;
    if (dv > 25) dv = 25; else if (dv < -25) dv = -25;
    camera.yaw = gyro.baseYaw - dh * (1.6 / 30);
    camera.pitch = Math.min(1.40, Math.max(0.02, gyro.basePitch + dv * (0.75 / 25)));
    return true;
  }

  GE.gyroFeed = function (beta, gamma) { return gyroApply(beta, gamma); };

  GE.gyroAsk = function () {
    if (!gyroOn()) return false;
    if (gyro.listening) return true;
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' &&
          typeof DeviceOrientationEvent.requestPermission === 'function') {
        DeviceOrientationEvent.requestPermission().then(function (res) {
          if (res === 'granted') gyroListen();
        }, function () {});
        return true;
      }
      gyroListen();       // Android и остальные: разрешение не нужно
      return true;
    } catch (e) { return false; }
  };

  function gyroSetup(def) {
    gyro.want = !!(def && def.gyro) && !/[?&]gyro=0/.test(location.search);
    var view = (def && def.camera) || {};
    gyro.baseYaw = isNum(view.yaw) ? view.yaw : 0.75;
    gyro.basePitch = isNum(view.pitch) ? view.pitch : 0.32;
    gyro.ready = false;
    if (!gyro.want) return;
    if (typeof DeviceOrientationEvent === 'undefined') return;
    // Android и прочие, где разрешение не спрашивают: у своей страницы подписываемся
    // сразу; iOS ждёт жеста — его даёт GE.gyroAsk(). Вставка на главной слушает
    // датчик сама (верхний документ) и льёт отсчёты в GE.gyroFeed
    if (!EMBED && typeof DeviceOrientationEvent.requestPermission !== 'function') gyroListen();
  }

  // ---- нарочная поломка шейдера (только по адресу) ---------------------------
  // ?crash=compile|pipeline|lost ломает движок через 1.5 с после запуска:
  // ошибка компиляции WGSL, отказ проверки, потеря устройства. Нужно для проверки
  // сбора сбоев и перезапуска на живом железе; в обычной работе не включается.
  // Вид из адреса: первое слово после ?crash= ("compile", "pipeline", "lost").
  // адрес вида ?crash=compile|pipeline|lost — поломка сама, через 1.5 с после запуска
  function crashFromAddress() {
    var m = /[?&]crash=([a-z]+)/.exec(location.search);
    var kind = m ? m[1] : '';
    return FAULT_KINDS.indexOf(kind) >= 0 ? kind : '';
  }

  async function provokeFault(kind) {
    if (!renderer || !renderer.fault) return;
    hud.setGpuStatus(GE.t('game-engine.faultRun', 'breaking the shader on purpose…'));
    try {
      await renderer.fault(kind);
    } catch (e) {
      // ошибка компиляции уже отправлена и показана — здесь только след в консоли
      console.error('[fault]', e);
    }
  }

  // ---- перезапуск движка: новое устройство, новые пайплайны, та же сцена ----
  // Не перезагрузка страницы: настройки, камера и выбранная сцена остаются,
  // а мёртвое устройство (после краха шейдера или перегруза) выбрасывается целиком.
  //
  // Три ступени, потому что после сброса драйвера новое устройство не всегда выходит:
  //   1) собрать заново (после перегруза — с заведомо лёгким кадром, см. safeGfx);
  //   2) не получилось за 8 с или упало — ещё один заход;
  //   3) и это не помогло — перезагрузить страницу: настройки в памяти устройства,
  //      ничего не потеряется, а повреждённое состояние видеоядра уйдёт с вкладкой.
  async function restartEngine() {
    if (restarting) return;
    restarting = true;
    engineRun += 1;            // старый цикл кадров умолкает
    embedFailed = false;
    embedReady = false;        // пока движок поднимается снова, хозяин снова видит заглушку
    hud.clearFail();
    hud.setGpuStatus(GE.t('game-engine.gpuRestart', 'restarting the engine…'));

    // перегруз или потеря устройства: вернуть картинку меньшим кадром,
    // иначе тот же кадр повесит видеоядро ещё раз
    var heavy = lastFailKind === 'hang' || lastFailKind === 'lost' || lastFailKind === 'frame';
    if (heavy) safeGfx();

    var ok = false;
    for (var attempt = 1; attempt <= 2 && !ok; attempt++) {
      var oldRenderer = renderer, oldGpu = gpu;
      renderer = null;
      gpu = null;
      try { if (oldRenderer) oldRenderer.dispose(); } catch (e) {}
      stopDevice(oldGpu);

      try {
        await withTimeout(startEngine(active ? active.def.id : startSceneId), 8000);
        ok = true;
      } catch (err) {
        console.error('[restart]', attempt, err);
        if (attempt === 2) {
          if (!err.__reported) GE.gpuFail('start', err);
          hud.fail(err, 'reload');
        }
      }
    }

    restarting = false;
    if (ok) lastFailKind = '';
  }

  // ждать не дольше: зависший запрос устройства не должен оставлять человека с пустым экраном
  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error(GE.t('game-engine.errRestartTimeout',
          'the GPU did not answer in {0} s', [String(Math.round(ms / 1000))])));
      }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); });
    });
  }

  // после перегруза: кадр мельче и авто-масштаб выключен — включать обратно
  // должен человек, когда увидит, что картинка жива
  function safeGfx() {
    var changed = gfx.scale > 0.25 || gfx.auto > 0.5;
    gfx.scale = 0.25;
    gfx.auto = 0;
    if (!changed) return;
    panels.saveGfx(gfx);
    panels.syncGfx(gfx);
  }

  // ---- запуск: сначала обвязка страницы, потом движок ------------------------
  // Обвязка (ползунки, камера, кнопки) делается один раз; движок поднимается
  // отдельной функцией, потому что после сбоя его надо собрать заново.
  async function boot() {
    // сначала версия: если в кеше остался старый код (BUILD не совпал с app.json),
    // дальше поднимать движок незачем — чистим кеш и перезагружаемся
    if (await syncBuild()) {
      hud.setGpuStatus(GE.t('game-engine.newBuild', 'new build — reloading with a clean cache…'));
      clearCacheAndReload(Date.now());
      return;
    }

    if (!EMBED) migrate();
    // вставка на главной: сцена может лежать на странице-хозяине (?sceneSrc=...);
    // её скрипт подключается до выбора сцены и до чтения её настроек (def.gfx)
    if (EMBED) {
      var sceneSrc = embedSceneSrc();
      if (sceneSrc) {
        var okScene = await loadSceneScript(sceneSrc);
        if (!okScene) console.warn('[scene] external scene did not load:', sceneSrc);
      }
    }
    gfx = EMBED ? embedGfx(panels.defaultGfx()) : panels.readGfx();

    // тексты шейдеров — сразу и параллельно, пока страница ещё собирается.
    // Что этой сцене и этим рубильникам не нужно, то и не скачивается: у сцены
    // без каркасов (def.plain, рёбра выключены) шейдеры линий не запрашиваются.
    var pre = ['./shaders/blit.wgsl', './shaders/sky.wgsl',
      './shaders/gbuf.wgsl', './shaders/shadow.wgsl', './shaders/light.wgsl',
      './shaders/primitives.wgsl', './shaders/data.wgsl',
      './shaders/common.wgsl', './shaders/params.wgsl'];
    if (gfx.facesRaster > 0.5 || gfx.edgesRaster > 0.5) {
      pre.push('./shaders/raster.wgsl', './shaders/raster_common.wgsl');
    }
    if (wireWanted()) {
      pre.push('./shaders/wire_raster.wgsl', './shaders/wire_round.wgsl',
        './shaders/wire_poly.wgsl', './shaders/wire_box.wgsl',
        './shaders/wire_merge.wgsl', './shaders/wires.wgsl');
    }
    GE.preloadShaders(pre);

    var defs = GE.Scenes.all();
    if (!defs.length) throw new Error('no scenes registered');

    var saved = EMBED ? embedSceneId() : GE.Store.text('activeScene', '');
    startSceneId = GE.Scenes.get(saved) ? saved : defs[0].id;

    perf = new GE.Perf(document.getElementById('perf-graph'));
    camera = new GE.Camera();
    GE.camera = camera;   // для проверки из консоли: куда смотрит камера и что нажато
    GE.attachInput(canvas, camera);

    // управление пальцем поверх кадра: джойстик, кнопки высоты, зум, пауза, полный экран
    touch = GE.attachTouch({
      camera: camera,
      onPause: function () { hud.togglePause(); },
      getPaused: function () { return hud.paused(); }
    });

    panels.buildGfx(gfx, applyGfx);
    // раздел отладки: отладочная строка поверх кадра и список к ней (сначала
    // только главная галочка; включена — список раскрывается)
    panels.buildDebug(gfx, applyGfx);
    // промежуточные текстуры: рендерер меняется после перезапуска, поэтому — функцией;
    // галочки на узлах схемы меняют те же настройки рендера (gfx), что и панель;
    // кнопка паузы на схеме — та же общая пауза движка, что и в панели
    texPanel.attach(function () { return renderer; }, function () { return gfx; }, function () {
      panels.saveGfx(gfx);
      applyGfx();
    }, {
      onPause: function () { hud.togglePause(); },
      getPaused: function () { return hud.paused(); },
      // fps и среднее время кадра — в строку состояния схемы (верхний правый угол)
      getStats: function () { return perf.stats; }
    });
    panels.buildSceneList(defs, startSceneId, switchScene);

    hud.onPause(function (value) {
      paused = value;
      if (touch) touch.setPaused(value);   // значок на кадре идёт за общим состоянием
      if (texPanel.setPaused) texPanel.setPaused(value);   // и на схеме рендера
    });
    hud.onReset(resetScene);
    hud.onRestart(restartEngine);

    // сбой GPU приходит записью из gpu.js: надпись на экране плюс кнопка перезапуска
    GE.onGpuFail(function (rep) {
      lastFailKind = rep.kind;
      embedFailed = true;
      hud.fail(errorOf(rep), rep.kind);
    });

    // полная страница на телефоне: первое касание — повод спросить разрешение
    // гироскопа (iOS); у вставки на главной это делает родительская страница
    if (!EMBED) {
      window.addEventListener('pointerdown', function () { GE.gyroAsk(); });
    }
    // вставка на главной: кадры идут, только пока карточка на экране
    if (EMBED && window.IntersectionObserver) {
      try {
        new IntersectionObserver(function (list) {
          var on = false;
          for (var i = 0; i < list.length; i++) if (list[i].isIntersecting) on = true;
          if (on === embedOn) return;
          embedOn = on;
          if (on && renderer) renderer.forceDraw();
        }, { threshold: 0.01 }).observe(canvas);
      } catch (e) {}
    }

    wireCacheButton();
    wireFrameTest();

    // вернулись на вкладку — начинаем мерить заново и перерисовываем.
    // Слушатель один на страницу: перезапуск движка не должен навешивать новые.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && touch) touch.reset();  // пальцы ушли со страницы
      if (clockReset) clockReset();    // часы кадра своего запуска: иначе скачок сцены
      if (perf) perf.reset();
      if (renderer) renderer.forceDraw();
    });

    await startEngine(startSceneId);

    // нарочная поломка из адреса: ?crash=compile|pipeline|lost
    var fault = crashFromAddress();
    if (fault) setTimeout(function () { provokeFault(fault); }, 1500);
  }

  // строка запекания больше не нужна: состояние шейдеров (печётся / готов / провал)
  // теперь показывают значки на узлах схемы рендера (js/ui/textures.js)


  // ---- кнопки эталонных кадров: проверка и запись ---------------------------
  function wireFrameTest() {
    var btnRun = document.getElementById('btn-frames');
    var btnRef = document.getElementById('btn-frames-ref');
    var line = document.getElementById('frames-status');
    if (!btnRun || !GE.FrameTest) return;

    function say(text) { if (line) line.textContent = text; }
    function fail(e) { say('✕ ' + ((e && e.message) ? e.message : e)); }

    btnRun.addEventListener('click', function () {
      btnRun.disabled = true;
      say(GE.t('game-engine.framesRunning', 'checking frames…'));
      GE.FrameTest.run().then(function (res) {
        if (!res) { say(''); return; }
        var text = res.map(function (r) {
          if (r.err) return r.id + ' ✕ ' + r.err;
          return r.id + ' ' + (r.ok ? '✓' : '✕') + ' ' + r.mean + ' / ' + r.bad + '%';
        }).join(' · ');
        say(text);
      }).catch(fail).then(function () { btnRun.disabled = false; });
    });

    btnRef.addEventListener('click', function () {
      btnRef.disabled = true;
      say(GE.t('game-engine.framesSaving', 'saving references…'));
      GE.FrameTest.downloadRefs().then(function (n) {
        say(GE.t('game-engine.framesSaved', 'saved {0} PNG → tests/ref/', [String(n)]));
      }).catch(fail).then(function () { btnRef.disabled = false; });
    });
  }

  // ---- движок: адаптер, устройство, рендерер и цикл кадров -------------------
  // Зовётся и при первом запуске, и при перезапуске после сбоя: всё, что живёт
  // на устройстве, строится заново.
  async function startEngine(sceneId) {
    var myRun = ++engineRun;   // поколение: старый цикл кадров увидит чужой номер и умолкнет

    hud.setGpuStatus(GE.t('game-engine.gpuAsking', 'asking for an adapter…'));
    var g = await GE.initGPU(canvas);
    if (myRun !== engineRun) { stopDevice(g); return; }   // пока ждали, попросили перезапуск

    gpu = g;
    // Программный адаптер (браузер отдал fallback): кадр считает процессор, поэтому
    // сразу мелкий кадр и без авто-масштаба — иначе первый же кадр упрётся в сторож.
    if (g.software) safeGfx();
    var adapterName = GE.describeAdapter(gpu.info) + (g.software ? ' · software' : '');
    hud.setGpuStatus(adapterName + ' · ' + gpu.format);
    GE.failCtx.adapter = adapterName;

    renderer = new GE.Renderer(gpu, canvas);
    GE.renderer = renderer;   // для проверки из консоли складки/поломки
    // Рубильники на момент запуска: выключенный шейдер не собирается вовсе
    renderer.skyOn = gfx.sky === undefined ? true : gfx.sky > 0.5;
    renderer.facesOn = gfx.faces === undefined ? true : gfx.faces > 0.5;
    renderer.v2On = gfx.v2 === undefined ? true : gfx.v2 > 0.5;
    renderer.v2Refl = gfx.v2Refl > 0.5;
    renderer.v2Soft = gfx.v2Soft > 0.5;
    renderer.v2MaskBlur = gfx.v2MaskBlur > 0.5;
    renderer.v2AA = gfx.v2AA > 0.5;
    renderer.v2AutoDown = gfx.v2AutoDown === undefined ? true : gfx.v2AutoDown > 0.5;
    if (GE.Tree) GE.Tree.keepLevel = !renderer.v2AutoDown;
    renderer.visOn = gfx.vis === undefined ? true : gfx.vis > 0.5;
    renderer.wireOn = wireWanted();
    renderer.wirePacking = renderer.wireOn;   // без рёбер и записи каркасов не собираются
    renderer.objectsOn = renderer.facesOn || renderer.wireOn;

    // Запекание шейдеров — значки на узлах схемы. Отказ снимает только свою
    // галочку и НЕ закрывает картинку плашкой: ошибка идёт в консоль и в телеметрию.
    renderer.onBake = function (which, state, ms) {
      texPanel.setBake(which, state, ms);
      if (state !== 'fail') return;
      // отказ растеризатора — пары рубильников переключаются обратно на рейкаст
      if (which === 'raster') {
        if (gfx.facesRaster > 0.5) { gfx.facesRaster = 0; gfx.facesRay = 1; }
        if (gfx.edgesRaster > 0.5) { gfx.edgesRaster = 0; gfx.wireMesh = 1; }
        panels.saveGfx(gfx);
        panels.syncGfx(gfx);
        renderer.wireOn = wireWanted();
        renderer.objectsOn = renderer.facesOn || renderer.wireOn;
        renderer.forceDraw();
        if (texPanel.sync) texPanel.sync(gfx);
        return;
      }
      var key = which === 'sky' ? 'sky' :
        which === 'wireMerge' ? 'edges' : which === 'wireRound' ? 'wireRound' :
          which === 'wirePoly' ? 'wirePoly' : which === 'wireBox' ? 'wireBox' : 'faces';
      if (gfx[key] > 0.5) {
        gfx[key] = 0;
        panels.saveGfx(gfx);
        panels.syncGfx(gfx);
        renderer.skyOn = gfx.sky > 0.5;
        renderer.facesOn = gfx.faces > 0.5;
        renderer.wireOn = wireWanted();
        renderer.objectsOn = renderer.facesOn || renderer.wireOn;
        renderer.forceDraw();
        if (texPanel.sync) texPanel.sync(gfx);
      }
    };
    await renderer.init('./shaders/gbuf.wgsl');
    if (myRun !== engineRun) { stopDevice(gpu); return; }
    renderer.watchSize();

    switchScene(sceneId);
    applyGfx();
    hud.clearFail();

    var last = performance.now();
    clockReset = function () { last = performance.now(); };
    var lastBusy = 0;      // сколько последний кадр занимал видеоядро, мс (для панели)
    var idleWait = 0;      // нарочный простой прошлого кадра, мс (настройка «core limit»)

    // ---- авто-масштаб ---------------------------------------------------------
    // Держит частоту в полосе 30…45 кадров в секунду. Решает GE.AutoScale
    // (js/perf/autoscale.js) — ПИД-регулятор: ниже полосы масштаб меньше
    // (кадр мельче — рисуется чаще), выше — больше, до выбранного потолка
    // качества. Внутри полосы не трогается вовсе, поэтому на 144 Гц экране
    // разрешение больше не гонится вниз ради 120 кадров, которых никто не просил.
    //
    // Почему по интервалу между кадрами, а не по времени ядра: очередь сообщает
    // о готовности кадра синхронно с показом, и любое измерение «от подачи до
    // готовности» получает пол в один период экрана — лёгкий и средний кадр дают
    // одно и то же число. Интервал же ограничен снизу обновлением экрана и честно
    // показывает, влезает кадр в него или нет.
    var vsyncMs = 16.7;   // период обновления экрана: меньшее из виденных значений

    // свой регулятор на каждый запуск движка: после перезапуска цена кадра
    // другая (другое устройство, мелкий кадр) — старые выводы не указ
    auto = new GE.AutoScale({ min: SCALE_MIN, max: SCALE_MAX });
    GE.auto = auto;   // для проверки из консоли: что видит и что решает регулятор

    // measuredMs — интервал без нарочного простоя; dynamic — содержимое меняется
    function adapt(measuredMs, dynamic) {
      if (!auto || !(gfx.auto > 0.5) || !dynamic || !(measuredMs > 0)) return;

      // самый короткий интервал и есть период экрана; ниже 6 мс не опускаемся —
      // туда попадают совпавшие метки времени, а не настоящие кадры
      if (measuredMs < vsyncMs && measuredMs > 5) vsyncMs = measuredMs;

      var before = renderer.pixelScale;
      var next = auto.push(measuredMs, before, clampScale(gfx.scale), primsPrev);
      if (next !== before) {
        renderer.pixelScale = next;
        dynScale = next;
        renderer.resize();   // полотно другого размера: кадр перерисуется сам
      }
    }

    function step(now) {
      var rawMs = now - last;
      last = now;
      // честный интервал: fps не врёт на тяжёлых кадрах
      var rawSec = Math.min(Math.max(rawMs / 1000, 0), 2);
      // шаг сцены — реальное время кадра, без обрезки: если кадр рисуется 140 мс,
      // сцена за эти 140 мс и сдвинется, иначе движение замедляется вместе с fps.
      // Потолок в 2 с — только страховка от возврата на вкладку и от сна машины
      var dt = rawSec;
      var t0 = performance.now();

      // размер полотна мог измениться (окно, поворот экрана): подгоняем буфер кадра,
      // и если он действительно поменялся — старую картинку надо перерисовать
      if (renderer.resize()) renderer.forceDraw();

      // Авто-масштаб включён — размер кадра движения выбирает он (js/perf/autoscale.js).
      // Выключен — разрешение всегда ровно то, что выбрано ползунком. Проверяем каждый
      // кадр: ни один другой путь (скачок тел, возврат из статики, наполнение) не
      // должен пережить снятый флаг, иначе флаг ничего не значит
      var autoOn = gfx.auto > 0.5;
      var chosen = clampScale(gfx.scale);
      if (!autoOn) {
        dynScale = chosen;
        if (renderer.pixelScale !== chosen) {
          renderer.pixelScale = chosen;
          renderer.resize();
          renderer.forceDraw();
        }
      }

      // камера живая всегда; на паузе сцена замирает, но ползунки продолжают работать
      camera.update(dt);
      active.inst.update(paused ? 0 : dt, active.settings);

      var counts = GE.writeFrame(renderer, active.inst, camera, gfx);
      GE.failCtx.prims = counts.cost || counts.total;   // перегруз пишется стоимостью кадра

      // ---- что рисуем в этом кадре -----------------------------------------------
      // Сверка содержимого на процессоре: объекты, камера, солнце, окружение.
      // Разрешение и игровое время в неё не входят — они меняются сами по себе.
      // Содержимое не меняется — проходы не запускаются вовсе (нагрузки на железо
      // в простое нет): на экране остаётся последний кадр. Полного кадра (плиток
      // на паузе) больше нет — кадр один, движения.
      var changed = renderer.contentChanged();
      var draw = changed;
      var objectsOn = (gfx.faces === undefined || gfx.faces > 0.5) || wireWanted();

      if (!objectsOn) {
        // Тела выключены: только небо. Нагрузка — как у пустой сцены.
        mode = 'static';
        if (changed) renderer.renderSkyOnly();
      } else if (changed) {
        if (mode !== 'dynamic') {
          // содержимое снова меняется: назад к рабочему масштабу движения — МГНОВЕННО,
          // одним кадром и без ступеней: движение не должно догонять разрешение.
          mode = 'dynamic';
          if (auto) auto.restart();   // замеры заново, без промежуточных и статичных кадров
          perf.reset();
          if (renderer.pixelScale !== dynScale) { renderer.pixelScale = dynScale; renderer.resize(); }
        }

        // Резко прибавилось тел (нажали «заполнить сразу», сдвинули куб, сменили сцену):
        // цена кадра растёт как число тел × площадь, поэтому в прежнем разрешении
        // один такой кадр мог бы подвесить телефон на секунды. Опускаем разрешение
        // по числу тел (не ниже десятой доли) — авто-масштаб потом поднимет обратно.
        // Только при включённом авто-масштабе: со снятым флагом разрешение не трогаем.
        if (autoOn && (counts.cost || counts.total) > costPrev * 2 && counts.cost > 256) {
          var keep = Math.max(0.1, Math.sqrt(costPrev / counts.cost));
          var fitPrims = clampScale(renderer.pixelScale * keep);
          if (fitPrims < dynScale) dynScale = fitPrims;
          if (renderer.pixelScale > fitPrims) { renderer.pixelScale = fitPrims; renderer.resize(); }
        }

        renderer.uploadAll();
        renderer.render();
        // вставка: шейдеры готовы, когда кадр пошёл финальным путём (v2) или
        // запасным (v2 не собрался / выключен) — до этого хозяин показывает заглушку
        if (EMBED && !embedReady) {
          var v2s = renderer.v2;
          if (v2s && (v2s.active || (v2s.failedKey && renderer.facePipes))) embedReady = true;
          else if (!renderer.v2On && renderer.facePipes) embedReady = true;
          else if (!renderer.facesOn) embedReady = true;
        }
      } else if (mode === 'dynamic') {
        // содержимое застыло: запоминаем рабочий масштаб движения, дальше не рисуем
        dynScale = renderer.pixelScale;
        mode = 'static';
      }

      // схема промежуточных текстур: каждый отрисованный кадр — свежие картинки
      // (пока раздел раскрыт; свёрнут — вызов сразу выходит)
      if (draw) texPanel.frame();

      // статистика: интервал между кадрами, занятость процессора, время GPU.
      // Не рисовали — пишем нулевую занятость ядра, чтобы это было видно в панели.
      var cpuMs = performance.now() - t0;
      lastWork = Math.max(cpuMs, lastBusy);
      lastWait = lastBusy;
      if (document.visibilityState !== 'hidden') {
        perf.push(rawMs, cpuMs, draw ? renderer.gpuMs() : null,
          counts.cost || counts.total, renderer.renderW * renderer.renderH,
          draw ? lastBusy : 0, draw ? 1 : 0);
      }
      perf.draw();

      // строки состояния и цифры обновляем пять раз в секунду: в статике это вся работа
      var nowT = performance.now();
      if (nowT - uiAt >= 200) {
        uiAt = nowT;
        hud.setInfo(renderer.renderW, renderer.renderH,
          counts.total, renderer.primBytes(), counts.cost);
        hud.setPerf(perf.stats, renderer.pixelScale);
        if (hud.setStages) hud.setStages(renderer.gpuStages ? renderer.gpuStages() : null);
        if (active.inst.status) panels.setStatus(active.inst.status(active.settings));
        hud.setDebug(gfx.debug > 0.5 ? debugText(counts) : '');
      }

      primsPrev = counts.total;
      costPrev = counts.cost || counts.total;
      // Для авто-масштаба — интервал без нарочного простоя «core limit»: это
      // выбранная пауза, а не нехватка мощности, и разрешение за неё не снижают
      // При выключенных телах кадр не зависит от масштаба кадра — авто-масштабу
      // нечего регулировать, и он не должен трогать разрешение.
      adapt(rawMs - idleWait, objectsOn && changed);
      return draw;
    }

    // ---- подача кадра: один кадр в полёте на видеокарте ----
    // Подавать кадр каждый тик экрана нельзя: при кадре в 140 мс цикл на 60 Гц набирал
    // бы минуты отложенной работы в очереди, видеоядро занято на 100% и вместе с ним
    // встаёт весь компьютер и интерфейс телефона. Поэтому процессор ждёт, пока поданный
    // кадр выполнится, — очередь не растёт, а камера, ползунки и меню остаются живыми.
    var busy = false;   // кадр подан, но ещё не выполнен

    // ---- сторож зависшего кадра ------------------------------------------------
    // Перегруз: шейдер считает слишком долго. Кадр подаётся целиком и прервать его
    // нельзя, onSubmittedWorkDone молчит, а страница при этом жива — только картинка
    // стоит. Несколько секунд молчания — это уже не медленный кадр, а зависание:
    // говорим об этом и останавливаем цикл, чтобы человек увидел кнопку «перезапустить».
    var WATCHDOG_MS = 4000;
    var watchdog = 0;
    var hung = false;

    function disarmWatchdog() {
      if (watchdog) { clearTimeout(watchdog); watchdog = 0; }
    }

    function armWatchdog() {
      if (watchdog) return;
      watchdog = setTimeout(function () {
        watchdog = 0;
        if (myRun !== engineRun || hung) return;
        hung = true;
        busy = false;
        GE.gpuFail('hang', new Error(GE.t('game-engine.errHang',
          'the GPU has not answered for {0} s: the frame is too heavy for it',
          [String(Math.round(WATCHDOG_MS / 1000))])));
      }, WATCHDOG_MS);
    }

    // Простой после кадра: настройка «core limit» разрешает шейдеру занимать ядро
    // не всё время. Внутри кадра работа не дробится — прервать шейдер нельзя, но между
    // кадрами железо отдыхает, и вместе с ним дышат композитор, меню и вся система.
    // 50% — кадр и простой равны, занятость ядра падает вдвое.
    function idleFor(busyMs, duty) {
      var d = (typeof duty === 'number' && duty > 0 && duty < 1) ? duty : 1;
      if (d >= 1) return 0;
      return busyMs * (1 / d - 1);
    }

    // Планировщик кадра. По умолчанию — requestAnimationFrame: кадр подаётся
    // в такт экрану, и на быстрой машине fps упирается в его частоту (60 Гц).
    // Галочка «ждать экран» в отладочном разделе снимает это ожидание:
    // очередь MessageChannel не знает про частоту экрана, кадры идут подряд,
    // и fps показывает настоящую цену кадра. Плата — ядро занято полностью
    // и меню/система могут подтормаживать: это режим замера.
    var vsyncPump = null;
    function nextFrame() {
      if (myRun !== engineRun) return;
      if (gfx && gfx.vsync === 0) {
        if (!vsyncPump) {
          var ch = new MessageChannel();
          ch.port1.onmessage = function () {
            if (myRun === engineRun) frame(performance.now());
          };
          vsyncPump = ch;
        }
        vsyncPump.port2.postMessage(0);
      } else {
        requestAnimationFrame(frame);
      }
    }

    // ошибка в кадре не должна молча убивать цикл: показываем её и останавливаемся.
    // Сбои шейдера приходят не сюда (их ловит gpu.js), а вот негодные данные кадра — сюда.
    function frame(now) {
      if (myRun !== engineRun || hung) return;   // движок перезапущен или кадр завис
      if (EMBED && !embedOn) { nextFrame(); return; }   // карточка ушла с экрана — не рисуем
      if (busy) { nextFrame(); return; }

      var drew = false;
      try {
        drew = step(now);
      } catch (err) {
        console.error(err);
        // после потери устройства кадр падает каждый раз — об этом уже сказано, молчим
        if (!(gpu && gpu.device && gpu.device.__lost)) {
          GE.gpuFail('frame', err);
          hud.fail(err, 'frame');
        }
        return;   // цикл стоит до перезапуска
      }

      // ничего не подавали — ждать нечего: сразу к следующей проверке
      if (!drew) { lastBusy = 0; nextFrame(); return; }

      // ждём именно этот кадр: onSubmittedWorkDone срабатывает, когда очередь опустела
      var queue = gpu.device.queue;
      if (typeof queue.onSubmittedWorkDone !== 'function') {
        nextFrame();
        return;
      }

      busy = true;
      var sentAt = performance.now();
      armWatchdog();

      function done() {
        disarmWatchdog();
        busy = false;
        lastBusy = performance.now() - sentAt;   // столько кадр занимал видеоядро
        var wait = idleFor(lastBusy, gfx.duty);
        idleWait = wait > 1 ? wait : 0;
        if (wait > 1) setTimeout(nextFrame, wait);   // простой: ядро свободно для других
        else nextFrame();
      }

      // устройство потеряно или ждать нечего — цикл всё равно продолжаем
      queue.onSubmittedWorkDone().then(done, done);
    }

    requestAnimationFrame(frame);
    // потерю устройства и незамеченные ошибки проверки ловит GE.watchDevice (gpu.js),
    // он же зовёт GE.gpuFail: надпись на экране и запись в телеметрию
  }

  boot().catch(function (err) {
    console.error(err);
    embedFailed = true;
    if (!err.__reported) GE.gpuFail('start', err);
    hud.fail(err, err.shader ? 'shader' : 'start');
  });
})(window.GE = window.GE || {});
