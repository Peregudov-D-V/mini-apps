/* shaders.js — загрузка WGSL отдельными файлами.
   Две директивы, обе отдельной строкой, путь считается от файла, где она написана:
     //#include name.wgsl                          — вставить файл сюда;
     //#if ИМЯ … //#else … //#endif                 — оставить кусок, только если
                                                    //  ИМЯ есть в наборе рубильников
                                                    //  (//#if !ИМЯ — наоборот).
   Рубильники передаёт тот, кто собирает программу (js/gfx/renderer.js): из одного
   shaders/scene.wgsl получаются разные программы — с каркасами и без, с рёбрами
   коробок и без. Это не косметика: выключенный кусок шейдера, оставленный в коде,
   драйвер всё равно держит в регистрах и приватной памяти, и кадр от одного его
   присутствия стоит вдвое-втрое дороже (см. README, «Где на самом деле стоит кадр»).

   Кеш: текст файла — по адресу, собранная программа — по адресу и набору рубильников. */
(function (GE) {
  'use strict';

  var raw = {};        // адрес файла -> его текст, как он лежит на диске
  var built = {};      // адрес + рубильники -> готовая программа
  var INCLUDE_RE = /^[ \t]*\/\/#include[ \t]+["']?([^"'\s]+)["']?[ \t]*$/gm;
  var IF_RE = /^[ \t]*\/\/#(if|else|endif)\b[ \t]*(.*?)[ \t]*$/;

  function fetchText(url) {
    if (raw[url] != null) return Promise.resolve(raw[url]);
    return fetch(url, { cache: 'no-cache' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + url);
      return res.text();
    }, function () {
      // fetch падает, когда страница открыта как file://
      var err = new Error(GE.t('game-engine.errNoFetch',
        'Could not load shader files. Open the app by its web address: a browser does not read side files from a local disk.'));
      err.noFetch = true;
      throw err;
    }).then(function (text) {
      raw[url] = text;
      return text;
    });
  }

  // Оставить только те строки, чей //#if пропускает набор рубильников.
  // Строки директив в программу не попадают: WGSL такого не знает.
  function conditional(text, defines) {
    var lines = text.split(/\r?\n/);
    var out = [];
    var open = [];                 // [{ on: сейчас пишем?, taken: ветка уже была? }]
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var m = IF_RE.exec(line);
      if (m) {
        var kind = m[1];
        if (kind === 'if') {
          var arg = (m[2] || '').trim();
          var neg = arg.charAt(0) === '!';
          var name = neg ? arg.slice(1).trim() : arg;
          var on = defines && defines[name] ? true : false;
          if (neg) on = !on;
          open.push({ on: on, taken: on });
        } else if (kind === 'else') {
          var top = open[open.length - 1];
          if (top) { top.on = !top.taken; top.taken = true; }
        } else {
          open.pop();
        }
        continue;
      }
      var keep = true;
      for (var k = 0; k < open.length; k++) {
        if (!open[k].on) { keep = false; break; }
      }
      if (keep) out.push(line);
    }
    return out.join('\n');
  }

  function resolveIncludes(url, stack, defines) {
    if (stack.indexOf(url) >= 0) {
      throw new Error('cyclic #include: ' + stack.concat(url).join(' -> '));
    }
    var next = stack.concat(url);
    return fetchText(url).then(function (text) {
      var src = conditional(text, defines);
      var parts = [];
      var last = 0;
      var m;
      INCLUDE_RE.lastIndex = 0;
      var chain = Promise.resolve();
      while ((m = INCLUDE_RE.exec(src)) !== null) {
        (function (match) {
          parts.push(src.slice(last, match.index));
          var child = new URL(match[1], url).href;
          chain = chain.then(function () {
            return resolveIncludes(child, next, defines);
          }).then(function (body) {
            parts.push('// ---- ' + match[1] + ' ----\n' + body);
          });
          last = match.index + match[0].length;
        })(m);
      }
      return chain.then(function () {
        parts.push(src.slice(last));
        return parts.join('\n');
      });
    });
  }

  // Заранее и параллельно скачать и склеить тексты: сборка программ всё равно
  // ждёт файлы, но ждать все сразу дешевле, чем по очереди (браузер тянет их
  // одновременно, и склейка #include идёт без повторных сетевы́х кругов).
  // Отказ здесь не смертелен: настоящая ошибка всплывёт при сборке шейдера.
  GE.preloadShaders = function (urls) {
    return Promise.all((urls || []).map(function (u) {
      return GE.loadShader(u).then(function () { return true; }, function () { return false; });
    }));
  };

  // Подстановка констант варианта: {{ИМЯ}} или {{ИМЯ:запасное}}. Рубильники
  // //#if выбирают кусок кода, а эта подстановка задаёт ЧИСЛА, с которыми шейдер
  // собран (тир дерева, ёмкость таблиц, вариант теней). Число входит в ключ
  // кеша, поэтому один и тот же файл с разными числами — разные программы.
  function substitute(code, defines) {
    return code.replace(/\{\{([A-Z][A-Z0-9_]*)(?::([^}]*))?\}\}/g, function (all, name, fb) {
      if (defines && Object.prototype.hasOwnProperty.call(defines, name)) return String(defines[name]);
      return fb != null ? String(fb) : '0';
    });
  }

  // defines — { WIRES: 1, BOXES: 0, TREE_STACK_MAX: 9 } (отсутствие имени и 0 одно и то же;
  // число входит в ключ кеша)
  GE.loadShader = function (url, defines) {
    var href = new URL(url, location.href).href;
    var keys = Object.keys(defines || {}).filter(function (k) {
      return defines[k];
    }).sort().map(function (k) {
      return (defines[k] === 1 || defines[k] === true) ? k : k + '=' + defines[k];
    });
    var key = href + '|' + keys.join(',');
    if (built[key]) return Promise.resolve(built[key]);
    return resolveIncludes(href, [], defines || {}).then(function (code) {
      code = substitute(code, defines || {});
      built[key] = code;
      return code;
    });
  };
})(window.GE = window.GE || {});
