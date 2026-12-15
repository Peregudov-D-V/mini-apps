/* gpu.js — инициализация WebGPU: адаптер, устройство, контекст канваса.
   Здесь же сбор сбоев видеоядра: у шейдера и драйвера три пути отказа, и все они
   должны кончаться одинаково — надписью на экране и одной короткой записью в телеметрию. */
(function (GE) {
  'use strict';

  GE.initGPU = async function (canvas) {
    if (!navigator.gpu) {
      throw new Error(GE.t('game-engine.errNoWebGPU',
        'This browser has no navigator.gpu — WebGPU is unavailable.'));
    }

    // Запасные варианты запроса адаптера. На ноутбуке только со встроенной графикой
    // (и в части сборок Chromium) запрос с powerPreference: 'high-performance' может
    // вернуть null, хотя адаптер в системе есть: «высокопроизводительного» дискретного
    // ядра нет, а подсказка важнее доступности. Поэтому перебираем по очереди:
    // high-performance → без предпочтения → low-power → ещё раз без предпочтения
    // (процесс GPU иногда ещё не готов) → программный fallback (SwiftShader/WARP).
    // Программный медленный, но даёт движку подняться и показать сцену.
    var tries = [
      { powerPreference: 'high-performance' },
      {},
      { powerPreference: 'low-power' },
      {},
      { forceFallbackAdapter: true }
    ];
    var adapter = null;
    var software = false;
    for (var ti = 0; ti < tries.length && !adapter; ti++) {
      try { adapter = await navigator.gpu.requestAdapter(tries[ti]); } catch (e) { adapter = null; }
      if (adapter) {
        software = ti === tries.length - 1;   // fallback-адаптер — программный
        break;
      }
      // между серединными попытками даём службе GPU договориться
      if (ti === 2) await new Promise(function (r) { setTimeout(r, 250); });
    }
    if (!adapter) {
      throw new Error(GE.t('game-engine.errNoAdapter',
        'No GPU adapter: WebGPU may be disabled or there is no suitable driver. ' +
        'Enable WebGPU in the browser: Chrome/Edge — chrome://flags/#enable-unsafe-webgpu, ' +
        'Firefox — about:config (dom.webgpu.enabled), Safari — Safari 26+; then restart the browser.'));
    }
    if (adapter.info && adapter.info.isFallbackAdapter) software = true;

    // timestamp-query нужна инструментам производительности: без неё время GPU не измерить
    var features = [];
    var want = ['timestamp-query', 'chromium-experimental-timestamp-query-inside-passes'];
    if (adapter.features) {
      for (var i = 0; i < want.length; i++) {
        if (adapter.features.has(want[i])) features.push(want[i]);
      }
    }

    // Пределы устройства, а не умолчания: без них WebGPU отдаёт 128 МБ на storage-буфер,
    // и сцена упирается в потолок раньше, чем видеокарта. Просим у адаптера всё, что он
    // объявил, — размеры буферов дерева и примитивов считаются уже из этих чисел.
    var reqLimits = {};
    if (adapter.limits) {
      reqLimits.maxStorageBufferBindingSize = adapter.limits.maxStorageBufferBindingSize;
      reqLimits.maxBufferSize = adapter.limits.maxBufferSize;
    }
    var desc = {};
    if (features.length) desc.requiredFeatures = features;
    if (adapter.limits) desc.requiredLimits = reqLimits;
    var device = await adapter.requestDevice(desc);
    GE.Limits = GE.limitsFor(device.limits || adapter.limits);
    GE.watchDevice(device);

    var context = canvas.getContext('webgpu');
    if (!context) throw new Error('canvas.getContext("webgpu") returned null');

    var format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({
      device: device,
      format: format,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });

    return { adapter: adapter, device: device, context: context, format: format, info: adapter.info || {},
      hasTiming: features.length > 0, software: software };
  };

  // ---- сколько влезает -----------------------------------------------------
  // Потолки сцены берутся из пределов устройства, а не из констант в коде:
  //   примитив    128 Б (32 float)
  //   узел дерева  64 Б (два буфера по 32 Б)
  //   пара «сетка + узел BVH» 16 Б
  // Дерево теоретически держит 8^8 = 16 777 216 листьев, но упор раньше наступает
  // не в видеокарте, а в процессоре: сцена переупаковывается каждый кадр (32 float
  // на тело), поэтому выше двух миллионов примитивов смысла поднимать потолок нет.
  // Верхние границы — заведомо больше того, что даст любой драйвер.
  GE.limitsFor = function (limits) {
    var storage = (limits && limits.maxStorageBufferBindingSize) || 128 * 1024 * 1024;
    var maxBuf = (limits && limits.maxBufferSize) || 256 * 1024 * 1024;
    // один и тот же запас на каждый буфер: они отдельные, но мера одна
    var budget = Math.min(storage, maxBuf);
    function cap(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.floor(v))); }
    return {
      bytes: budget,
      prims: cap(budget / 128, 32768, 2097152),
      nodes: cap(budget / 64, 60000, 4194304),
      objs: cap(budget / 16, 60000, 2097152),
      // теоретический предел дерева: 8 уровней по 8 октантов
      leaves: 16777216
    };
  };

  // ---- сведения о сбое: одно место для всех путей отказа -------------------
  // Куда приходит беда:
  //   shader     — шейдер не собрался (getCompilationInfo), строка и столбец в WGSL;
  //   validation — проверка WebGPU не пропустила вызов (uncapturederror, error scope);
  //   lost       — устройство потеряно: драйвер сбросился, шейдер завис, вкладку выгрузили;
  //   frame      — кадр бросил исключение на процессоре;
  //   hang       — кадр не вернулся за несколько секунд: перегруз, шейдер считает слишком долго;
  //   start      — движок не поднялся вовсе (нет WebGPU, не загрузились файлы шейдеров).
  // Каждый сбой уходит двум слушателям: экран показывает надпись с кнопкой «перезапустить»,
  // телеметрия получает запись. Повторы одинакового сбоя гасим — иначе сломанный кадр
  // присылал бы сотню записей в секунду, а счёт повторов всё равно нужен.

  var failHandlers = [];
  var failSeen = {};         // ключ сбоя -> { n, sentAt }
  var TEL_EVERY = 10000;     // мс: чаще раза в 10 с одинаковый сбой не отправляем

  // что было на экране в момент сбоя: сцена, масштаб, число тел, адаптер (ставит app.js)
  GE.failCtx = { scene: '', scale: 1, prims: 0, adapter: '' };

  GE.onGpuFail = function (cb) { failHandlers.push(cb); };

  // ---- разбор устройства при сбое: отдельный скрипт, только по факту беды ----
  // diagnose.js не подключён в index.html намеренно: на исправной машине он не нужен,
  // а на слабой — лишний файл и лишняя работа. При первом сбое GPU (любого вида,
  // включая «тихий» отказ фонового шейдера) этот файл подгружается, собирает окружение,
  // WebGPU/WebGL и сам сбой и отправляет отчёт кусками через UI.track('gpu-diag').
  var diagLoading = false;
  var diagPending = null;
  GE.loadDiagnose = function (rep) {
    diagPending = rep;
    if (GE.diagnose && typeof GE.diagnose.report === 'function') { GE.diagnose.report(rep); return; }
    if (diagLoading || typeof document === 'undefined') return;
    diagLoading = true;
    var base = document.baseURI || location.href;
    var s = document.createElement('script');
    try { s.src = new URL('js/gfx/diagnose.js?v=2', base).href; } catch (e) { s.src = 'js/gfx/diagnose.js?v=2'; }
    s.async = true;
    s.onload = function () {
      diagLoading = false;
      if (GE.diagnose && typeof GE.diagnose.report === 'function' && diagPending) GE.diagnose.report(diagPending);
    };
    s.onerror = function () { diagLoading = false; };
    (document.head || document.documentElement).appendChild(s);
  };

  GE.gpuFail = function (kind, err, extra) {
    if (err && err.__quiet) return;      // ожидаемый отказ (например, наш же перезапуск)

    var msg = String((err && (err.message || err)) || 'unknown');
    var firstLine = msg.split('\n')[0].slice(0, 160);
    var key = kind + '|' + firstLine;

    var seen = failSeen[key];
    if (!seen) { seen = failSeen[key] = { n: 0, sentAt: 0 }; }
    seen.n += 1;

    var now = Date.now();
    var rep = {
      kind: kind,
      msg: msg.slice(0, 800),
      src: (err && err.src) || (extra && extra.src) || '',
      line: (err && err.line) || 0,
      col: (err && err.col) || 0,
      stack: String((err && err.stack) || '').slice(0, 1200),
      reason: (extra && extra.reason) || '',
      scene: GE.failCtx.scene || '',
      scale: GE.failCtx.scale || 1,
      prims: GE.failCtx.prims || 0,
      n: seen.n,
      repeat: seen.sentAt > 0
    };
    if (err) err.__reported = true;

    // отчёт об устройстве и браузере (diagnose.js грузится лениво, сама отправка
    // throttled внутри — одинаковый сбой не чаще раза в 30 с)
    try { GE.loadDiagnose(rep); } catch (e) {}

    // телеметрия: первая беда сразу, дальше — не чаще раза в 10 с (с числом повторов)
    if (!seen.sentAt || now - seen.sentAt > TEL_EVERY) {
      seen.sentAt = now;
      sendFail(rep);
    }

    // экран: каждая беда, счётчик повторов в надписи.
    // soft — беда, которая не должна закрывать картинку: шейдер, собранный
    // в фоне, убирает только свою галочку (см. renderer.js → addSceneVariant).
    if (!(extra && extra.soft)) {
      for (var i = 0; i < failHandlers.length; i++) {
        try { failHandlers[i](rep); } catch (e) {}
      }
    }
    return rep;
  };

  // запись в общий сбор страницы (/ui/ui.js → POST /__telemetry)
  function sendFail(rep) {
    try {
      if (!window.UI || typeof window.UI.track !== 'function') return;
      var data = 'gpu=' + rep.kind +
        (rep.scene ? '; scene=' + rep.scene : '') +
        '; scale=' + (rep.scale || 1).toFixed(2) +
        (rep.prims ? '; prims=' + rep.prims : '') +
        (GE.failCtx.adapter ? '; ' + GE.failCtx.adapter : '') +
        (rep.reason ? '; reason=' + rep.reason : '') +
        (rep.n > 1 ? '; n=' + rep.n : '');
      window.UI.track('gpu-crash', {
        data: data,
        err: {
          msg: rep.msg, src: rep.src, line: rep.line, col: rep.col,
          stack: rep.stack
        }
      });
    } catch (e) { /* сбор может быть выключен — тогда только экран */ }
  }

  // ---- кто ещё может упасть ------------------------------------------------
  GE.watchDevice = function (device) {
    if (!device) return;

    // ошибка, которую никто не поймал: обычно негодные данные кадра или размер буфера
    if (device.addEventListener) {
      device.addEventListener('uncapturederror', function (e) {
        var err = e && e.error;
        // в журнал — текстом: сам объект ошибки в строке превращается в «[object
        // GPUValidationError]», и по нему не видно, какой именно вызов сделан не так
        var msg = (err && (err.message || String(err))) || 'unknown';
        console.error('[webgpu] uncaught: ' + msg, err);
        GE.gpuFail('validation', err);
      });
    }

    // устройство потеряно: настоящий краш видеоядра. Перезапуск — единственный выход,
    // старый device мёртв навсегда.
    if (device.lost && device.lost.then) {
      device.lost.then(function (info) {
        if (device.__restarting) return;   // это наш собственный перезапуск, не сбой
        device.__lost = true;
        GE.gpuFail('lost', new Error(GE.t('game-engine.errLost', 'GPU device lost') + ': ' +
          ((info && (info.message || info.reason)) || '?')),
          { reason: (info && info.reason) || '' });
      });
    }
  };

  // Компиляция шейдера: модуль создаётся в тихой области проверки.
  // Без неё неудача компиляции приходит дважды — из uncapturederror сырым текстом
  // драйвера и из assertCompiles с номером строки. Нам нужна одна запись.
  GE.shaderModule = async function (device, code, label) {
    if (device.pushErrorScope) device.pushErrorScope('validation');
    var module = device.createShaderModule({ code: code, label: label });
    if (device.popErrorScope) { try { await device.popErrorScope(); } catch (e) {} }
    return module;
  };

  // компиляция шейдера с человеческой диагностикой вместо тишины.
  // quiet — не сообщать самому (надпись на экране или телеметрию): вызывающий
  // сам решит, куда девать ошибку. Так шейдер тел, собранный в фоне, не закрывает
  // картинку неба плашкой.
  GE.assertCompiles = async function (module, label, quiet) {
    if (!module.getCompilationInfo) return;
    var info = await module.getCompilationInfo();
    var errors = [];
    var first = null;
    var messages = info.messages || [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      var where = label + ':' + m.lineNum + ':' + m.linePos;
      if (m.type === 'error') {
        errors.push(where + ' — ' + m.message);
        if (!first) first = m;
      } else console.warn('[' + where + '] ' + m.type + ': ' + m.message);
    }
    if (errors.length) {
      var err = new Error(errors.join('\n'));
      err.src = label;
      err.line = (first && first.lineNum) || 0;
      err.col = (first && first.linePos) || 0;
      err.shader = true;
      if (!quiet) GE.gpuFail('shader', err);   // надпись и запись в телеметрию
      throw err;
    }
  };

  GE.describeAdapter = function (info) {
    if (!info) return 'GPU';
    var parts = [info.vendor, info.architecture, info.device, info.description];
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i] ? String(parts[i]).trim() : '';
      if (s && s !== 'unknown' && out.indexOf(s) < 0) out.push(s);
    }
    return out.length ? out.join(' · ') : 'GPU';
  };
})(window.GE = window.GE || {});
