/* textures.js — раздел панели «промежуточные текстуры»: блок-схема рендера.
   Что нарисовал каждый проход, лежит в своей текстуре (см. js/gfx/renderer.js):
   небо, кадр движения, два полных кадра, проход наполнения и три буфера
   расстояний. До сих пор их видел только шейдер-сборщик.

   Раздел показывает СХЕМУ, а не перечень файлов: ряды идут по проходам, слева —
   откуда проход берёт данные (чип «CPU» или «GPU»), в середине — шейдер,
   справа — текстуры, которые он пишет. Последний узел — экран, финальный рендер.
   Стрелка вправо значит «из этого получается это».

   Ничего не перерисовывается: панель берёт готовую текстуру
   (renderer.js → previewGrab: copyTextureToBuffer), раскладывает её пиксели
   в маленький canvas и раскрашивает числа без цвета — расстояние получает
   логарифмический градиент, небо — ровный серый. Экран читается прямо из
   полотна движка (drawImage), это вообще не чтение с GPU в память процессора.

   ПРАВИЛО (то же — в README, «Промежуточные текстуры»): новый проход или новая
   текстура — это новый ряд или новый узел в FLOW ниже, с честными входами и
   выходами. Схема не выводится из списка текстур: она его описывает. Текстура,
   которой нет в FLOW, не пропадает — она падает в последний ряд «не на схеме»
   и видна как напоминание, что схему не обновили.

   Почему по одной за раз: чтение кадра с видеокарты — это пересылка мегабайтов
   и ожидание очереди. Девять текстур разом дали бы заметный рывок, а по одной
   четыре раза в секунду — нет. Закрыли раздел — чтение останавливается само
   (ни одной лишней копии, пока он свёрнут). */
(function (GE) {
  'use strict';

  var TICK_MS = 250;        // пауза между чтениями: одна текстура за раз
  var PREVIEW_W = 320;      // ширина образца в узле, px
  var SCREEN_MS = 800;      // как часто снимать полотно движка для узла «экран»

  // ---- сама схема ---------------------------------------------------------
  // pass    — файл шейдера (он же надпись на блоке)
  // passKey — что этот проход делает, словами
  // stage   — этап: пока сцена меняется / когда картинка застыла (подпись над рядом)
  // from    — входы: cpu: true — пришло с процессора, false — уже лежит на GPU
  // to      — id текстур, в которые проход пишет (id — из renderer.previewSources)
  // final   — узел экрана: вместо чтения текстуры берётся полотно движка
  var FLOW = [
    {
      stage: 'game-engine.tfStageMove', stageFb: 'while the scene changes',
      pass: 'sky.wgsl', passKey: 'game-engine.tfSkyPass', passFb: 'sky, cached',
      from: [{ cpu: true, key: 'game-engine.tfParams', fb: 'frame values (uniform)' }],
      to: ['sky']
    },
    {
      pass: 'scene.wgsl', passKey: 'game-engine.tfScenePass', passFb: 'surfaces: tree, light, shadows',
      from: [
        { cpu: true, key: 'game-engine.tfParams', fb: 'frame values (uniform)' },
        { cpu: false, key: 'game-engine.tfGeometry', fb: 'geometry (storage)' },
        { cpu: false, key: 'game-engine.tfSkyIn', fb: 'sky (haze)' }
      ],
      to: ['dyn', 'mask', 'distDyn']
    },
    {
      pass: 'wire.wgsl', passKey: 'game-engine.tfWirePass', passFb: 'edges over the frame',
      from: [
        { cpu: false, key: 'game-engine.tfGeometry', fb: 'geometry (storage)' },
        { cpu: false, key: 'game-engine.tfDistIn', fb: 'distances' }
      ],
      to: ['dyn']
    },
    {
      stage: 'game-engine.tfStageStatic', stageFb: 'when the picture freezes',
      pass: 'scene.wgsl', passKey: 'game-engine.tfFillPass',
      passFb: 'static fill; at step 1 straight into the full frame',
      from: [
        { cpu: true, key: 'game-engine.tfStep', fb: 'grid step' },
        { cpu: false, key: 'game-engine.tfGeometry', fb: 'geometry (storage)' }
      ],
      to: ['small', 'distSmall', 'distFull']
    },
    {
      pass: 'blit.wgsl', passKey: 'game-engine.tfMergePass', passFb: 'merging the fill pass',
      from: [
        { cpu: false, key: 'game-engine.tfFillIn', fb: 'fill pass' },
        { cpu: false, key: 'game-engine.tfPrevFull', fb: 'previous full frame' }
      ],
      to: ['fullA', 'fullB']
    },
    {
      pass: 'blit.wgsl', passKey: 'game-engine.tfPresentPass', passFb: 'frame + sky on screen',
      from: [
        { cpu: false, key: 'game-engine.tfFrame', fb: 'frame' },
        { cpu: false, key: 'game-engine.tfSkyIn', fb: 'sky' }
      ],
      to: ['screen'], final: true
    }
  ];

  function TexPanel() {
    this.panel = document.getElementById('tex-panel');
    this.grid = document.getElementById('tex-flow');
    this.status = document.getElementById('tex-status');
    this.btn = document.getElementById('tex-refresh');

    this.getRenderer = null;   // app.js: () => текущий renderer (после перезапуска он новый)
    this.cells = null;         // id -> [{ canvas, ctx, info }] — узел может стоять в двух рядах
    this.order = [];           // id текстур, которые читаем по кругу
    this.next = 0;             // какую читаем следующей
    this.read = 0;             // сколько прочитано в текущем круге
    this.timer = 0;
    this.busy = false;

    var self = this;
    if (this.panel) {
      // раздел раскрыли — начинаем читать, свернули — останавливаемся
      this.panel.addEventListener('toggle', function () {
        if (self.panel.open) self.start(); else self.stop();
      });
      // раздел мог быть раскрыт ещё до нас (браузер помнит состояние): toggle при этом
      // не приходит — начинаем сами, а тик дождётся, пока поднимется движок
      if (this.panel.open) setTimeout(function () { self.start(); }, 0);
    }
    if (this.btn) {
      this.btn.addEventListener('click', function () { self.pass(); });
    }
  }

  // кто отдаёт текстуры: app.js передаёт функцию, потому что движок перезапускается
  // и renderer после сбоя уже другой объект
  TexPanel.prototype.attach = function (getRenderer) {
    this.getRenderer = getRenderer;
    return this;
  };

  TexPanel.prototype.renderer = function () {
    var r = null;
    try { r = this.getRenderer ? this.getRenderer() : null; } catch (e) { r = null; }
    return (r && typeof r.previewGrab === 'function') ? r : null;
  };

  TexPanel.prototype.start = function () {
    if (!this.panel || !this.panel.open) return;
    if (this.timer || this.busy) return;
    this.timer = setTimeout(this.tick.bind(this), 0);
  };

  TexPanel.prototype.stop = function () {
    if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
  };

  TexPanel.prototype.schedule = function (ms) {
    this.stop();
    if (!this.panel || !this.panel.open) return;
    this.timer = setTimeout(this.tick.bind(this), ms);
  };

  // ---- сборка схемы -------------------------------------------------------

  function chip(cpu, key, fb) {
    var el = document.createElement('span');
    el.className = 'tf-chip ' + (cpu ? 'cpu' : 'gpu');
    var tag = document.createElement('b');
    tag.textContent = cpu ? GE.t('game-engine.tfCpu', 'CPU') : GE.t('game-engine.tfGpu', 'GPU');
    var txt = document.createElement('span');
    txt.setAttribute('data-i18n', key);
    txt.textContent = GE.t(key, fb);
    el.appendChild(tag);
    el.appendChild(txt);
    return el;
  }

  // узел схемы: картинка текстуры и подпись под ней
  TexPanel.prototype.node = function (id, src, final) {
    var self = this;
    var cell = document.createElement('div');
    cell.className = 'tf-node' + (final ? ' screen' : '');

    var canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 9;
    canvas.title = src ? GE.t(src.label, src.fb) : '';

    var name = document.createElement('div');
    name.className = 'tex-name';
    if (src) {
      name.setAttribute('data-i18n', src.label);
      name.textContent = GE.t(src.label, src.fb);
    } else {
      name.setAttribute('data-i18n', 'game-engine.tfScreen');
      name.textContent = GE.t('game-engine.tfScreen', 'screen: the final render');
    }

    var info = document.createElement('div');
    info.className = 'tex-info';
    info.textContent = '—';

    cell.appendChild(canvas);
    cell.appendChild(name);
    cell.appendChild(info);

    if (!self.cells[id]) self.cells[id] = [];
    self.cells[id].push({ canvas: canvas, ctx: canvas.getContext('2d'), info: info });
    return cell;
  };

  // Ряд схемы: «откуда» → шейдер → «что получилось».
  // Ряды строятся по FLOW, а не по списку текстур: схема описывает рендер.
  TexPanel.prototype.build = function (list) {
    var self = this;
    var byId = {};
    list.forEach(function (s) { byId[s.id] = s; });

    // что есть в рендерере, но не описано схемой: показываем отдельным рядом
    var known = {};
    FLOW.forEach(function (row) { row.to.forEach(function (id) { known[id] = 1; }); });
    var extra = list.filter(function (s) { return !known[s.id]; });

    // Схема пересобирается только когда изменился её состав, а не на каждой
    // прочитанной текстуре: иначе DOM пересоздаётся и образцы теряются
    var sig = FLOW.map(function (row) {
      return row.pass + '>' + row.to.join('+');
    }).join('|') + '|+' + extra.map(function (s) { return s.id; }).join(',');
    if (this.cells && this.sig === sig) return;
    this.sig = sig;

    this.cells = {};
    this.order = [];
    this.next = 0;
    this.read = 0;
    this.lastStage = null;
    if (!this.grid) return;
    this.grid.textContent = '';

    FLOW.forEach(function (row) {
      // этап меняется — над рядом появляется его название (движение / статика)
      if (row.stage && self.lastStage !== row.stage) {
        self.lastStage = row.stage;
        var stage = document.createElement('div');
        stage.className = 'tf-stage';
        stage.setAttribute('data-i18n', row.stage);
        stage.textContent = GE.t(row.stage, row.stageFb || '');
        self.grid.appendChild(stage);
      }

      var el = document.createElement('div');
      el.className = 'tf-row';

      var from = document.createElement('div');
      from.className = 'tf-in';
      row.from.forEach(function (inp) {
        from.appendChild(chip(inp.cpu, inp.key, inp.fb));
      });

      var arrow1 = document.createElement('span');
      arrow1.className = 'tf-arrow';
      arrow1.textContent = '→';

      var pass = document.createElement('div');
      pass.className = 'tf-pass';
      var pname = document.createElement('b');
      pname.textContent = row.pass;
      var pnote = document.createElement('i');
      pnote.setAttribute('data-i18n', row.passKey);
      pnote.textContent = GE.t(row.passKey, row.passFb);
      pass.appendChild(pname);
      pass.appendChild(pnote);

      var arrow2 = document.createElement('span');
      arrow2.className = 'tf-arrow';
      arrow2.textContent = '→';

      var out = document.createElement('div');
      out.className = 'tf-out';
      row.to.forEach(function (id) {
        known[id] = 1;
        if (id !== 'screen' && self.order.indexOf(id) < 0) self.order.push(id);
        out.appendChild(self.node(id, byId[id], row.final || id === 'screen'));
      });

      el.appendChild(from);
      el.appendChild(arrow1);
      el.appendChild(pass);
      el.appendChild(arrow2);
      el.appendChild(out);
      self.grid.appendChild(el);
    });

    // правило: текстура без места на схеме не прячется, а показывается отдельным
    // рядом — так видно, что схему не обновили вместе с рендером
    if (extra.length) {
      var row = document.createElement('div');
      row.className = 'tf-row tf-extra';
      var note = document.createElement('div');
      note.className = 'tf-warn';
      note.setAttribute('data-i18n', 'game-engine.tfOffline');
      note.textContent = GE.t('game-engine.tfOffline',
        'not on the diagram: add a row for this texture');
      var out2 = document.createElement('div');
      out2.className = 'tf-out';
      extra.forEach(function (s) {
        if (self.order.indexOf(s.id) < 0) self.order.push(s.id);
        out2.appendChild(self.node(s.id, s, false));
      });
      row.appendChild(note);
      row.appendChild(out2);
      this.grid.appendChild(row);
    }

    this.status.textContent = '';
  };

  // одна клетка: картинка и строка «размер · формат · пределы» под ней
  TexPanel.prototype.paint = function (id, got) {
    var cells = this.cells && this.cells[id];
    if (!cells) return;
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      if (!got) {
        cell.info.textContent = GE.t('game-engine.texGone', 'pass has not drawn yet');
        continue;
      }
      try {
        var img = new ImageData(got.pix, got.w, got.h);
        if (cell.canvas.width !== got.w || cell.canvas.height !== got.h) {
          cell.canvas.width = got.w;
          cell.canvas.height = got.h;
        }
        cell.ctx.putImageData(img, 0, 0);
      } catch (e) {
        cell.info.textContent = GE.t('game-engine.texGone', 'pass has not drawn yet');
        continue;
      }
      cell.info.textContent = partsOf(got).join(' · ');
    }
  };

  // подпись узла: размер · формат · предел расстояний · кто пишет
  function partsOf(got) {
    var parts = [got.src[0] + '×' + got.src[1], got.fmt];
    if (got.empty) parts.push(GE.t('game-engine.texGone', 'pass has not drawn yet'));
    else if (got.allSky) parts.push(GE.t('game-engine.texNoSurfaces', 'no surface hit: sky only'));
    else if (got.note) parts.push(got.note);
    if (got.by) parts.push(got.by);
    return parts;
  }

  // Экран: это не чтение текстуры, а само полотно движка — последний узел схемы,
  // ровно то, что видно выше на странице. Оно уже нарисовано, поэтому снимаем его
  // тем же путём, что и эталонные кадры (canvas.toDataURL): drawImage прямо с
  // полотна WebGPU даёт чёрное. Пересылки кадра с видеокарты в память тут нет.
  TexPanel.prototype.paintScreen = function (force) {
    var cells = this.cells && this.cells.screen;
    var src = document.getElementById('gpu-canvas');
    if (!cells || !cells.length || !src || !src.width || !src.height) return;

    var now = Date.now();
    if (!force && now - (this.screenAt || 0) < SCREEN_MS) return;
    this.screenAt = now;

    var url = null;
    try { url = src.toDataURL('image/jpeg', 0.72); } catch (e) { url = null; }
    if (!url) return;

    var img = new Image();
    img.onload = function () {
      for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        var w = Math.min(PREVIEW_W, img.width || src.width);
        var h = Math.max(1, Math.round(w * (img.height || src.height) / (img.width || src.width)));
        if (c.canvas.width !== w || c.canvas.height !== h) {
          c.canvas.width = w;
          c.canvas.height = h;
        }
        try { c.ctx.drawImage(img, 0, 0, w, h); } catch (e) { continue; }
        c.info.textContent = GE.t('game-engine.tfOnScreen', 'engine canvas') +
          ' · ' + src.width + '×' + src.height;
      }
    };
    img.src = url;
  };

  TexPanel.prototype.setStatus = function (text) {
    if (this.status) this.status.textContent = text || '';
  };

  // круг чтения: по одной текстуре за тик, по порядку, снова и снова
  TexPanel.prototype.tick = async function () {
    this.timer = 0;
    if (!this.panel || !this.panel.open) return;
    var r = this.renderer();
    if (!r) {
      this.setStatus(GE.t('game-engine.texNoEngine', 'engine is not running'));
      this.schedule(1000);
      return;
    }
    if (this.busy) { this.schedule(TICK_MS); return; }

    var list = r.previewSources();
    this.build(list);
    this.paintScreen();
    if (!this.order.length) { this.schedule(1000); return; }

    var id = this.order[this.next % this.order.length];
    this.next = (this.next + 1) % this.order.length;
    if (this.next === 1) this.read = 0;   // начали новый круг

    this.busy = true;
    var got = null;
    try { got = await r.previewGrab(id); } catch (e) { got = null; }
    this.busy = false;
    if (!this.panel.open) return;         // закрыли, пока читали

    this.paint(id, got);
    this.read += got ? 1 : 0;
    this.setStatus(this.read + '/' + this.order.length);
    this.schedule(TICK_MS);
  };

  // прочитать всё сразу, по порядку (кнопка «прочитать заново»)
  TexPanel.prototype.pass = async function () {
    if (!this.panel) return;
    if (!this.panel.open) this.panel.open = true;   // кнопка сама раскрывает раздел
    var r = this.renderer();
    if (!r || this.busy) { this.start(); return; }

    this.stop();
    this.busy = true;
    var list = r.previewSources();
    this.build(list);
    this.read = 0;
    this.next = 0;

    for (var i = 0; i < this.order.length; i++) {
      var id = this.order[i];
      var got = null;
      try { got = await r.previewGrab(id); } catch (e) { got = null; }
      if (!this.panel.open) break;
      this.paint(id, got);
      if (got) this.read += 1;
      this.setStatus(this.read + '/' + this.order.length);
    }

    this.paintScreen(true);
    this.busy = false;
    this.next = 0;
    this.read = 0;
    this.schedule(TICK_MS);
  };

  GE.TexPanel = TexPanel;
})(window.GE = window.GE || {});
