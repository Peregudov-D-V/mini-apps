/* hud.js — метрики кадра, статистика производительности и сообщение об ошибке.
   Ползунки сцен и настройки рендера строит ui/panels.js; здесь только вывод чисел. */
(function (GE) {
  'use strict';

  // Как включить WebGPU в этом браузере. У Chromium это флаг unsafe WebGPU,
  // у Firefox — about:config, у Safari — версия ОС или меню разработчика.
  // Подсказка выбирается по UA: ссылку на chrome://flags нельзя показывать
  // пользователю Safari или Firefox — там её нет.
  function browserFamily() {
    var ua = navigator.userAgent || '';
    var b = '';
    try {
      var list = (navigator.userAgentData && navigator.userAgentData.brands) || [];
      for (var i = 0; i < list.length; i++) b += ' ' + (list[i].brand || '');
    } catch (e) {}
    var s = (ua + ' ' + b).toLowerCase();
    if (/firefox|fxios/.test(s)) return 'firefox';
    if (/safari/.test(s) && !/chrome|chromium|crios|edg|opr|yabrowser|android/.test(s)) return 'safari';
    return 'chromium';
  }

  function flagHints() {
    var out = [];
    var fam = browserFamily();
    if (fam === 'firefox') {
      out.push(['game-engine.failWebgpuFirefox',
        'Weak or unsupported GPU? Update Firefox; in about:config enable dom.webgpu.enabled and restart. If WebGPU is still unavailable, try Chrome or Edge.']);
    } else if (fam === 'safari') {
      out.push(['game-engine.failWebgpuSafari',
        'Weak or unsupported GPU? WebGPU needs Safari 26+ (macOS 26 / iOS 26) or Chrome/Edge on macOS 13+. On older Safari turn on Develop → Feature Flags → WebGPU.']);
    } else {
      out.push(['game-engine.failWebgpuFlag',
        'Weak or unsupported GPU? Open chrome://flags/#enable-unsafe-webgpu (Edge: edge://flags), enable it and restart the browser.']);
    }
    var ua = (navigator.userAgent || '').toLowerCase();
    if (/linux|x11/.test(ua) && !/android/.test(ua)) {
      out.push(['game-engine.failWebgpuLinux',
        'Linux: WebGPU in Chrome/Edge needs a working Vulkan driver (Mesa ANV/RADV or NVIDIA) and chrome://flags/#enable-vulkan; Firefox has WebGPU on Linux only in Nightly.']);
    }
    return out;
  }

  function HUD() {
    var $ = function (id) { return document.getElementById(id); };

    this.el = {
      gpuInfo: $('gpu-info'),
      frameSize: $('frame-size'),
      frameScene: $('frame-scene'),
      dbg: $('dbg-overlay'),
      overlay: $('overlay'),
      sPrims: $('s-prims'),
      sCost: $('s-cost'),
      sBytes: $('s-bytes'),
      pFps: $('p-fps'),
      pAvg: $('p-avg'),
      pBest: $('p-best'),
      pP95: $('p-p95'),
      pWorst: $('p-worst'),
      pCpu: $('p-cpu'),
      pGpu: $('p-gpu'),
      pScale: $('p-scale'),
      pOcc: $('p-occ'),
      pMpx: $('p-mpx'),
      pStages: $('p-stages'),
      btnPause: $('btn-pause'),
      btnReset: $('btn-reset')
    };

    this._paused = false;
    this._onPause = null;
    this._onReset = null;
    this._onRestart = null;

    var self = this;
    this.el.btnPause.addEventListener('click', function () { self.togglePause(); });
    this.el.btnReset.addEventListener('click', function () {
      if (self._onReset) self._onReset();
    });
  }

  HUD.prototype.setGpuStatus = function (text) {
    if (this.el.gpuInfo) this.el.gpuInfo.textContent = 'GPU: ' + text;
  };

  // упаковка шейдеров больше не пишется в шапку кадра: её состояние показывают
  // значки на узлах схемы рендера (js/ui/textures.js)

  // в шапке рамки — имя открытой сцены
  HUD.prototype.setScene = function (def) {
    if (!this.el.frameScene || !def) return;
    GE.label(this.el.frameScene, def.label, def.fb || def.id);
  };

  // отладочная строка поверх кадра: пустая строка — спрятать
  HUD.prototype.setDebug = function (text) {
    var el = this.el.dbg;
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    if (el.textContent !== text) el.textContent = text;
  };

  HUD.prototype.onPause = function (cb) { this._onPause = cb; };
  HUD.prototype.onReset = function (cb) { this._onReset = cb; };
  // перезапуск движка: собрать устройство и пайплайны заново, не уходя со страницы
  HUD.prototype.onRestart = function (cb) { this._onRestart = cb; };

  // ---- метрики ------------------------------------------------------------

  // байты в удобных единицах (Б / КБ / МБ / ГБ): размер загрузки сцены на GPU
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

  // строка состояния сцены под кадром: объекты, цена кадра и загрузка на GPU.
  // Размер кадра — в шапке самой рамки (#frame-size).
  HUD.prototype.setInfo = function (w, h, primCount, primBytes, cost) {
    if (this.el.frameSize) this.el.frameSize.textContent = w + '×' + h;
    if (primCount === undefined) return;
    if (this.el.sPrims) this.el.sPrims.textContent = GE.fmtShort ? GE.fmtShort(primCount) : String(primCount);
    if (this.el.sCost) this.el.sCost.textContent = GE.fmtShort
      ? GE.fmtShort(Math.round(cost || primCount)) : String(Math.round(cost || primCount));
    if (this.el.sBytes) this.el.sBytes.textContent = fmtBytes(primBytes);
  };

  // цифры инструментов производительности
  HUD.prototype.setPerf = function (s, scale) {
    var e = this.el;
    if (!e.pAvg) return;
    e.pAvg.textContent = s.avg.toFixed(1);
    e.pBest.textContent = s.best.toFixed(1);
    e.pP95.textContent = s.p95.toFixed(1);
    e.pWorst.textContent = s.worst.toFixed(1);
    e.pCpu.textContent = s.cpu.toFixed(2);
    e.pScale.textContent = (scale || 1).toFixed(2) + '×';
    if (e.pFps) e.pFps.textContent = s.fps.toFixed(0);
    // при упоре в частоту экрана (60 Гц) время кадра ничего не говорит о цене — показываем «—»
    if (e.pOcc) {
      // в простое кадры не рисуются — занятость честный ноль, а не «нет данных»
      if (s.idle >= 50) e.pOcc.textContent = '0';
      else e.pOcc.textContent = s.occ > 0 ? String(Math.round(s.occ)) : '—';
      var occCell = e.pOcc.parentNode;
      if (occCell) {
        occCell.title = s.idle >= 50
          ? GE.t('game-engine.pfOccIdle', 'the picture is not changing: frames are not drawn, the GPU core is idle')
          : GE.t('game-engine.pfOccHint',
            'share of time the GPU core is busy: 100% — the queue never empties, 50% — the core is half idle');
      }
    }
    if (e.pMpx) {
      var capped = s.avg > 0 && s.avg < 17.5;
      e.pMpx.textContent = capped ? '—' : (s.msPerMpx || 0).toFixed(1);
      var mpxCell = e.pMpx.parentNode;
      if (mpxCell) {
        mpxCell.title = GE.t('game-engine.pfMpxHint',
          'frame time per megapixel: grows with the number of bodies and the render scale');
      }
    }

    if (e.pGpu) {
      var hasGpu = (s.gpu !== null && s.gpu !== undefined);
      e.pGpu.textContent = hasGpu ? s.gpu.toFixed(2) : '—';
      var holder = e.pGpu.parentNode;
      if (holder) {
        holder.title = hasGpu
          ? GE.t('game-engine.pfGpuOn', 'time of the render pass, measured on the GPU')
          : GE.t('game-engine.pfGpuOff', 'this browser does not let the page measure GPU time');
      }
    }
  };

  // доля времени кадра GPU по стадиям: { sky:{ms,share}, scene:…, wire:…, present:… }
  HUD.prototype.setStages = function (st) {
    var box = this.el.pStages;
    if (!box) return;
    var defs = [['sky', 'sky.wgsl'], ['raster', 'raster.wgsl'], ['rasterEdge', 'wire_raster.wgsl'],
      ['gbuf', 'gbuf.wgsl'], ['shadow', 'shadow.wgsl'],
      ['light', 'light.wgsl'],
      ['wireRound', 'wire_round.wgsl'], ['wirePoly', 'wire_poly.wgsl'],
      ['wireBox', 'wire_box.wgsl'], ['wireMerge', 'wire_merge.wgsl'],
      ['present', 'blit.wgsl']];
    box.textContent = '';
    var head = document.createElement('em');
    head.textContent = GE.t('game-engine.pfStages', 'GPU stages') + ':';
    box.appendChild(head);
    if (!st) {
      var none = document.createElement('span');
      none.textContent = GE.t('game-engine.pfStagesOff', '—');
      box.appendChild(none);
      return;
    }
    for (var i = 0; i < defs.length; i++) {
      var id = defs[i][0], d = st[id];
      var span = document.createElement('span');
      span.className = 'stage ' + id;
      var name = document.createElement('i');
      name.textContent = defs[i][1];
      span.appendChild(name);
      var pct = document.createElement('b');
      var ms = document.createElement('u');
      if (d) {
        pct.textContent = d.share.toFixed(d.share < 10 ? 1 : 0) + '%';
        ms.textContent = d.ms.toFixed(2) + ' ms';
      } else {
        pct.textContent = '—';
      }
      span.appendChild(pct);
      span.appendChild(ms);
      box.appendChild(span);
    }
  };

  HUD.prototype.paused = function () { return this._paused; };

  // одно состояние паузы на всю страницу: кнопка в панели, кнопка на кадре и значок
  HUD.prototype.setPaused = function (value) {
    var v = !!value;
    this._paused = v;
    GE.label(this.el.btnPause, v ? 'game-engine.resume' : 'game-engine.pause',
      v ? 'Resume' : 'Pause');
    this.el.btnPause.classList.toggle('on', v);
    if (this._onPause) this._onPause(v);
  };

  HUD.prototype.togglePause = function () {
    this.setPaused(!this._paused);
  };

  // Надпись о сбое. kind — откуда он пришёл: shader, validation, lost, hang, frame,
  // start (движок не поднялся) и reload (перезапуск не помог — нужна перезагрузка).
  // Всегда с кнопкой: без неё пойманный сбой бесполезен.
  HUD.prototype.fail = function (err, kind) {
    var self = this;
    var overlay = this.el.overlay;
    overlay.hidden = false;
    overlay.textContent = '';

    var title = document.createElement('h3');
    title.textContent = kind === 'lost' ?
      GE.t('game-engine.failLost', 'the GPU stopped responding')
      : kind === 'hang' ?
        GE.t('game-engine.failHang', 'the frame hangs the GPU')
        : kind === 'shader' ?
          GE.t('game-engine.failShader', 'the shader did not compile')
          : kind === 'validation' ?
            GE.t('game-engine.failValid', 'the GPU rejected a call')
            : kind === 'frame' ?
              GE.t('game-engine.failFrame', 'a frame could not be drawn')
              : kind === 'reload' ?
                GE.t('game-engine.failReload', 'the engine could not be restarted')
                : GE.t('game-engine.failTitle', 'the engine did not start');

    var msg = document.createElement('div');
    msg.textContent = String((err && err.message) || err);

    var list = document.createElement('ul');
    var hints = [
      ['game-engine.fail1', 'Open the app by its web address: from a local disk the browser does not let it read the shader files.'],
      ['game-engine.fail2', 'A browser with WebGPU is required (Chrome or Edge 113+).'],
      ['game-engine.fail3', 'No adapter? Check WebGPU in the browser settings and update the graphics driver.']
    ];
    if (err && err.noFetch) {
      hints = [hints[0], hints[1]];
    } else {
      // «нет адаптера» и прочие сбои запуска: подсказка под конкретный браузер и ОС
      hints = hints.concat(flagHints());
    }
    if (kind === 'lost' || kind === 'frame' || kind === 'validation' || kind === 'shader'
        || kind === 'hang') {
      hints = [
        ['game-engine.failRestart', 'Press "Restart engine": the device and the pipelines are built again, the scene and its settings stay.'],
        ['game-engine.failIfRepeat', 'Restarts in a row do not help — update the graphics driver and reload the page.']
      ];
    }
    if (kind === 'hang') {
      hints.unshift(['game-engine.failHangHint',
        'The frame is too heavy: on restart the render scale drops to 0.25× and auto scale is off — raise them yourself.']);
    }
    if (kind === 'reload') {
      hints = [
        ['game-engine.failReloadHint', 'The GPU is in a broken state after the crash: reloading the page builds everything from scratch, the settings stay.'],
        ['game-engine.failIfRepeat', 'Restarts in a row do not help — update the graphics driver and reload the page.']
      ];
    }
    hints.forEach(function (h) {
      var li = document.createElement('li');
      li.textContent = GE.t(h[0], h[1]);
      list.appendChild(li);
    });

    var acts = document.createElement('div');
    acts.className = 'acts';
    var restart = document.createElement('button');
    restart.type = 'button';
    restart.className = 'ghost';
    if (kind === 'reload') {
      GE.label(restart, 'game-engine.reloadPage', 'Reload the page');
      restart.addEventListener('click', function () { location.reload(); });
    } else {
      GE.label(restart, 'game-engine.restart', 'Restart engine');
      restart.addEventListener('click', function () {
        restart.disabled = true;
        if (self._onRestart) self._onRestart();
        else restart.disabled = false;
      });
    }
    acts.appendChild(restart);

    overlay.appendChild(title);
    overlay.appendChild(msg);
    overlay.appendChild(list);
    overlay.appendChild(acts);
    this.setGpuStatus('—');
  };

  // движок поднялся после сбоя: убрать надпись
  HUD.prototype.clearFail = function () {
    var overlay = this.el.overlay;
    if (!overlay) return;
    overlay.hidden = true;
    overlay.textContent = '';
  };

  GE.HUD = HUD;
})(window.GE = window.GE || {});
