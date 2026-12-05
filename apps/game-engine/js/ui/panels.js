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
  // faces и edges — видимость поверхностей и каркаса (переключатели в панели сцены)
  // sky и objects — рубильники проходов: небо и тела. Выключенный проход не работает
  // вовсе (небо — серый фон, тела — ни кадра тел, ни маски). Значок рядом с галочкой —
  // состояние запекания шейдера (см. renderer.js → setBake).
  var GFX_DEFAULTS = { scale: 1, auto: 1, shadows: 1, debug: 1, duty: 1, faces: 1, edges: 1, boxes: 0,
    sky: 1, objects: 1, lodCam: 1, lodShadow: 1, v: 2 };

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
    { key: 'sky', label: 'game-engine.skyBox', fb: 'skybox', bake: 'sky' },
    { key: 'objects', label: 'game-engine.objectsOn', fb: 'objects', bake: 'scene' },
    { key: 'auto', label: 'game-engine.autoScale', fb: 'auto scale' },
    { key: 'shadows', label: 'game-engine.shadows', fb: 'shadows' },
    { key: 'debug', label: 'game-engine.debug', fb: 'debug overlay' }
  ];

  // отладочные переключатели видимости: что вообще рисовать — поверхности тел
  // и/или их каркас. Стоят в панели сцены (видно их влияние на сцену), а живут
  // в настройках рендера — одни на все сцены. edges: 1 — каркас у ВСЕХ тел сразу
  // (общий рубильник, а не только для тел, заказавших рёбра в сцене); faces: 0 —
  // режим «только линии»: тела не трассируются, остаётся каркас
  // (см. shaders/scene.wgsl и js/scene/pack.js → GE.writeFrame).
  var SCENE_GFX_TOGGLES = [
    { key: 'faces', label: 'game-engine.facesOn', fb: 'faces' },
    { key: 'edges', label: 'game-engine.edgesOn', fb: 'edges' },
    // коробки отсева: отладочная рамка вокруг каждого тела и вокруг всей сцены.
    // По умолчанию выключены: без них луч проверяет коробки молча.
    { key: 'boxes', label: 'game-engine.boxesOn', fb: 'AABB boxes' }
  ];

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
    this.bakes = {};             // 'sky' / 'scene' -> значок запекания у галочки
  }

  // состояние запекания шейдера у галочки: печём (крутится), готово (✓), отказ (✕)
  Panels.prototype.setBake = function (which, state, ms) {
    var el = this.bakes[which];
    if (!el) return;
    el.dataset.state = state;
    el.title = (ms > 0 ? Math.round(ms) + ' ms' : '') || GE.t('game-engine.bake', 'shader bake');
  };

  // ---- настройки рендера --------------------------------------------------

  Panels.prototype.readGfx = function () {
    return GE.Store.read('gfx', GFX_DEFAULTS);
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

      // значок запекания: печём — крутится, готово — зелёная галочка, не собралось — крестик
      if (def.bake) {
        var mark = document.createElement('i');
        mark.className = 'bake';
        mark.dataset.state = 'idle';
        mark.title = GE.t('game-engine.bake', 'shader bake');
        lab.appendChild(mark);
        self.bakes[def.bake] = mark;
      }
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
  };

  // ---- сцены --------------------------------------------------------------

  // список сцен: подпись и выбор; надпись выбранной сцены — под ним
  Panels.prototype.buildSceneList = function (defs, activeId, onChange) {
    var row = this.el.bar;
    row.textContent = '';

    var name = document.createElement('span');
    name.setAttribute('data-i18n', 'game-engine.scene');
    name.textContent = GE.t('game-engine.scene', 'scene');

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

    row.appendChild(name);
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

    // Переключатели видимости граней и рёбер — у КАЖДОЙ сцены, в панели сцены
    // (видно их влияние сразу). Значения общие: лежат в настройках рендера.
    if (gfx) {
      var toolsG = document.createElement('div');
      toolsG.className = 'toggles';

      SCENE_GFX_TOGGLES.forEach(function (t) {
        var lab = document.createElement('label');
        lab.className = 'toggle';

        var box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = gfx[t.key] > 0.5;
        box.addEventListener('change', function () {
          gfx[t.key] = box.checked ? 1 : 0;
          self.saveGfx(gfx);
          if (onGfx) onGfx(gfx);
        });

        var text = document.createElement('span');
        text.setAttribute('data-i18n', t.label);
        text.textContent = GE.t(t.label, t.fb || t.key);

        lab.appendChild(box);
        lab.appendChild(text);
        toolsG.appendChild(lab);

        self.gfxToggles.push({ key: t.key, box: box });
      });

      host.appendChild(toolsG);
    }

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
