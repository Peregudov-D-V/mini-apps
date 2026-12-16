/* textures.js — раздел панели «промежуточные текстуры»: блок-схема всего рендера.
   Что нарисовал каждый проход, лежит в своей текстуре (см. js/gfx/renderer.js):
   небо, кадр движения, расстояния, проход наполнения и полные кадры A/B.
   До сих пор их видел только шейдер-сборщик.

   Как читается схема (слева направо):
     • три прохода рисуют своё: sky.wgsl — небо, scene.wgsl — грани (кадр тел:
       цвет + маска неба, и буфер расстояний), wire.wgsl — рёбра поверх кадра
       тел по расстояниям;
     • из этого собирается готовый кадр, и путь зависит от паузы: пока сцена
       движется, на экран идёт кадр движения (малый); на паузе scene.wgsl
       рисует точки решётки (проход наполнения), blit.wgsl сливает их в полные
       кадры A/B — это и есть рендер в высоком разрешении;
     • последний проход blit.wgsl кладёт кадр и небо по маске на экран —
       последний узел, финальный рендер.

   Данные процессора (значения кадра, шаг решётки) на схеме нарочно не
   показаны: они уходят во все проходы и только перегружают картинку.

   Ничего не перерисовывается: панель берёт готовые текстуры
   (renderer.js → previewAll: copyTextureToBuffer), раскладывает их пиксели
   в маленькие canvas и раскрашивает числа без цвета — расстояние получает
   логарифмический градиент, небо — ровный серый. Узел «экран» собирается из
   кадра и неба той же формулой, что в shaders/blit.wgsl → fs_present.

   Все узлы обновляются КАЖДЫЙ ОТРИСОВАННЫЙ КАДР (пока раздел раскрыт):
   холст движка зовёт frame() после кадра, забор идёт одним буфером и одним
   ожиданием. Свёрнут раздел — ни одной копии.

   Стрелки не пересекают таблички: каждый отрезок идёт либо по свободной
   полосе между столбцами (вертикально), либо по короткому плечу от узла до
   этой полосы (горизонтально). Полоса выбирается так, чтобы плечо не задело
   ни один узел.

   ПРАВИЛО (то же — в README, «Промежуточные текстуры»): новый проход или
   новая текстура — это новый узел в NODES (id, вид, col/row, подпись) плюс
   запись в LINKS (что проход читает и что пишет); для текстуры — ещё запись
   в renderer.previewSources. Координат, стрелок и разметки руками не рисуется:
   узлы раскладываются по col/row, стрелки строятся из LINKS и обходят таблички
   сами. Текстура, которой нет узлом в NODES, не пропадает — она падает в
   пунктирный ряд «не на схеме» как напоминание. */
(function (GE) {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';

  // ---- сетка схемы ---------------------------------------------------------
  var CELL_W = 140;      // ширина узла
  var COL_GAP = 40;      // зазор между столбцами: в нём идут стрелки
  var ROW_H = 128;       // высота ряда (узел-текстура выше остальных)
  var ROW_GAP = 16;
  var PAD = 8;
  var COLS = 6, ROWS = 5;

  // Узлы схемы. kind:
  //   pass — проход-шейдер (его связи — в LINKS);
  //   tex — текстура (id совпадает с id в renderer.previewSources);
  //   screen — экран, финальный рендер.
  // col/row — место в сетке; связей здесь нет, они выводятся из LINKS.
  var NODES = [
    // три прохода рисуют своё
    { id: 'skyP', kind: 'pass', col: 0, row: 0, label: 'sky.wgsl',
      role: 'game-engine.tfSkyPass', roleFb: 'sky: gradient, sun, stars' },
    { id: 'facesP', kind: 'pass', col: 0, row: 1, label: 'scene.wgsl',
      role: 'game-engine.tfScenePass', roleFb: 'faces: light, shadows, sky mask' },
    { id: 'edgesP', kind: 'pass', col: 0, row: 2, label: 'wire.wgsl',
      role: 'game-engine.tfWirePass', roleFb: 'edges over the frame, cut by distance' },

    // их текстуры
    { id: 'sky', kind: 'tex', col: 1, row: 0 },
    { id: 'dyn', kind: 'tex', col: 1, row: 1 },
    { id: 'distDyn', kind: 'tex', col: 1, row: 2 },

    // пауза: наполнение по точкам решётки и слияние в полный кадр
    { id: 'fillP', kind: 'pass', col: 0, row: 3, label: 'scene.wgsl',
      role: 'game-engine.tfFillPass', roleFb: 'fill: grid points, pass by pass' },
    { id: 'small', kind: 'tex', col: 1, row: 3 },
    { id: 'mergeP', kind: 'pass', col: 2, row: 3, label: 'blit.wgsl',
      role: 'game-engine.tfMergePass', roleFb: 'merge fill points into the full frame' },
    { id: 'fullA', kind: 'tex', col: 3, row: 3 },
    { id: 'fullB', kind: 'tex', col: 3, row: 4 },

    // экран: кадр + небо по маске
    { id: 'presentP', kind: 'pass', col: 4, row: 2, label: 'blit.wgsl',
      role: 'game-engine.tfPresentPass', roleFb: 'screen: frame + sky by mask' },
    { id: 'screen', kind: 'screen', col: 5, row: 2 }
  ];

  // Связи проходов: что проход читает (in) и что пишет (out). Стрелки строятся
  // отсюда; пара встречных связей (проход ↔ текстура) рисуется одной стрелкой
  // с наконечниками в обе стороны. Буферы процессора сюда не входят — они есть
  // у каждого прохода и на схеме не показаны.
  var LINKS = {
    skyP: { in: [], out: ['sky'] },
    facesP: { in: ['sky'], out: ['dyn', 'distDyn'] },
    edgesP: { in: ['distDyn'], out: ['dyn'] },
    fillP: { in: [], out: ['small'] },
    mergeP: { in: ['small', 'fullA', 'fullB'], out: ['fullA', 'fullB'] },
    presentP: { in: ['sky', 'dyn', 'fullA', 'fullB'], out: ['screen'] }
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

  // ---- узлы ------------------------------------------------------------------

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

  // задевает ли отрезок какой-нибудь узел, кроме тех, что в списке except
  function blocked(x1, y1, x2, y2, except, rects) {
    var lx = Math.min(x1, x2), rx = Math.max(x1, x2);
    var ty = Math.min(y1, y2), by = Math.max(y1, y2);
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (except.indexOf(r.id) >= 0) continue;
      if (rx < r.x - 1 || lx > r.x + r.w + 1) continue;
      if (by < r.y - 1 || ty > r.y + r.h + 1) continue;
      return true;
    }
    return false;
  }

  // вертикальная полоса между столбцами k и k+1 (или справа от столбца k)
  function laneX(k) {
    return PAD + k * (CELL_W + COL_GAP) + CELL_W + COL_GAP / 2;
  }

  // ломаная от a к b по полосе: узел → плечо → полоса → плечо → узел.
  // Возвращает { pts, lane } или null, если обе полосы чем-то загорожены.
  function route(e, A, B, rects) {
    var la = A.col, lb = B.col;
    var sideA = (lb >= la) ? 1 : -1;            // 1 — выходим справа, -1 — слева
    var sideB = (lb > la) ? -1 : 1;             // куда входим: -1 — слева, 1 — справа

    // полосы-кандидаты: рядом с целью (короче плечо у цели) и рядом с началом
    var near, far;
    if (lb > la) { near = lb - 1; far = la; }
    else if (lb < la) { near = lb; far = la - 1; }
    else { near = la; far = la; }

    var ax = sideA > 0 ? A.x + A.w : A.x;
    var bx = sideB < 0 ? B.x : B.x + B.w;
    var ay = A.y + A.h / 2;
    var by = B.y + B.h / 2;
    var except = [A.id, B.id];

    var lanes = near === far ? [near] : [near, far];
    var pts = null, lane = lanes[0];
    for (var i = 0; i < lanes.length; i++) {
      var lx = laneX(lanes[i]);
      if (blocked(ax, ay, lx, ay, except, rects)) continue;
      if (blocked(lx, by, bx, by, except, rects)) continue;
      lane = lanes[i];
      pts = [[ax, ay], [lx, ay], [lx, by], [bx, by]];
      break;
    }
    if (!pts) {
      lane = lanes[0];
      var lx0 = laneX(lane);
      pts = [[ax, ay], [lx0, ay], [lx0, by], [bx, by]];
    }
    return { pts: pts, lane: lane, sideA: sideA, sideB: sideB };
  }

  // ломаная в SVG-путь со скруглёнными углами
  function pathFrom(pts) {
    // убрать совпадающие точки
    var p = [];
    for (var i = 0; i < pts.length; i++) {
      var q = pts[i];
      if (p.length && Math.abs(p[p.length - 1][0] - q[0]) < 0.5 &&
          Math.abs(p[p.length - 1][1] - q[1]) < 0.5) continue;
      p.push(q);
    }
    // убрать точки, лежащие на прямой между соседями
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

    var self = this;

    // узлы: раскладываются по col/row, поэтому ручных координат для новых нет
    NODES.forEach(function (n) {
      var el = null;
      if (n.kind === 'pass') {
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

    // прямоугольники узлов для прокладки стрелок
    var rects = NODES.map(function (n) {
      var el = self.nodes[n.id];
      return { id: n.id, col: n.col, x: el.offsetLeft, y: el.offsetTop,
        w: el.offsetWidth, h: el.offsetHeight };
    });
    var rectById = {};
    rects.forEach(function (r) { rectById[r.id] = r; });

    // разводка: каждая стрелка идёт по своей полосе; полосы и порты раздвигаются,
    // чтобы линии не ложились друг на друга
    var edges = edgesOf();
    var plans = [], laneUse = {}, portUse = {};
    edges.forEach(function (e) {
      var A = rectById[e.a], B = rectById[e.b];
      if (!A || !B) return;
      var r = route(e, A, B, rects);
      if (!r) return;
      r.edge = e;
      plans.push(r);
      var lk = 'L' + r.lane;
      laneUse[lk] = (laneUse[lk] || 0) + 1;
      var ka = e.a + (r.sideA > 0 ? ':r' : ':l');
      var kb = e.b + (r.sideB < 0 ? ':l' : ':r');
      portUse[ka] = (portUse[ka] || 0) + 1;
      portUse[kb] = (portUse[kb] || 0) + 1;
    });
    var laneSeen = {}, portSeen = {};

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

    plans.forEach(function (r) {
      var e = r.edge;
      var lk = 'L' + r.lane;
      var li = laneSeen[lk] = (laneSeen[lk] || 0);
      laneSeen[lk] = li + 1;
      var ldx = (li - (laneUse[lk] - 1) / 2) * 4;

      var ka = e.a + (r.sideA > 0 ? ':r' : ':l');
      var kb = e.b + (r.sideB < 0 ? ':l' : ':r');
      var ai = portSeen[ka] = (portSeen[ka] || 0);
      portSeen[ka] = ai + 1;
      var bi = portSeen[kb] = (portSeen[kb] || 0);
      portSeen[kb] = bi + 1;
      var ay = (portUse[ka] - 1) / 2, by = (portUse[kb] - 1) / 2;

      var pts = r.pts.map(function (q, idx) {
        if (idx === 0) return [q[0], q[1] + (ai - ay) * 6];
        if (idx === 1) return [q[0] + ldx, q[1] + (ai - ay) * 6];
        if (idx === 2) return [q[0] + ldx, q[1] + (bi - by) * 6];
        return [q[0], q[1] + (bi - by) * 6];
      });

      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', pathFrom(pts));
      p.setAttribute('class', 'e-' + kindOf(e.a));
      if (e.both) p.setAttribute('marker-start', 'url(#dg-arrow)');
      p.setAttribute('marker-end', 'url(#dg-arrow)');
      svg.appendChild(p);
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
  };

  // ---- обновление узлов ------------------------------------------------------

  function infoOf(id, g) {
    var parts = [];
    if (id === 'screen') {
      parts.push(GE.t('game-engine.tfOnScreen', 'final render'));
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
