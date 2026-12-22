/* panels.js — панель настроек: выбор сцены, её ползунки, кнопки сцены
   и общие настройки рендера (масштаб кадра, авто-масштаб, тени).
   Сцены знают только свои значения; рендер — только свои. */
(function (GE) {
  'use strict';

  // настройки рендера: одни на все сцены (debug — отладочная строка поверх кадра)
  // duty — какую долю времени видеоядру разрешено занимать: остальное — простой,
  // чтобы композитор браузера, системные окна и меню успевали рисовать
  // auto — включён по умолчанию: без него слабое устройство сразу встаёт
  // v — версия набора настроек: по ней разовая миграция старых значений (см. app.js)
  // faces — поверхности, edges — общий рубильник линий, под ним компоненты
  // прохода рёбер (shaders/wire_round.wgsl, wire_poly.wgsl, wire_box.wgsl):
  //   wireRound (закруглённые линии: сферы, цилиндры, конусы), wirePoly (полигоны:
  //   кубы, прямоугольники, сетки моделей), wireBox (коробки дерева);
  //   внутри — прежние группы: wirePrims (каркас примитивов), wireMesh (рёбра
  //   полигональных моделей), wireBoxes (коробки дерева сцены).
  // Рубильники проходов (небо, грани, рёбра + группы) и значки запекания шейдеров
  // живут НА СХЕМЕ РЕНДЕРА (js/ui/textures.js): здесь их нет, чтобы не дублировать.
  // Раздел «отладка производительности»: vsync (ждать ли экран), edgePx (отсев
  // линий по экранному размеру), boxMax и wireMax (пределы), wireCull и
  // wireNoDepth — отладочные выключатели отсева и теста глубины.
  var GFX_DEFAULTS = { scale: 1, auto: 1, shadows: 1, debug: 0, duty: 1,
    dbgFrame: 1, dbgCam: 1, dbgScene: 1, dbgTree: 1, dbgScreen: 1, dbgGpu: 1, dbgWork: 1,
    faces: 1, edges: 1, wireRound: 1, wirePoly: 1, wireBox: 1,
    wirePrims: 1, wireMesh: 0, wireBoxes: 0,
    // растеризатор моделей (шаг 2): пары рубильников «рейкаст / растеризация»
    // взаимно исключающие (js/ui/textures.js): facesRay ↔ facesRaster, wireMesh ↔ edgesRaster
    facesRaster: 1, facesRay: 0, edgesRaster: 1,
    sky: 1, lodCam: 1, lodShadow: 1,
    vsync: 1, edgePx: 2, boxMax: 128, wireMax: 512, wireCull: 1, wireNoDepth: 0,
    // v2 (2.0): новый путь кадра; v2Refl — отражения/перенаправление луча,
    // v2Soft — мягкие тени (4 луча), v2MaskBlur — модификатор-размытие маски,
    // v2AA — сглаживание граней перед сборкой кадра (shaders/v2_aa.wgsl),
    // v2AutoDown — автоматическое понижение тира (иначе тир только растёт)
    v2: 1, v2Refl: 0, v2Soft: 0, v2MaskBlur: 0, v2AA: 0, v2AutoDown: 1,
    // vis (2.0.x): новая первичная видимость — растр в общие карты + depth-тест аналитики
    vis: 1,
    v: 6 };

  // масштаб кадра: 0.01 — предел, на котором видно только счётчик работы;
  // 3× и 4× — не для красоты: так проверяют движок за старое слабое устройство
  var SCALES = [
    { value: 0.01, text: '0.01×' },
    { value: 0.05, text: '0.05×' },
    { value: 0.1, text: '0.1×' },
    { value: 0.25, text: '0.25×' },
    { value: 0.5, text: '0.5×' },
    { value: 0.75, text: '0.75×' },
    { value: 1, text: '1×' },
    { value: 1.25, text: '1.25×' },
    { value: 1.5, text: '1.5×' },
    { value: 2, text: '2×' },
    { value: 2.5, text: '2.5×' },
    { value: 3, text: '3×' },
    { value: 4, text: '4×' }
  ];

  // упрощение на расстоянии: коробка меньше N пикселей — содержимое не ищется,
  // пересечение считается по самой коробке. Два регулятора: тень можно рисовать
  // хуже, чем видимый край (её ошибку видно меньше)
  var LOD_MAX = 16;

  var GFX_TOGGLES = [
    { key: 'auto', label: 'game-engine.autoScale', fb: 'auto scale' }
  ];

  // Части отладочной строки поверх кадра (ключи gfx → строки в app.js → debugText).
  // Список раскрывается галочкой «отладка поверх кадра».
  var DBG_PARTS = [
    { key: 'dbgFrame', label: 'game-engine.dbgFrame', fb: 'frame time' },
    { key: 'dbgCam', label: 'game-engine.dbgCam', fb: 'camera' },
    { key: 'dbgScene', label: 'game-engine.dbgScene', fb: 'scene' },
    { key: 'dbgTree', label: 'game-engine.dbgTree', fb: 'tree' },
    { key: 'dbgScreen', label: 'game-engine.dbgScreen', fb: 'on-screen data' },
    { key: 'dbgGpu', label: 'game-engine.dbgGpu', fb: 'gpu' },
    { key: 'dbgWork', label: 'game-engine.dbgWork', fb: 'work & auto' }
  ];

  // переключатели граней, теней и рёбер переехали на узлы схемы рендера
  // (js/ui/textures.js): небо — узел sky.wgsl, грани и тени — scene.wgsl,
  // компоненты рёбер и сборка — узлы wire_round.wgsl, wire_poly.wgsl,
  // wire_box.wgsl, wire_merge.wgsl.

  // нагрузка на ядро: внутри кадра шейдер всё равно занимает ядро целиком
  // (прервать его нельзя) — ограничиваем долю времени, а не саму работу
  var DUTIES = [
    { value: 1, text: '100%' },
    { value: 0.75, text: '75%' },
    { value: 0.5, text: '50%' },
    { value: 0.25, text: '25%' }
  ];

  // сохранённое значение может быть чужим — приводим к ближайшему из списка
  function nearestDuty(v) {
    var best = 1, dist = Infinity;
    for (var i = 0; i < DUTIES.length; i++) {
      var d = Math.abs(DUTIES[i].value - v);
      if (d < dist) { dist = d; best = DUTIES[i].value; }
    }
    return best;
  }

  function Panels() {
    var $ = function (id) { return document.getElementById(id); };

    this.el = {
      bar: $('scene-bar'),
      note: $('scene-note'),
      controls: $('scene-controls'),
      actions: $('scene-actions'),
      status: $('scene-status'),
      gfx: $('gfx-opts')
    };

    this.sliders = [];
    this.toggles = [];
    this.gfxToggles = [];
    this.gfxRef = null;
    this.sceneSelect = null;
    this.gfxSelect = null;
    this.dutySelect = null;
    this.lodSliders = [];
    this.gfxBoxes = [];
  }

  // ---- настройки рендера --------------------------------------------------

  Panels.prototype.readGfx = function () {
    return GE.Store.read('gfx', GFX_DEFAULTS);
  };

  // настройки рендера как в первый заход, без сохранённых: для вставки (?embed=1)
  Panels.prototype.defaultGfx = function () {
    var o = {};
    for (var k in GFX_DEFAULTS) o[k] = GFX_DEFAULTS[k];
    return o;
  };

  Panels.prototype.saveGfx = function (gfx) {
    GE.Store.write('gfx', gfx);
  };

  Panels.prototype.buildGfx = function (gfx, onChange) {
    var host = this.el.gfx;
    if (!host) return;
    var self = this;
    host.textContent = '';
    this.gfxBoxes = [];

    // масштаб рендера: самый быстрый способ разгрузить GPU
    var row = document.createElement('div');
    row.className = 'ctrl ctrl-row';

    var name = document.createElement('span');
    name.setAttribute('data-i18n', 'game-engine.scale');
    name.textContent = GE.t('game-engine.scale', 'render scale');

    var sel = document.createElement('select');
    SCALES.forEach(function (s) {
      var opt = document.createElement('option');
      opt.value = String(s.value);
      opt.textContent = s.text;
      sel.appendChild(opt);
    });
    sel.value = String(gfx.scale);
    sel.addEventListener('change', function () {
      gfx.scale = parseFloat(sel.value);
      self.saveGfx(gfx);
      if (onChange) onChange(gfx);
    });
    this.gfxSelect = sel;

    row.appendChild(name);
    row.appendChild(sel);
    host.appendChild(row);

    // нагрузка на ядро: сколько времени кадра шейдеру разрешено занимать видеоядро.
    // Внутри кадра работа не дробится (прервать шейдер нельзя), но между кадрами
    // остаётся простой — и на 4× слабая машина перестаёт вставать целиком
    var rowDuty = document.createElement('div');
    rowDuty.className = 'ctrl ctrl-row';

    var nameDuty = document.createElement('span');
    nameDuty.setAttribute('data-i18n', 'game-engine.coreLimit');
    nameDuty.textContent = GE.t('game-engine.coreLimit', 'core limit');

    var dutySel = document.createElement('select');
    DUTIES.forEach(function (d) {
      var opt = document.createElement('option');
      opt.value = String(d.value);
      opt.textContent = d.text;
      dutySel.appendChild(opt);
    });
    dutySel.value = String(nearestDuty(gfx.duty));
    dutySel.title = GE.t('game-engine.coreLimitHint',
      'share of frame time the shader may use the GPU core; the rest is left idle for the page and the system');
    dutySel.addEventListener('change', function () {
      gfx.duty = parseFloat(dutySel.value);
      self.saveGfx(gfx);
      if (onChange) onChange(gfx);
    });
    this.dutySelect = dutySel;

    rowDuty.appendChild(nameDuty);
    rowDuty.appendChild(dutySel);
    host.appendChild(rowDuty);

    // Упрощение на расстоянии: коробка дерева меньше N пикселей — содержимое
    // не ищется, пересечение считается по самой коробке. Два регулятора:
    // тень можно писать грубее, чем видимый край. 1 px — как было (почти без разницы).
    var lodRows = [
      { key: 'lodCam', label: 'game-engine.lodCam', fb: 'details: camera, px' },
      { key: 'lodShadow', label: 'game-engine.lodShadow', fb: 'details: shadows, px' }
    ];
    lodRows.forEach(function (d) {
      var rowL = document.createElement('label');
      rowL.className = 'ctrl';

      var topL = document.createElement('div');
      topL.className = 'ctrl-top';

      var nameL = document.createElement('span');
      nameL.setAttribute('data-i18n', d.label);
      nameL.textContent = GE.t(d.label, d.fb);

      var valL = document.createElement('span');
      valL.className = 'ctrl-val';
      valL.textContent = Math.round(gfx[d.key] || 1) + ' px';

      topL.appendChild(nameL);
      topL.appendChild(valL);

      var input = document.createElement('input');
      input.type = 'range';
      input.min = '1';
      input.max = String(LOD_MAX);
      input.step = '1';
      input.value = String(Math.round(gfx[d.key] || 1));
      input.addEventListener('input', function () {
        gfx[d.key] = parseFloat(input.value);
        valL.textContent = gfx[d.key] + ' px';
        self.saveGfx(gfx);
        if (onChange) onChange(gfx);
      });

      rowL.appendChild(topL);
      rowL.appendChild(input);
      host.appendChild(rowL);

      self.lodSliders.push({ key: d.key, input: input, val: valL });
    });

    // переключатели цены кадра
    var tools = document.createElement('div');
    tools.className = 'toggles';

    GFX_TOGGLES.forEach(function (def) {
      var lab = document.createElement('label');
      lab.className = 'toggle';

      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = gfx[def.key] > 0.5;
      box.addEventListener('change', function () {
        gfx[def.key] = box.checked ? 1 : 0;
        self.saveGfx(gfx);
        if (onChange) onChange(gfx);
      });

      var text = document.createElement('span');
      text.setAttribute('data-i18n', def.label);
      text.textContent = GE.t(def.label, def.fb);

      lab.appendChild(box);
      lab.appendChild(text);
      tools.appendChild(lab);

      self.gfxBoxes.push({ key: def.key, box: box });
    });

    host.appendChild(tools);
  };

  Panels.prototype.syncGfx = function (gfx) {
    if (this.gfxSelect) this.gfxSelect.value = String(gfx.scale);
    if (this.dutySelect) this.dutySelect.value = String(nearestDuty(gfx.duty));
    this.gfxBoxes.forEach(function (t) { t.box.checked = gfx[t.key] > 0.5; });
    this.lodSliders.forEach(function (s) {
      var v = Math.round(gfx[s.key] || 1);
      s.input.value = String(v);
      s.val.textContent = v + ' px';
    });
    this.syncDebug(gfx);
  };

  // ---- отладка ----------------------------------------------------------------
  // Сначала один пункт — «отладка поверх кадра»; включённый, он разворачивает
  // список: какие части отладочной строки показывать и переключатели для замеров
  // (всё — те же настройки рендера, ключ gfx).
  //
  //   ждать экран (vsync) — движок ждёт обновления экрана между кадрами (как
  //     rAF). Снято — кадры идут подряд, и fps показывает цену кадра, а не 60 Гц.
  //     Ядро при этом занято полностью — это режим замера, а не игры.
  //   отсев коротких рёбер — линия короче edgePx пикселей не считается вовсе.
  //   edgePx / boxMax / wireMax — регуляторы пределов для замеров.
  //   «линии сквозь тела» (wireNoDepth) — тумблер на узле wire_merge.wgsl.
  Panels.prototype.buildDebug = function (gfx, onChange) {
    var self = this;
    var host = document.getElementById('debug-opts');
    if (!host) return;
    host.textContent = '';
    this.perfBoxes = [];
    this.perfSliders = [];

    function toggleItem(def, boxTitle) {
      var lab = document.createElement('label');
      lab.className = 'toggle';
      if (boxTitle) lab.title = boxTitle;
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = gfx[def.key] > 0.5;
      box.addEventListener('change', function () {
        gfx[def.key] = box.checked ? 1 : 0;
        self.saveGfx(gfx);
        if (onChange) onChange(gfx);
      });
      var text = document.createElement('span');
      text.setAttribute('data-i18n', def.label);
      text.textContent = GE.t(def.label, def.fb);
      lab.appendChild(box);
      lab.appendChild(text);
      self.perfBoxes.push({ key: def.key, box: box });
      return lab;
    }

    // главный пункт: отладочная строка поверх кадра
    var master = document.createElement('label');
    master.className = 'toggle debug-master';
    var mbox = document.createElement('input');
    mbox.type = 'checkbox';
    mbox.checked = gfx.debug > 0.5;
    var mtext = document.createElement('span');
    mtext.setAttribute('data-i18n', 'game-engine.debug');
    mtext.textContent = GE.t('game-engine.debug', 'debug overlay');
    master.appendChild(mbox);
    master.appendChild(mtext);
    host.appendChild(master);

    // список, который разворачивается, пока строка включена
    var list = document.createElement('div');
    list.className = 'dbg-list';
    list.id = 'dbg-list';
    list.hidden = gfx.debug <= 0.5;
    host.appendChild(list);

    mbox.addEventListener('change', function () {
      gfx.debug = mbox.checked ? 1 : 0;
      list.hidden = !mbox.checked;
      self.saveGfx(gfx);
      if (onChange) onChange(gfx);
    });
    this.debugMaster = mbox;
    this.debugList = list;

    var showHead = document.createElement('div');
    showHead.className = 'dbg-head';
    showHead.setAttribute('data-i18n', 'game-engine.dbgShow');
    showHead.textContent = GE.t('game-engine.dbgShow', 'show in the overlay');
    list.appendChild(showHead);

    var parts = document.createElement('div');
    parts.className = 'toggles';
    DBG_PARTS.forEach(function (d) { parts.appendChild(toggleItem(d)); });
    list.appendChild(parts);

    var measHead = document.createElement('div');
    measHead.className = 'dbg-head';
    measHead.setAttribute('data-i18n', 'game-engine.dbgMeasure');
    measHead.textContent = GE.t('game-engine.dbgMeasure', 'measurement switches');
    list.appendChild(measHead);

    var toggles = [
      { key: 'vsync', label: 'game-engine.vsync', fb: 'wait for the screen',
        hint: 'frames wait for the display: fps cannot go above its refresh rate. Off — frames run back to back and show the real frame cost (the GPU core stays busy)' },
      { key: 'wireCull', label: 'game-engine.wireCull', fb: 'cull short edges',
        hint: 'a body or box smaller than the threshold on screen draws no edges at all' }
    ];
    var tools = document.createElement('div');
    tools.className = 'toggles';
    toggles.forEach(function (d) {
      tools.appendChild(toggleItem(d, GE.t(d.label + 'Hint', d.hint)));
    });
    list.appendChild(tools);

    var rows = [
      { key: 'edgePx', label: 'game-engine.edgePx', fb: 'shortest edge, px', min: 1, max: 8, step: 1 },
      { key: 'boxMax', label: 'game-engine.boxMax', fb: 'tree boxes drawn', min: 0, max: 512, step: 16 },
      { key: 'wireMax', label: 'game-engine.wireMax', fb: 'body cages drawn', min: 0, max: 1024, step: 64 }
    ];
    rows.forEach(function (d) {
      var row = document.createElement('label');
      row.className = 'ctrl';

      var top = document.createElement('div');
      top.className = 'ctrl-top';

      var name = document.createElement('span');
      name.setAttribute('data-i18n', d.label);
      name.textContent = GE.t(d.label, d.fb);

      var val = document.createElement('span');
      val.className = 'ctrl-val';
      val.textContent = String(Math.round(gfx[d.key]));

      top.appendChild(name);
      top.appendChild(val);

      var input = document.createElement('input');
      input.type = 'range';
      input.min = String(d.min);
      input.max = String(d.max);
      input.step = String(d.step);
      input.value = String(Math.round(gfx[d.key]));
      input.addEventListener('input', function () {
        gfx[d.key] = parseFloat(input.value);
        val.textContent = String(Math.round(gfx[d.key]));
        self.saveGfx(gfx);
        if (onChange) onChange(gfx);
      });

      row.appendChild(top);
      row.appendChild(input);
      list.appendChild(row);
      self.perfSliders.push({ key: d.key, input: input, val: val });
    });

    // пресет «чисто каркас на сером фоне»: одно нажатие — и видно только линии
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost';
    btn.setAttribute('data-i18n', 'game-engine.wireOnly');
    btn.textContent = GE.t('game-engine.wireOnly', 'only wireframe');
    btn.title = GE.t('game-engine.wireOnlyHint',
      'faces off, sky off (grey background), all three kinds of edges on');
    btn.addEventListener('click', function () {
      gfx.faces = 0;
      gfx.sky = 0;
      gfx.objects = 1;
      gfx.edges = 1;
      gfx.wireRound = 1;
      gfx.wirePoly = 1;
      gfx.wireBox = 1;
      gfx.wirePrims = 1;
      gfx.wireMesh = 1;
      gfx.wireBoxes = 1;
      self.saveGfx(gfx);
      self.syncGfx(gfx);
      if (onChange) onChange(gfx);
    });
    list.appendChild(btn);
  };

  Panels.prototype.syncDebug = function (gfx) {
    if (this.debugMaster) this.debugMaster.checked = gfx.debug > 0.5;
    if (this.debugList) this.debugList.hidden = !(gfx.debug > 0.5);
    (this.perfBoxes || []).forEach(function (t) { t.box.checked = gfx[t.key] > 0.5; });
    (this.perfSliders || []).forEach(function (s) {
      var v = Math.round(gfx[s.key]);
      s.input.value = String(v);
      s.val.textContent = String(v);
    });
  };

  // ---- сцены --------------------------------------------------------------

  // список сцен: только выбор; надпись выбранной сцены — под ним (заголовок
  // раздела уже говорит «Сцена», второй такой же подписи не нужно)
  Panels.prototype.buildSceneList = function (defs, activeId, onChange) {
    var row = this.el.bar;
    row.textContent = '';

    var sel = document.createElement('select');
    defs.forEach(function (d) {
      var opt = document.createElement('option');
      opt.value = d.id;
      opt.setAttribute('data-i18n', d.label);
      opt.textContent = GE.t(d.label, d.fb || d.id);
      sel.appendChild(opt);
    });
    sel.value = activeId;
    sel.addEventListener('change', function () { onChange(sel.value); });

    row.appendChild(sel);
    this.sceneSelect = sel;
  };

  // настройки сцены из памяти: недостающее — из значений по умолчанию сцены
  Panels.prototype.readScene = function (def) {
    return GE.Store.read('scene.' + def.id, GE.Scenes.defaults(def));
  };

  Panels.prototype.saveScene = function (def, settings) {
    GE.Store.write('scene.' + def.id, settings);
  };

  // ползунки и переключатели этой сцены; actions — её собственные кнопки
  Panels.prototype.buildScene = function (def, settings, inst, onChange, gfx, onGfx) {
    var self = this;
    var host = this.el.controls;
    var i;

    host.textContent = '';
    this.sliders = [];
    this.toggles = [];
    this.gfxToggles = [];
    this.gfxRef = gfx || null;

    if (this.sceneSelect) this.sceneSelect.value = def.id;
    if (this.el.note) {
      GE.label(this.el.note, def.note, def.noteFb || def.id);
      this.el.note.hidden = !def.note;
    }

    var params = def.params || [];
    for (i = 0; i < params.length; i++) {
      (function (p) {
        var row = document.createElement('label');
        row.className = 'ctrl';

        var top = document.createElement('div');
        top.className = 'ctrl-top';

        var nameEl = document.createElement('span');
        nameEl.setAttribute('data-i18n', p.label);
        nameEl.textContent = GE.t(p.label, p.fb || p.key);

        var val = document.createElement('span');
        val.className = 'ctrl-val';
        val.textContent = p.fmt(settings[p.key]);

        top.appendChild(nameEl);
        top.appendChild(val);

        var input = document.createElement('input');
        input.type = 'range';
        input.min = String(p.min);
        input.max = String(p.max);
        input.step = String(p.step);
        input.value = String(settings[p.key]);
        input.addEventListener('input', function () {
          var v = parseFloat(input.value);
          settings[p.key] = v;
          val.textContent = p.fmt(v);
          self.saveScene(def, settings);
          if (onChange) onChange(def, settings);
        });

        row.appendChild(top);
        row.appendChild(input);
        host.appendChild(row);

        self.sliders.push({ def: p, input: input, val: val });
      })(params[i]);
    }

    var toggles = def.toggles || [];
    if (toggles.length) {
      var tools = document.createElement('div');
      tools.className = 'toggles';

      toggles.forEach(function (t) {
        var lab = document.createElement('label');
        lab.className = 'toggle';

        var box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = settings[t.key] > 0.5;
        box.addEventListener('change', function () {
          settings[t.key] = box.checked ? 1 : 0;
          self.saveScene(def, settings);
          if (onChange) onChange(def, settings);
        });

        var text = document.createElement('span');
        text.setAttribute('data-i18n', t.label);
        text.textContent = GE.t(t.label, t.fb || t.key);

        lab.appendChild(box);
        lab.appendChild(text);
        tools.appendChild(lab);

        self.toggles.push({ key: t.key, box: box });
      });

      host.appendChild(tools);
    }

    // переключатели граней и рёбер — на узлах схемы рендера (js/ui/textures.js)

    // свои кнопки сцены (например, «заполнить сразу» у бенчмарка)
    var hostA = this.el.actions;
    if (hostA) {
      hostA.textContent = '';
      (def.actions || []).forEach(function (a) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost';
        btn.setAttribute('data-i18n', a.label);
        btn.textContent = GE.t(a.label, a.fb || a.key);
        btn.addEventListener('click', function () {
          if (typeof a.run === 'function') a.run(inst, settings);
          // действие могло само передвинуть ползунки (например, «заполнить сразу»)
          self.syncScene(def, settings);
          if (self.el.status && inst && inst.status) self.setStatus(inst.status(settings));
        });
        hostA.appendChild(btn);
      });
      hostA.hidden = !(def.actions && def.actions.length);
    }
  };

  // вернуть ползунки к значениям по умолчанию (после «Сброса»)
  Panels.prototype.syncScene = function (def, settings) {
    var self = this;
    this.sliders.forEach(function (s) {
      var v = settings[s.def.key];
      s.input.value = String(v);
      s.val.textContent = s.def.fmt(v);
    });
    this.toggles.forEach(function (t) {
      t.box.checked = settings[t.key] > 0.5;
    });
    if (this.gfxRef) {
      this.gfxToggles.forEach(function (t) {
        t.box.checked = self.gfxRef[t.key] > 0.5;
      });
    }
  };

  // состояние сцены одной строкой (сколько сфер, какая скорость…)
  Panels.prototype.setStatus = function (text) {
    if (!this.el.status) return;
    this.el.status.textContent = text || '';
    this.el.status.hidden = !text;
  };

  GE.Panels = Panels;
  GE.GFX_DEFAULTS = GFX_DEFAULTS;
})(window.GE = window.GE || {});
