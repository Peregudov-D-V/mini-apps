/* diagnose.js — отчёт об устройстве и браузере при сбое GPU.
   Загружается ЛЕНИВО: только когда в js/gfx/gpu.js случился сбой (GE.loadDiagnose),
   поэтому на нормальной машине этот файл вообще не скачивается и не исполняется.

   Что страница может прочитать сама (и что попадает в отчёт):
     · окружение — UA, подсказки User-Agent Client Hints (архитектура, битность, версия
       платформы, модель), ядра, память, экран/окно/DPR, язык, часовой пояс, сеть,
       размер JS-heap, видимость вкладки;
     · WebGPU — есть ли navigator.gpu, формат холста, языковые возможности WGSL, какой
       адаптер отдаёт браузер (обычный/low-power/high-performance/программный fallback),
       его vendor/architecture/device/description, список возможностей и ключевые пределы;
     · WebGL/WebGL2 — НАСТОЯЩЕЕ имя видеокарты через WEBGL_debug_renderer_info (его видно,
       даже когда WebGPU не даёт адаптера), версия, максимальный размер текстуры;
     · сам сбой — вид, текст, файл/строка, сцена, масштаб, число тел, состояние запекания
       шейдеров, настройки gfx из localStorage.
   Чего страница прочитать НЕ может (браузер не отдаёт это странице):
     chrome://gpu, список флагов, включено ли аппаратное ускорение, версия драйвера,
     применённые Chromium workaround'ы. Их видно только на chrome://gpu руками.

   Куда уходит: в общий сбор страницы через UI.track('gpu-diag', {data}) — то есть
   POST <мост>/__telemetry, файлы data\telemetry\game-engine\<день>.json. Сервер хранит
   поле data длиной до 300 символов, поэтому отчёт режется на куски по ~260 символов:
   каждый кусок — отдельная запись вида "webgl 1/2 ...". Одинаковый сбой не шлём чаще
   раза в 30 секунд. Последний отчёт остаётся в GE.diagnose.last (и в localStorage
   ge.diag) — его можно посмотреть в консоли и скопировать руками. */
(function (GE) {
  'use strict';

  var MAX = 260;            // символов в одном куске (сервер хранит data до 300)
  var COOLDOWN = 30000;     // мс: одинаковый сбой не отчётим чаще
  var lastSent = {};        // ключ сбоя -> время отправки

  GE.diagnose = GE.diagnose || {};
  GE.diagnose.last = null;

  // --- мелкие помощники ------------------------------------------------------
  function cut(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }

  function json(v) { try { return JSON.stringify(v); } catch (e) { return '"[unserializable]"'; } }

  // ключевые пределы адаптера: имя=значение через пробел
  var LIMIT_KEYS = [
    'maxTextureDimension2D', 'maxTextureArrayLayers', 'maxBindGroups', 'maxBindingsPerBindGroup',
    'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxStorageBuffersPerShaderStage',
    'maxStorageTexturesPerShaderStage', 'maxUniformBuffersPerShaderStage', 'maxUniformBufferBindingSize',
    'maxStorageBufferBindingSize', 'maxBufferSize', 'maxVertexBuffers', 'maxVertexAttributes',
    'maxColorAttachments', 'maxColorAttachmentBytesPerSample', 'maxComputeWorkgroupStorageSize',
    'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX', 'maxComputeWorkgroupSizeY',
    'maxComputeWorkgroupsPerDimension'
  ];

  function limitsText(l) {
    if (!l) return '';
    var out = [];
    for (var i = 0; i < LIMIT_KEYS.length; i++) {
      var k = LIMIT_KEYS[i];
      if (l[k] != null) out.push(k + '=' + l[k]);
    }
    return out.join(' ');
  }

  // --- WebGL/WebGL2: настоящее имя видеокарты даже без WebGPU -----------------
  function webglInfo() {
    var out = { gl2: false, gl1: false };
    function one(type, key) {
      var c = document.createElement('canvas');
      c.width = 1; c.height = 1;
      var gl = null;
      try { gl = c.getContext(type, { failIfMajorPerformanceCaveat: false }); } catch (e) {}
      if (!gl) return;
      out[key] = true;
      try {
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        out.vendor = cut(ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR), 120);
        out.renderer = cut(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), 180);
        out.version = cut(gl.getParameter(gl.VERSION), 90);
        out.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        var hp = gl.getShaderPrecisionFormat && gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
        if (hp) out.highp = hp.precision;
        var lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch (e) {}
    }
    one('webgl2', 'gl2');
    if (!out.gl2) one('webgl', 'gl1');
    return out;
  }

  // --- WebGPU: какой адаптер отдаёт браузер, его возможности и пределы --------
  async function gpuInfo() {
    var out = { gpu: !!navigator.gpu };
    if (!navigator.gpu) return out;
    try { out.format = navigator.gpu.getPreferredCanvasFormat(); } catch (e) {}
    try {
      if (navigator.gpu.wgslLanguageFeatures) {
        out.wgsl = [];
        navigator.gpu.wgslLanguageFeatures.forEach(function (f) { out.wgsl.push(String(f)); });
      }
    } catch (e) {}

    var a = null, how = '', err = '';
    var variants = [
      [{}, 'default'],
      [{ powerPreference: 'low-power' }, 'low-power'],
      [{ powerPreference: 'high-performance' }, 'high-performance'],
      [{ forceFallbackAdapter: true }, 'fallback']
    ];
    for (var i = 0; i < variants.length && !a; i++) {
      try {
        var x = await navigator.gpu.requestAdapter(variants[i][0]);
        if (x) { a = x; how = variants[i][1]; }
      } catch (e) { err = cut(e && e.message || e, 140); }
    }
    out.how = how;
    out.adapter = !!a;
    if (err) out.err = err;
    if (a) {
      var inf = a.info || {};
      out.vendor = cut(inf.vendor, 80);
      out.arch = cut(inf.architecture, 80);
      out.device = cut(inf.device, 80);
      out.desc = cut(inf.description, 140);
      out.fb = !!(inf.isFallbackAdapter || a.isFallbackAdapter);
      try {
        out.features = [];
        a.features.forEach(function (f) { out.features.push(String(f)); });
      } catch (e) {}
      try { out.limits = limitsText(a.limits); } catch (e) {}
    }
    return out;
  }

  // --- окружение -------------------------------------------------------------
  async function envInfo() {
    var n = navigator, w = window, sc = w.screen || {};
    var o = {
      v: 1, at: new Date().toISOString(),
      href: cut(location.href, 180),
      ua: cut(n.userAgent, 220),
      plat: cut(n.platform, 40), lang: cut(n.language, 20),
      langs: cut((n.languages || []).slice(0, 5).join(','), 60),
      cores: n.hardwareConcurrency || 0, memGB: n.deviceMemory || 0, touch: n.maxTouchPoints || 0,
      cookie: !!n.cookieEnabled, dnt: n.doNotTrack || '', webdriver: !!n.webdriver,
      screen: [sc.width || 0, sc.height || 0, sc.availWidth || 0, sc.availHeight || 0, sc.colorDepth || 0].join('/'),
      view: (w.innerWidth || 0) + 'x' + (w.innerHeight || 0),
      dpr: w.devicePixelRatio || 1,
      secure: !!w.isSecureContext, isolated: !!w.crossOriginIsolated,
      vis: cut(document.visibilityState, 12),
      tz: '', conn: '', heap: '', brands: '', uach: null
    };
    try { o.tz = cut(Intl.DateTimeFormat().resolvedOptions().timeZone, 40); } catch (e) {}
    try {
      var c = n.connection || n.mozConnection || n.webkitConnection;
      if (c) {
        o.conn = [c.effectiveType || c.type || '', c.downlink != null ? c.downlink + 'Mbps' : '',
          c.rtt != null ? c.rtt + 'ms' : '', c.saveData ? 'saveData' : ''].join(' ').trim();
      }
    } catch (e) {}
    try {
      if (n.userAgentData) {
        o.brands = cut((n.userAgentData.brands || []).map(function (b) {
          return b.brand + ' ' + b.version;
        }).join('; '), 160);
        o.mobile = !!n.userAgentData.mobile;
      }
    } catch (e) {}
    try {
      if (performance && performance.memory) {
        o.heap = Math.round(performance.memory.usedJSHeapSize / 1048576) + '/' +
          Math.round(performance.memory.jsHeapSizeLimit / 1048576) + 'MB';
      }
    } catch (e) {}
    // высокоэнтропийные Client Hints: архитектура, битность, версия платформы
    try {
      if (n.userAgentData && n.userAgentData.getHighEntropyValues) {
        var h = await n.userAgentData.getHighEntropyValues(
          ['architecture', 'bitness', 'model', 'platform', 'platformVersion', 'fullVersionList', 'wow64']);
        o.uach = {
          arch: cut(h.architecture, 20), bits: cut(h.bitness, 8), model: cut(h.model, 40),
          plat: cut(h.platform, 20), pv: cut(h.platformVersion, 24), wow64: !!h.wow64,
          ver: cut((h.fullVersionList || []).filter(function (b) {
            return !/Not.?A.?Brand/i.test(b.brand || '');
          }).map(function (b) { return (b.brand || '') + ' ' + String(b.version || '').split('.')[0]; }).join(', '), 120)
        };
      }
    } catch (e) {}
    o.webgl = webglInfo();
    o.webgpu = await gpuInfo();
    return o;
  }

  // --- что известно о самом сбое ---------------------------------------------
  function failureInfo(rep) {
    rep = rep || {};
    var f = {
      kind: cut(rep.kind, 20), msg: cut(String(rep.msg || '').split('\n')[0], 200),
      src: cut(rep.src, 80), line: rep.line || 0, col: rep.col || 0,
      n: rep.n || 1, repeat: rep.repeat ? 1 : 0, reason: cut(rep.reason, 40),
      scene: cut(rep.scene, 30), scale: rep.scale || 1, prims: rep.prims || 0
    };
    try {
      var ctx = GE.failCtx || {};
      if (ctx.adapter) f.adapter = cut(ctx.adapter, 90);
    } catch (e) {}
    try {
      var r = GE.renderer;
      if (r) {
        f.frame = (r.renderW || 0) + 'x' + (r.renderH || 0);
        f.full = (r.fullW || 0) + 'x' + (r.fullH || 0);
        f.software = !!(r.gpu && r.gpu.software);
        var st = [];
        ['sky', 'raster', 'gbuf', 'shadow', 'light', 'wireRound', 'wirePoly', 'wireBox', 'wireMerge'].forEach(function (k) {
          var b = r.bake && r.bake[k];
          st.push(k + '=' + (b ? b.state + '/' + Math.round(b.ms || 0) + 'ms' : '-'));
        });
        f.bake = st.join(' ');
        function pipeState(w) {
          return r.wirePipe && r.wirePipe[w] ? 'ok' :
            (r.wireFailed && r.wireFailed[w]) ? 'fail' :
              (r.wireBaking && r.wireBaking[w]) ? 'wait' : 'off';
        }
        f.pipes = 'faces:' + (r.facePipes ? 'ok' : r.faceFailed ? 'fail' :
          r.faceBaking ? 'wait' : 'off') +
          ' raster:' + (r.rasterPipe ? 'ok' : r.rasterFailed ? 'fail' :
            r.rasterBaking ? 'wait' : 'off') +
          ' wireRound:' + pipeState('round') +
          ' wirePoly:' + pipeState('poly') +
          ' wireBox:' + pipeState('box') +
          ' wireMerge:' + pipeState('merge') +
          ' sky:' + (r.skyPipeline ? 'ok' : r.skyBaking ? 'wait' : 'off') +
          ' blit:' + (r.presentPipeline ? 'ok' : 'fail');
        f.wire = r.wirePipe && r.wirePipe.merge ? 'ok' : (r.wireFailed && r.wireFailed.merge ? 'fail' : 'off');
        f.skyOn = !!r.skyOn;
        f.facesOn = !!r.facesOn;
        f.objectsOn = !!r.objectsOn;
      }
    } catch (e) {}
    try { f.gfx = cut(localStorage.getItem('gfx') || '', 160); } catch (e) {}
    return f;
  }

  // --- откуда пришёл пользователь: браузер и ОС -----------------------------
  function browserKind() {
    var ua = navigator.userAgent || '', b = '';
    try {
      var list = (navigator.userAgentData && navigator.userAgentData.brands) || [];
      for (var i = 0; i < list.length; i++) b += ' ' + (list[i].brand || '');
    } catch (e) {}
    var s = (ua + ' ' + b).toLowerCase();
    if (/firefox|fxios/.test(s)) return 'firefox';
    if (/safari/.test(s) && !/chrome|chromium|crios|edg|opr|yabrowser|android/.test(s)) return 'safari';
    return 'chromium';
  }

  function osKind(o) {
    var s = String(o.ua || '').toLowerCase();
    if (/iphone|ipad|ipod/.test(s)) return 'ios';
    if (/android/.test(s)) return 'android';
    if (/windows/.test(s)) return 'windows';
    if (/mac os x|macintosh/.test(s)) return 'macos';
    if (/linux|x11/.test(s)) return 'linux';
    return 'other';
  }

  // --- варианты исправления по собранным данным ------------------------------
  function hintsFor(o, f) {
    var h = [], wg = o.webgpu || {}, gl = o.webgl || {};
    var r = String(gl.renderer || '');
    var br = browserKind(), os = osKind(o);
    var soft = !!(wg.fb || /swiftshader|llvmpipe|software|microsoft basic render|warp/i.test(r) ||
      /swiftshader|llvmpipe|warp|software/i.test(String(wg.desc || '')));
    var oldIntel = /intel/i.test(r) && /(hd graphics|uhd graphics|iris\(tm\) graphics)/i.test(r) &&
      !/arc/i.test(r);
    if (!wg.gpu) {
      if (br === 'safari') {
        h.push('в этом Safari нет WebGPU: нужен Safari 26+ на macOS 26 / iOS 26 (в более старых — Develop → Feature Flags → WebGPU), либо Chrome/Edge на macOS 13+');
      } else if (br === 'firefox') {
        h.push('в этом Firefox нет WebGPU: в about:config включите dom.webgpu.enabled; по умолчанию WebGPU есть в Firefox 141+ на Windows и 145+/147+ на macOS Apple Silicon; на Linux и Intel Mac — только Nightly');
      } else {
        h.push('в браузере нет WebGPU: нужен Chrome/Edge 113+ (на Linux — с Vulkan), Firefox 141+ (Windows), Safari 26+');
      }
    } else if (!wg.adapter) {
      if (br === 'safari') {
        h.push('Safari не выдал WebGPU-адаптер: нужен Safari 26+ на macOS 26 / iOS 26; на старых macOS/Intel Mac поможет Chrome или Edge на macOS 13+');
      } else if (br === 'firefox') {
        h.push('Firefox не выдал WebGPU-адаптер: включите dom.webgpu.enabled в about:config и перезапустите; на Linux и Intel Mac WebGPU в Firefox пока только в Nightly — попробуйте Chrome или Edge');
      } else {
        h.push('браузер не выдал ни одного WebGPU-адаптера: включите chrome://flags/#enable-unsafe-webgpu (Edge: edge://flags) и перезапустите браузер, обновите драйвер GPU, проверьте chrome://gpu (строка WebGPU)');
      }
    }
    if (os === 'linux') {
      h.push('Linux: Chrome/Edge идут в WebGPU через Vulkan — нужен рабочий драйвер Mesa ANV/RADV или NVIDIA и chrome://flags/#enable-vulkan; проверьте vulkaninfo/chrome://gpu → Vulkan');
    }
    if (os === 'ios') {
      h.push('iOS/iPadOS: все браузеры используют WebKit — WebGPU есть только с iOS/iPadOS 26+; в старых версиях его не включить');
    }
    if (os === 'macos') {
      h.push('macOS: Chrome/Edge требуют macOS 13+ (Metal), Safari — macOS 26+; старые Intel Mac без Metal могут не подойти');
    }
    if (soft) {
      h.push('видеокарта недоступна или программная (SwiftShader/WARP): счёт на CPU, кадр 0.25× и без авто-масштаба; шейдер поверхностей может не собраться на таком драйвере');
    }
    if (oldIntel || /microsoft basic render/i.test(r)) {
      h.push('старая встроенная графика: обновите драйвер с сайта Intel/AMD, попробуйте другой браузер; без Direct3D 12 / Metal аппаратный WebGPU может не поддерживаться');
    }
    if (f.kind === 'shader') {
      h.push('шейдер не собрался: обновите драйвер GPU, выключите рёбра и тени, уменьшите масштаб; на старой Intel — флаг unsafe WebGPU; текст ошибки — в записи gpu-crash');
    } else if (f.kind === 'lost' || f.kind === 'hang' || f.kind === 'frame') {
      h.push('GPU потерян или кадр завис: уменьшите масштаб до 0.25×, выключите тени и рёбра, ограничьте нагрузку на ядро (50–75%), закройте другие GPU-приложения');
    } else if (f.kind === 'validation') {
      h.push('WebGPU отверг вызов: проверьте текст ошибки в gpu-crash, обновите браузер и драйвер, попробуйте другой браузер');
    } else if (f.kind === 'start') {
      h.push('движок не поднялся: проверьте WebGPU в chrome://gpu (или аналоге браузера), аппаратное ускорение в настройках браузера и драйвер GPU');
    }
    if ((o.cores && o.cores <= 4) || (o.memGB && o.memGB <= 4)) {
      h.push('мало ядер/памяти: закройте лишние вкладки, уменьшите окно и масштаб, выключите тени');
    }
    if (!h.length) h.push('обновите браузер и драйвер GPU; проверьте chrome://gpu (в Firefox/Safari — их собственные страницы диагностики)');
    return h;
  }

  // --- разрезать строку на куски и разложить по записям ----------------------
  function addParts(parts, label, text) {
    text = String(text == null ? '' : text);
    if (!text) return;
    var n = Math.ceil(text.length / MAX);
    for (var i = 0; i < n; i++) {
      var piece = text.slice(i * MAX, (i + 1) * MAX);
      parts.push(label + ' ' + (i + 1) + '/' + n + ' ' + piece);
    }
  }

  // --- главное: собрать и отправить -----------------------------------------
  GE.diagnose.report = async function (rep) {
    rep = rep || {};
    var key = String(rep.kind || '') + '|' + String(rep.msg || '').slice(0, 80);
    var now = Date.now();
    if (lastSent[key] && now - lastSent[key] < COOLDOWN) return false;
    lastSent[key] = now;

    var o;
    try { o = await envInfo(); } catch (e) { o = { v: 1, error: cut(e && e.message || e, 160) }; }
    var f = failureInfo(rep);
    var h = hintsFor(o, f);

    // компактный отчёт для консоли и localStorage
    var full = {
      v: 1, at: o.at || new Date().toISOString(), fail: f,
      env: {
        ua: o.ua, brands: o.brands, mobile: o.mobile, plat: o.plat, lang: o.lang, langs: o.langs,
        cores: o.cores, memGB: o.memGB, touch: o.touch, screen: o.screen, view: o.view, dpr: o.dpr,
        secure: o.secure, isolated: o.isolated, vis: o.vis, tz: o.tz, conn: o.conn, heap: o.heap,
        uach: o.uach
      },
      webgpu: o.webgpu, webgl: o.webgl, hints: h
    };
    GE.diagnose.last = full;
    try { localStorage.setItem('ge.diag', json(full)); } catch (e) {}

    var parts = [];
    addParts(parts, 'env', json({
      ua: o.ua, plat: o.plat, lang: o.lang, langs: o.langs, brands: o.brands, mobile: o.mobile,
      cores: o.cores, memGB: o.memGB, touch: o.touch, screen: o.screen, view: o.view, dpr: o.dpr,
      secure: o.secure, isolated: o.isolated, vis: o.vis, tz: o.tz, conn: o.conn, heap: o.heap
    }));
    addParts(parts, 'uach', json(o.uach || null));
    addParts(parts, 'webgpu', json({
      gpu: o.webgpu ? o.webgpu.gpu : false, format: o.webgpu && o.webgpu.format,
      wgsl: o.webgpu && o.webgpu.wgsl, how: o.webgpu && o.webgpu.how,
      adapter: o.webgpu && o.webgpu.adapter, vendor: o.webgpu && o.webgpu.vendor,
      arch: o.webgpu && o.webgpu.arch, device: o.webgpu && o.webgpu.device,
      desc: o.webgpu && o.webgpu.desc, fb: o.webgpu && o.webgpu.fb, err: o.webgpu && o.webgpu.err
    }));
    addParts(parts, 'limits', o.webgpu && o.webgpu.limits || '');
    addParts(parts, 'features', o.webgpu && o.webgpu.features ? o.webgpu.features.join(' ') : '');
    addParts(parts, 'webgl', json(o.webgl || null));
    addParts(parts, 'fail', json(f));
    addParts(parts, 'hints', h.join(' | '));

    var track = window.UI && typeof window.UI.track === 'function' ? window.UI.track : null;
    if (track) {
      for (var i = 0; i < parts.length; i++) {
        try { track('gpu-diag', { data: cut(parts[i], 290) }); } catch (e) {}
      }
    }
    try { console.warn('[gpu-diag] собрано записей: ' + parts.length + ', отчёт в GE.diagnose.last', full); } catch (e) {}
    return parts.length;
  };
})(window.GE = window.GE || {});
