/* textures.js — раздел панели «промежуточные текстуры»: блок-схема всего рендера.
   Что нарисовал каждый проход, лежит в своей текстуре (см. js/gfx/renderer.js):
   небо, кадр движения, два полных кадра, проход наполнения и три буфера
   расстояний. До сих пор их видел только шейдер-сборщик.

   Раздел показывает ДИАГРАММУ, а не список и не строки: узлы — это данные
   с процессора, проходы-шейдеры и текстуры, связи — стрелки «кто что читает
   и куда пишет». Последний узел — экран, финальный рендер.

   Ничего не перерисовывается: панель берёт готовые текстуры
   (renderer.js → previewAll: copyTextureToBuffer), раскладывает их пиксели
   в маленькие canvas и раскрашивает числа без цвета — расстояние получает
   логарифмический градиент, небо — ровный серый. Узел «экран» собирается из
   кадра и неба той же формулой, что в shaders/blit.wgsl → fs_present.

   Все узлы обновляются КАЖДЫЙ ОТРИСОВАННЫЙ КАДР (пока раздел раскрыт):
   холст движка зовёт frame() после кадра, забор идёт одним буфером и одним
   ожиданием. Свёрнут раздел — ни одной копии.

   ПРАВИЛО (то же — в README, «Промежуточные текстуры»): новый проход, новая
   текстура или буфер — это новый узел в NODES (и своя запись в LINKS, если
   это проход) плюс запись в renderer.previewSources для текстуры. Никакие
   стрелки и координаты в разметке руками не рисуются: схема раскладывает узлы
   по col/row, а связи строит из LINKS. Текстура, которой нет на схеме, не
   пропадает — она падает в отдельный ряд «не на схеме» как напоминание. */
(function (GE) {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';

  // ---- сетка схемы ---------------------------------------------------------
  var CELL_W = 150;      // ширина узла
  var COL_GAP = 46;      // зазор между столбцами: в нём идут стрелки
  var ROW_H = 128;       // высота ряда (узел-текстура выше остальных)
  var ROW_GAP = 16;
  var PAD = 8;
  var COLS = 5, ROWS = 6;

  // Узлы схемы. kind:
  //   cpu — данные с процессора (uniform, заливается каждый кадр);
  //   gpu — буфер уже на видеокарте (storage: геометрия, залита при изменении);
  //   pass — проход-шейдер (его связи — в LINKS);
  //   tex — текстура (id совпадает с id в renderer.previewSources);
  //   screen — экран, финальный рендер.
  // col/row — место в сетке; связей здесь нет, они выводятся из LINKS.
  var NODES = [
    { id: 'params', kind: 'cpu', col: 0, row: 0,
      label: 'game-engine.tfParams', fb: 'frame values (uniform)' },
    { id: 'geo', kind: 'gpu', col: 0, row: 2,
      label: 'game-engine.tfGeometry', fb: 'geometry (storage)' },
    { id: 'step', kind: 'cpu', col: 0, row: 3,
      label: 'game-engine.tfStep', fb: 'grid step' },

    { id: 'skyP', kind: 'pass', col: 1, row: 0, label: 'sky.wgsl',
      role: 'game-engine.tfSkyPass', roleFb: 'sky, cached' },
    { id: 'sceneP', kind: 'pass', col: 1, row: 1, label: 'scene.wgsl',
      role: 'game-engine.tfScenePass', roleFb: 'surfaces: tree, light, shadows' },
    { id: 'wireP', kind: 'pass', col: 1, row: 2, label: 'wire.wgsl',
      role: 'game-engine.tfWirePass', roleFb: 'edges over the frame' },
    { id: 'fillP', kind: 'pass', col: 1, row: 3, label: 'scene.wgsl',
      role: 'game-engine.tfFillPass', roleFb: 'static fill by the grid' },
    { id: 'mergeP', kind: 'pass', col: 1, row: 4, label: 'blit.wgsl',
      role: 'game-engine.tfMergePass', roleFb: 'merging the fill pass' },
    { id: 'presentP', kind: 'pass', col: 1, row: 5, label: 'blit.wgsl',
      role: 'game-engine.tfPresentPass', roleFb: 'frame + sky on screen' },

    { id: 'sky', kind: 'tex', col: 2, row: 0 },
    { id: 'dyn', kind: 'tex', col: 2, row: 1 },
    { id: 'mask', kind: 'tex', col: 3, row: 1 },
    { id: 'distDyn', kind: 'tex', col: 2, row: 2 },
    { id: 'small', kind: 'tex', col: 2, row: 3 },
    { id: 'distSmall', kind: 'tex', col: 3, row: 3 },
    { id: 'distFull', kind: 'tex', col: 4, row: 3 },
    { id: 'fullA', kind: 'tex', col: 2, row: 4 },
    { id: 'fullB', kind: 'tex', col: 3, row: 4 },

    { id: 'screen', kind: 'screen', col: 4, row: 5 }
  ];

  // Связи проходов: что проход читает (in) и что пишет (out). Стрелки строятся
  // отсюда; пара встречных связей (проход ↔ текстура) рисуется одной стрелкой
  // с наконечниками в обе стороны.
  var LINKS = {
    skyP: { in: ['params'], out: ['sky'] },
    sceneP: { in: ['params', 'geo', 'sky'], out: ['dyn', 'mask', 'distDyn'] },
    wireP: { in: ['geo', 'distDyn'], out: ['dyn'] },
    fillP: { in: ['step', 'geo'], out: ['small', 'distSmall', 'distFull'] },
    mergeP: { in: ['small', 'fullA', 'fullB'], out: ['fullA', 'fullB'] },
    presentP: { in: ['params', 'dyn', 'fullA', 'fullB', 'sky'], out: ['screen'] }
  };

  // ---- панель ---------------------------------------------------------------

  function TexPanel() {
    this.panel = document.getElementById('tex-panel');
    this.map = document.getElementById('tex-flow');
    this.status = document.getElementById('tex-status');
    this.btn = document.getElementById('tex-refresh');

    this.getRenderer = null;   // app.js: () => текущий renderer (после перезапуска он новый)
    this.cells = null;         // id -> [{ canvas, ctx, info }]
    this.nodes = {};           // id узла -> элемент (для стрелок)
    this.sig = '';             // из чего собрана схема
    this.frames = 0;           // сколько кадров показано (счётчик в заголовке)
    this.pending = false;      // был отрисован кадр, который ещё не прочитан
    this.busy = false;         // забор уже идёт

    var self = this;
    if (this.panel) {
      // раздел раскрыли — читаем сразу; свернули — забор остановится сам
      this.panel.addEventListener('toggle', function () {
        if (self.panel.open) self.frame();
      });
      // раздел мог быть раскрыт ещё до нас (браузер помнит состояние)
      if (this.panel.open) setTimeout(function () { self.frame(); }, 0);
    }
    if (this.btn) {
      this.btn.addEventListener('click', function () {
        if (self.panel && !self.panel.open) self.panel.open = true;
        self.frames = 0;
        self.frame();
      });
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
    return (r && typeof r.previewAll === 'function') ? r : null;
  };

  TexPanel.prototype.setStatus = function (text) {
    if (this.status) this.status.textContent = text || '';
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
      this.build(list);
      var res = null;
      try { res = await r.previewAll(); } catch (e) { res = null; }
      if (!this.panel.open) break;      // закрыли, пока читали
      if (res) {
        this.paint(res);
        this.frames += 1;
        this.setStatus(GE.t('game-engine.tfFrameNo', 'frame {0}', [String(this.frames)]));
      }
    }
    this.busy = false;
  };

  // ---- сборка диаграммы ------------------------------------------------------

  function tag(text) {
    var el = document.createElement('span');
    el.textContent = text;
    return el;
  }

  // узел-текстура: картинка и подпись под ней; id — id образца в рендерере
  TexPanel.prototype.texNode = function (id, src) {
    var el = document.createElement('div');
    el.className = 'dg-node ' + (id === 'screen' ? 'screen' : 'tex');

    var cv = document.createElement('canvas');
    cv.width = 16;
    cv.height = 9;

    var name = document.createElement('div');
    name.className = 'dg-name';
    if (src) {
      name.setAttribute('data-i18n', src.label);
      name.textContent = GE.t(src.label, src.fb);
      cv.title = GE.t(src.label, src.fb);
    } else {
      name.setAttribute('data-i18n', 'game-engine.tfScreen');
      name.textContent = GE.t('game-engine.tfScreen', 'screen: the final render');
    }

    var info = document.createElement('div');
    info.className = 'tex-info';
    info.textContent = '—';

    el.appendChild(cv);
    el.appendChild(name);
    el.appendChild(info);

    if (!this.cells[id]) this.cells[id] = [];
    this.cells[id].push({ canvas: cv, ctx: cv.getContext('2d'), info: info });
    return el;
  };

  // путь стрелки от узла a к узлу b: справа налево, слева направо или сверху вниз
  function edgePath(a, b) {
    var ax, ay, bx, by, c1x, c1y, c2x, c2y;
    if (b.x >= a.x + a.w + 4) {            // b правее: выходим справа, входим слева
      ax = a.x + a.w; ay = a.y + a.h / 2;
      bx = b.x; by = b.y + b.h / 2;
      var dx = Math.max(18, (bx - ax) * 0.5);
      c1x = ax + dx; c1y = ay; c2x = bx - dx; c2y = by;
    } else if (b.x + b.w <= a.x - 4) {     // b левее (обратная связь): выходим слева
      ax = a.x; ay = a.y + a.h / 2;
      bx = b.x + b.w; by = b.y + b.h / 2;
      var dx2 = Math.max(22, (ax - bx) * 0.5);
      c1x = ax - dx2; c1y = ay; c2x = bx + dx2; c2y = by;
    } else {                                // тот же столбец: сверху вниз или снизу вверх
      ax = a.x + a.w / 2; bx = b.x + b.w / 2;
      if (b.y > a.y) { ay = a.y + a.h; by = b.y; }
      else { ay = a.y; by = b.y + b.h; }
      var dy = Math.max(12, Math.abs(by - ay) * 0.5);
      c1x = ax; c1y = ay + (by > ay ? dy : -dy);
      c2x = bx; c2y = by - (by > ay ? dy : -dy);
    }
    return 'M' + ax.toFixed(1) + ',' + ay.toFixed(1) +
      ' C' + c1x.toFixed(1) + ',' + c1y.toFixed(1) +
      ' ' + c2x.toFixed(1) + ',' + c2y.toFixed(1) +
      ' ' + bx.toFixed(1) + ',' + by.toFixed(1);
  }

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

  // Схема одна на весь рендер: пересобираем, только если сменился набор текстур.
  TexPanel.prototype.build = function (list) {
    if (!this.map) return;
    var byId = {};
    list.forEach(function (s) { byId[s.id] = s; });

    var sig = list.map(function (s) { return s.id; }).join(',');
    if (this.cells && this.sig === sig) return;
    this.sig = sig;
    this.cells = {};
    this.nodes = {};
    this.map.textContent = '';

    var W = PAD * 2 + COLS * CELL_W + (COLS - 1) * COL_GAP;
    var H = PAD * 2 + ROWS * ROW_H + (ROWS - 1) * ROW_GAP;

    var stage = document.createElement('div');
    stage.className = 'dg-stage';
    stage.style.width = W + 'px';
    stage.style.height = H + 'px';

    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'dg-edges');
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    var defs = document.createElementNS(NS, 'defs');
    var marker = document.createElementNS(NS, 'marker');
    marker.setAttribute('id', 'dg-arrow');
    marker.setAttribute('viewBox', '0 0 8 8');
    marker.setAttribute('refX', '7');
    marker.setAttribute('refY', '4');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto-start-reverse');
    var mp = document.createElementNS(NS, 'path');
    mp.setAttribute('d', 'M0,0 L8,4 L0,8 z');
    mp.setAttribute('fill', 'context-stroke');
    marker.appendChild(mp);
    defs.appendChild(marker);
    svg.appendChild(defs);
    stage.appendChild(svg);

    var self = this;

    // узлы: раскладываются по col/row, поэтому ручных координат для новых нет
    NODES.forEach(function (n) {
      var el = null;
      if (n.kind === 'cpu' || n.kind === 'gpu') {
        el = document.createElement('div');
        el.className = 'dg-node ' + n.kind;
        var tg = document.createElement('span');
        tg.className = 'dg-tag';
        var tk = n.kind === 'cpu' ? 'game-engine.tfCpu' : 'game-engine.tfGpu';
        tg.setAttribute('data-i18n', tk);
        tg.textContent = GE.t(tk, n.kind === 'cpu' ? 'CPU' : 'GPU');
        var nm = document.createElement('span');
        nm.className = 'dg-name';
        nm.setAttribute('data-i18n', n.label);
        nm.textContent = GE.t(n.label, n.fb || n.id);
        el.appendChild(tg);
        el.appendChild(nm);
      } else if (n.kind === 'pass') {
        el = document.createElement('div');
        el.className = 'dg-node pass';
        var pn = document.createElement('span');
        pn.className = 'dg-name';
        pn.textContent = n.label;
        var pr = document.createElement('i');
        pr.className = 'dg-role';
        pr.setAttribute('data-i18n', n.role);
        pr.textContent = GE.t(n.role, n.roleFb || '');
        el.appendChild(pn);
        el.appendChild(pr);
      } else {
        el = self.texNode(n.id, n.kind === 'tex' ? byId[n.id] : null);
      }
      el.style.left = (PAD + n.col * (CELL_W + COL_GAP)) + 'px';
      el.style.top = (PAD + n.row * (ROW_H + ROW_GAP)) + 'px';
      el.style.width = CELL_W + 'px';
      stage.appendChild(el);
      self.nodes[n.id] = el;
    });

    this.map.appendChild(stage);

    // стрелки: от настоящих размеров узлов (после того как они встали в DOM)
    edgesOf().forEach(function (e) {
      var A = self.nodes[e.a], B = self.nodes[e.b];
      if (!A || !B) return;
      var ra = { x: A.offsetLeft, y: A.offsetTop, w: A.offsetWidth, h: A.offsetHeight };
      var rb = { x: B.offsetLeft, y: B.offsetTop, w: B.offsetWidth, h: B.offsetHeight };
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', edgePath(ra, rb));
      p.setAttribute('class', 'e-' + kindOf(e.a));
      if (e.both) p.setAttribute('marker-start', 'url(#dg-arrow)');
      p.setAttribute('marker-end', 'url(#dg-arrow)');
      svg.appendChild(p);
    });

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
  };

  function kindOf(id) {
    for (var i = 0; i < NODES.length; i++) {
      if (NODES[i].id === id) return NODES[i].kind;
    }
    return 'tex';
  }

  // ---- обновление узлов ------------------------------------------------------

  function infoOf(id, g) {
    var parts = [];
    if (id === 'screen') {
      parts.push(GE.t('game-engine.tfOnScreen', 'engine canvas'));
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
        c.info.textContent = infoOf(id, g);
      }
    }
  };

  GE.TexPanel = TexPanel;
})(window.GE = window.GE || {});
