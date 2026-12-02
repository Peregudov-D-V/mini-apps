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

    var adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      throw new Error(GE.t('game-engine.errNoAdapter',
        'No GPU adapter: WebGPU may be disabled or there is no suitable driver.'));
    }

    // timestamp-query нужна инструментам производительности: без неё время GPU не измерить
    var features = [];
    var want = ['timestamp-query', 'chromium-experimental-timestamp-query-inside-passes'];
    if (adapter.features) {
      for (var i = 0; i < want.length; i++) {
        if (adapter.features.has(want[i])) features.push(want[i]);
      }
    }

    var device = await adapter.requestDevice(features.length ? { requiredFeatures: features } : {});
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
      hasTiming: features.length > 0 };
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

    // телеметрия: первая беда сразу, дальше — не чаще раза в 10 с (с числом повторов)
    if (!seen.sentAt || now - seen.sentAt > TEL_EVERY) {
      seen.sentAt = now;
      sendFail(rep);
    }

    // экран: каждая беда, счётчик повторов в надписи
    for (var i = 0; i < failHandlers.length; i++) {
      try { failHandlers[i](rep); } catch (e) {}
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
        console.error('[webgpu] uncaught:', err);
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

  // компиляция шейдера с человеческой диагностикой вместо тишины
  GE.assertCompiles = async function (module, label) {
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
      GE.gpuFail('shader', err);   // сюда же: надпись и запись в телеметрию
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
