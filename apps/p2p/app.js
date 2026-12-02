/* p2p — Mini Apps. Прямая комната между браузерами: без библиотек и без сборки.
 * Вся сеть — в общем модуле сайта /ui/p2p.js; здесь только экран и провода. */
(function () {
  'use strict';

  var KEY = 'miniapps.p2p.state';
  var NAME = 'miniapps.p2p.name';

  function T(key, fallback) {
    if (window.UI && typeof UI.t === 'function') {
      try { return UI.t(key, fallback); } catch (e) { return fallback; }
    }
    return fallback;
  }

  function $(id) { return document.getElementById(id); }
  function show(node, on) { if (node) node.hidden = !on; }

  function store(k, v) {
    try {
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch (e) {}
  }
  function load(k) {
    try { return localStorage.getItem(k) || ''; } catch (e) { return ''; }
  }

  // что запомнили о себе: имя
  var me = load(NAME) || '';

  // текущее положение: кто я и что у меня открыто
  var state = { role: '', room: null, mem: null, peers: [] };

  function say(text, cls) {
    var box = $('log');
    if (!box) return;
    var d = document.createElement('div');
    d.className = 'msg' + (cls ? ' ' + cls : '');
    d.textContent = text;
    box.appendChild(d);
    while (box.children.length > 300) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  // ошибка на экране: код строкой («timeout») или ошибка браузера, где code — число
  // (11 — InvalidStateError: соединение уже не в том состоянии, нужно начинать заново)
  function err(code, e) {
    var box = $('err'), text;
    if (e && e.name === 'InvalidStateError') code = 11;
    else if (e && typeof e.code === 'number') code = e.code;
    if (typeof code === 'number') {
      text = code === 11
        ? T('p2p.err.state', 'the connection got into the wrong state — close the room and start it again')
        : T('p2p.err.browser', 'the browser refused the connection') + ' (' + code + ')';
    } else {
      text = T('p2p.err.' + code, 'Error: ' + code);
    }
    if (box) {
      box.textContent = text;
      show(box, true);
      setTimeout(function () { show(box, false); }, 9000);
    }
    // след в телеметрии: по нему видно, на каком шаге и в каком браузере не сложилось
    if (window.UI && UI.track) {
      UI.track('p2p-error', {
        data: String(code),
        err: { msg: String((e && e.name) || '') + ': ' + String((e && e.message) || text), stack: String((e && e.stack) || '') }
      });
    }
  }

  // адрес сервера для короткого кода: уже выбранный мост, иначе — самый быстрый.
  // Не дольше SIG_WAIT мс: не нашёлся — работаем ручными кодами, как раньше.
  var SIG_WAIT = 9000;
  var sigP = null;
  function signalReady() {
    if (sigP) return sigP;
    sigP = new Promise(function (res) {
      var done = false, mem = '';
      function fin(u) {
        if (done) return;
        done = true;
        if (u && P2P.signal) P2P.signal(u);
        res(u || '');
      }
      try { mem = localStorage.getItem('door.url') || ''; } catch (e) { mem = ''; }
      setTimeout(function () { fin(''); }, SIG_WAIT);
      if (!window.UI || !UI.bridges) { fin(''); return; }
      var br = UI.bridges();
      if (mem) {
        br.ping(mem).then(function (ms) {
          if (ms) { fin(mem); return; }
          br.fastest().then(function (r) { fin(r && r.url); }, function () { fin(''); });
        }, function () { fin(''); });
      } else {
        br.fastest().then(function (r) { fin(r && r.url); }, function () { fin(''); });
      }
    });
    return sigP;
  }

  function nameOf(id) {
    var list = (state.room && state.room.members) || (state.mem && state.mem.members) || [], i;
    if (id === 'host') return list.length ? list[0].n : T('p2p.hostword', 'host');
    for (i = 0; i < list.length; i++) if (list[i].i === id) return list[i].n;
    return id.slice(0, 4);
  }

  function members(list) {
    var box = $('members'), i, li, mine;
    if (!box) return;
    box.innerHTML = '';
    for (i = 0; i < (list || []).length; i++) {
      mine = state.mem && list[i].i === state.mem.id;
      li = document.createElement('li');
      li.textContent = list[i].n + (list[i].h ? ' · ' + T('p2p.hostword', 'host') : '')
        + (mine ? ' · ' + T('p2p.meword', 'you') : '');
      box.appendChild(li);
    }
  }

  function onMessage(m) {
    var d = m.data && typeof m.data === 'object' ? m.data : null;
    if (d && d.k === 'chat') say(nameOf(m.from) + ': ' + String(d.m), m.from === 'host' || m.from === myId() ? 'own' : '');
    else if (typeof m.data === 'string') say(nameOf(m.from) + ': ' + m.data);
  }

  function myId() { return state.mem ? state.mem.id : 'host'; }

  function send() {
    var box = $('msg'), text = box ? box.value.trim() : '';
    if (!text) return;
    var pkt = { k: 'chat', n: me, m: text };
    if (state.room) state.room.send(pkt);
    else if (state.mem) state.mem.send(pkt);
    say(nameOf(myId()) + ': ' + text, 'own');
    box.value = '';
  }

  function sizeLine(boxId, code) {
    var box = $(boxId), m = P2P.measure(code);
    show(box, true);
    box.textContent = T('p2p.size', 'Code size') + ': ' + m.chars + ' · QR ' +
      (m.fits ? 'v' + m.qr + ' (' + m.qrSize + '×' + m.qrSize + ')' : T('p2p.size.big', 'too big for a QR'));
  }

  // ---------------------------------------------------------------- хозяин комнаты

  function startHost() {
    state.role = 'host';
    show($('start'), false);
    signalReady().then(function () { hostRoom(); });
  }

  function hostRoom() {
    state.room = P2P.host({ name: me });
    state.room.on('peer', function (p) {
      say(T('p2p.joined', 'joined') + ': ' + p.name, 'sys');
      show($('roompane'), true);
      show($('invbox'), false);
      show($('quickbox'), false);
      $('anscode').value = '';
      $('hstate').textContent = T('p2p.state.n', 'guests') + ': ' + state.room.peers.length;
      fillTargets();
    });
    state.room.on('leave', function () { members(state.room.members); fillTargets(); });
    state.room.on('roster', members);
    state.room.on('message', onMessage);
    state.room.on('file-offer', addRx);
    state.room.on('room-gone', function () { err('roomgone'); });
    state.room.on('room-fail', function (x) { err((x && x.err && x.err.code) || 'timeout', x && x.err); });
    show($('hostpane'), true);
    invite();
  }

  function invite() {
    if (!state.room) return;
    show($('invbox'), false);
    show($('quickbox'), false);
    if (state.inv && state.inv.stopRoom) state.inv.stopRoom();   // старое приглашение больше не ждём
    state.room.invite().then(function (inv) {
      state.inv = inv;
      if (inv.short) {                             // сервер включён — короткий код
        $('roomcode').textContent = inv.short;
        $('roomcode').dataset.link = P2P.link_to(inv.short);
        show($('quickbox'), true);
        show($('ansbox'), false);                  // ответ придёт сам
        return;
      }
      $('invcode').value = inv.code;
      $('invcode').dataset.link = P2P.link_to(inv.code);
      show($('ansbox'), true);                     // сервер выключен — коды руками
      show($('invbox'), true);
      sizeLine('invsize', inv.code);
    }, function (e) { err((e && e.code) || 'timeout', e); });
  }

  function accept() {
    var box = $('anscode'), code = box ? box.value : '';
    if (!state.room) return;
    show($('err'), false);
    state.room.accept(code).then(function () {
      box.value = '';
      $('invcode').value = '';                      // код уже отработал — второй раз не нужен
      show($('invbox'), false);
      show($('quickbox'), false);
      show($('roompane'), true);
    }, function (e) { err((e && e.code) || 'timeout', e); });
  }

  // ------------------------------------------------------------------- гость

  function startGuest(code) {
    show($('err'), false);
    if (!P2P || !P2P.join) { err('no-rtc'); return; }
    show($('start'), false);
    signalReady().then(function () { guestJoin(code); });
  }

  function guestJoin(code) {
    P2P.join(code, { name: me }).then(function (mem) {
      state.role = 'guest';
      state.mem = mem;
      show($('guestpane'), true);
      if (mem.short) {                              // короткий код: ответ ушёл сам
        $('gstate').textContent = T('p2p.state.joining', 'connecting…');
        show($('ganswer'), false);
        show($('gquick'), true);
      } else {
        $('gcode').value = mem.code;
        sizeLine('gsize', mem.code);
        show($('ganswer'), true);
        show($('gquick'), false);
      }
      mem.on('open', function () {
        $('gstate').textContent = T('p2p.state.online', 'connected');
        show($('roompane'), true);
        show($('guestpane'), true);
        fillTargets();
        say(T('p2p.connected', 'connected') + (mem.hostName ? ' · ' + mem.hostName : ''), 'sys');
      });
      mem.on('roster', members);
      mem.on('message', onMessage);
      mem.on('file-offer', addRx);
      mem.on('closed', function () { $('roomstate').textContent = T('p2p.state.off', 'closed'); });
      mem.on('failed', function () { err('timeout'); });
      mem.on('busy', function () { err('busy'); });
    }, function (e) { err((e && e.code) || 'bad-code', e); });
  }

  // ------------------------------------------------------------------ остановка

  function stop() {
    if (state.inv && state.inv.stopRoom) { try { state.inv.stopRoom(); } catch (e) {} }
    if (state.room) { try { state.room.close(); } catch (e) {} }
    if (state.mem) { try { state.mem.close(); } catch (e) {} }
    state = { role: '', room: null, mem: null, peers: [], inv: null };
    $('log').innerHTML = '';
    $('members').innerHTML = '';
    $('fxfer').innerHTML = '';
    $('roomcode').textContent = '';
    $('gcode').value = '';
    $('anscode').value = '';
    show($('ftarget'), false);
    ['hostpane', 'guestpane', 'roompane', 'invbox', 'quickbox'].forEach(function (id) { show($(id), false); });
    show($('start'), true);
    store(KEY, '');
  }

  // -------------------------------------------------------------------- файлы

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function fmtLeft(ms) {
    var s = Math.round(ms / 1000);
    if (!isFinite(s) || s <= 0) return '';
    if (s < 60) return s + ' ' + T('p2p.file.sec', 's');
    if (s < 3600) return Math.round(s / 60) + ' ' + T('p2p.file.min', 'min');
    return Math.round(s / 3600) + ' ' + T('p2p.file.hour', 'h');
  }

  // строка передачи: имя, полоска, подпись, кнопки
  function xrow(name, size) {
    var box = $('fxfer'), li;
    if (!box) return null;
    li = document.createElement('li');
    li.className = 'xrow';
    li.innerHTML = '<div class="xhead"></div><div class="xbar"><i></i></div>' +
      '<div class="xmeta"></div><div class="xbtns"></div>';
    li.querySelector('.xhead').textContent = name + ' \u00b7 ' + fmtSize(size);
    box.appendChild(li);
    return {
      li: li,
      bar: li.querySelector('.xbar i'),
      meta: li.querySelector('.xmeta'),
      btns: li.querySelector('.xbtns')
    };
  }

  function xbtn(el, label, cls, fn) {
    var b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', fn);
    el.btns.appendChild(b);
    return b;
  }

  function xdraw(el, got, size, speed, note, live) {
    var pc = size ? Math.min(100, got * 100 / size) : 0;
    var eta = live && speed > 0 ? fmtLeft((size - got) / speed * 1000) : '';
    if (!el) return;
    el.bar.style.width = pc.toFixed(1) + '%';
    el.meta.textContent = fmtSize(got) + ' / ' + fmtSize(size)
      + (speed > 0 ? ' \u00b7 ' + fmtSize(speed) + '/s' : '')
      + (eta ? ' \u00b7 ~' + eta : '')
      + (note ? ' \u00b7 ' + note : '');
  }

  // кому отдаём: у хозяина — список гостей, у гостя — только хозяин
  function fillTargets() {
    var sel = $('ftarget'), list = state.room ? state.room.peers : [], i, opt;
    if (!sel) return;
    sel.innerHTML = '';
    if (state.mem || !list.length) { show(sel, false); return; }
    for (i = 0; i < list.length; i++) {
      opt = document.createElement('option');
      opt.value = list[i].id;
      opt.textContent = list[i].name;
      sel.appendChild(opt);
    }
    show(sel, true);
  }

  function sendFile() {
    var input = $('ffile'), f = input && input.files && input.files[0], tx, to = '';
    if (!f) { err('nofile'); return; }
    if (!state.room && !state.mem) { err('nopeer'); return; }
    if (state.room && $('ftarget') && $('ftarget').value) to = $('ftarget').value;
    try {
      tx = state.room ? state.room.sendFile(f, { to: to }) : state.mem.sendFile(f);
    } catch (e) {
      err(e && e.code === 'no-rtc' ? 'no-rtc' : 'nopeer');   // ключи надписей — без дефиса
      return;
    }
    addTx(tx);
    if (input) input.value = '';
  }

  // своя передача: ждём «принимаю», потом полоска и отмена
  function addTx(tx) {
    var el = xrow(tx.name, tx.size);
    tx.el = el;
    if (el) {
      xdraw(el, 0, tx.size, 0, T('p2p.file.waiting', 'waiting for the answer'), false);
      xbtn(el, T('p2p.file.cancel', 'Cancel'), 'ghost', function () {
        tx.cancel();
        el.btns.innerHTML = '';
        el.li.className = 'xrow fail';
        xdraw(el, tx.sent, tx.size, 0, T('p2p.file.stopped', 'stopped'), false);
      });
    }
    tx.onProgress = function (t) {
      xdraw(el, t.sent, t.size, t.speed, t.back
        ? T('p2p.file.cont', 'continuing') : T('p2p.file.sending', 'sending'), true);
    };
    tx.onDone = function (t) {
      if (el) {
        el.btns.innerHTML = '';
        el.li.className = 'xrow done';
        xdraw(el, t.size, t.size, 0, T('p2p.file.done', 'done'), false);
      }
      say(T('p2p.file.sent', 'file sent') + ': ' + t.name, 'sys');
    };
    tx.onFail = function (why) {
      if (el) {
        el.btns.innerHTML = '';
        el.li.className = 'xrow fail';
        xdraw(el, tx.sent, tx.size, 0, why === 'declined'
          ? T('p2p.file.declined', 'the other side refused') : T('p2p.file.stopped', 'interrupted'), false);
        if (why !== 'declined' && why !== 'cancelled') {   // связь оборвалась — можно повторить
          xbtn(el, T('p2p.file.retry', 'Send again'), 'ghost', function () { resend(tx); });
        }
      }
      if (why && why !== 'cancelled') err(why === 'declined' ? 'filedeclined' :
        why === 'no-answer' ? 'noanswer' : 'filefail');
    };
  }

  // отдать тот же файл заново: приёмник узнает его и продолжит с места обрыва
  function resend(tx) {
    var to = state.room && $('ftarget') ? $('ftarget').value : '';
    if (!state.room && !state.mem) { err('nopeer'); return; }
    if (tx.el && tx.el.li && tx.el.li.parentNode) tx.el.li.parentNode.removeChild(tx.el.li);
    try {
      addTx(state.room ? state.room.sendFile(tx.file, { to: to }) : state.mem.sendFile(tx.file));
    } catch (e) {
      err('nopeer');
    }
  }

  // чужая передача: сперва «принять / отклонить», потом полоска
  // тот же файл после обрыва — та же строка, приём продолжается сам
  function addRx(rx) {
    var mem = !window.showSaveFilePicker, el, w;
    el = rx.el && rx.el.li && rx.el.li.parentNode ? rx.el : xrow(rx.name, rx.size);
    if (!el) return;
    rx.el = el;
    el.btns.innerHTML = '';
    el.li.className = 'xrow';
    rx.on('progress', function (r) {
      xdraw(el, r.got, r.size, r.speed, r.resume
        ? T('p2p.file.cont', 'continuing') : T('p2p.file.receiving', 'receiving'), true);
    });
    rx.on('paused', function (r) {
      el.btns.innerHTML = '';
      el.li.className = 'xrow fail';
      xdraw(el, r.got, r.size, 0, T('p2p.file.paused', 'interrupted — reconnect and it goes on from here'), false);
      xbtn(el, T('p2p.file.cancel', 'Cancel'), 'ghost', function () {
        r.cancel();
        el.btns.innerHTML = '';
        xdraw(el, r.got, r.size, 0, T('p2p.file.stopped', 'stopped'), false);
      });
    });
    rx.on('done', function (r) {
      var a;
      el.btns.innerHTML = '';
      el.li.className = 'xrow done';
      xdraw(el, r.got, r.size, 0, r.url ? T('p2p.file.memready', 'ready - the browser saves it')
        : T('p2p.file.saved', 'saved to disk'), false);
      if (r.url) {                                     // память: отдаём ссылкой на скачивание
        a = document.createElement('a');
        a.className = 'xlink';
        a.href = r.url;
        a.download = r.name;
        a.textContent = T('p2p.file.savelink', 'Save file');
        el.li.appendChild(a);
      }
      say(T('p2p.file.got', 'file received') + ': ' + r.name + ' (' + fmtSize(r.size) + ')', 'sys');
    });
    rx.on('fail', function (why) {
      el.btns.innerHTML = '';
      el.li.className = 'xrow fail';
      xdraw(el, rx.got, rx.size, 0, T('p2p.file.stopped', 'stopped'), false);
      if (why) err(why === 'write' ? 'filewrite' : 'filefail');
    });

    if (rx.resume) {                                   // продолжение: куда писать уже есть
      xdraw(el, rx.got, rx.size, 0, (rx.fromName || nameOf(rx.from)) + ' \u00b7 '
        + T('p2p.file.cont', 'continuing') + ' ' + fmtSize(rx.got), true);
      rx.accept().then(function () {
        xbtn(el, T('p2p.file.cancel', 'Cancel'), 'ghost', function () {
          rx.cancel();
          el.btns.innerHTML = '';
          el.li.className = 'xrow fail';
          xdraw(el, rx.got, rx.size, 0, T('p2p.file.stopped', 'stopped'), false);
        });
      }, function () {
        xdraw(el, rx.got, rx.size, 0, T('p2p.file.nosave', 'cannot choose where to save'), false);
      });
      return;
    }

    xdraw(el, 0, rx.size, 0, (rx.fromName || nameOf(rx.from)) + ' \u00b7 '
      + T('p2p.file.ask', 'waiting for your answer'), false);
    if (mem && rx.size > 512 * 1024 * 1024) {          // без выбора файла — копим в памяти
      w = document.createElement('div');
      w.className = 'xwarn';
      w.textContent = T('p2p.file.memhint', 'This browser keeps the file in memory until the end — gigabytes may not fit');
      el.li.appendChild(w);
    }
    xbtn(el, T('p2p.file.accept', 'Accept'), '', function () {
      el.btns.innerHTML = '';
      xdraw(el, 0, rx.size, 0, T('p2p.file.receiving', 'receiving'), true);
      rx.accept().then(function () {
        xbtn(el, T('p2p.file.cancel', 'Cancel'), 'ghost', function () {
          rx.cancel();
          el.btns.innerHTML = '';
          el.li.className = 'xrow fail';
          xdraw(el, rx.got, rx.size, 0, T('p2p.file.stopped', 'stopped'), false);
        });
      }, function () {
        xdraw(el, 0, rx.size, 0, T('p2p.file.nosave', 'cannot choose where to save'), false);
      });
    });
    xbtn(el, T('p2p.file.decline', 'Decline'), 'ghost', function () {
      el.btns.innerHTML = '';
      rx.decline();
      el.li.className = 'xrow fail';
      xdraw(el, 0, rx.size, 0, T('p2p.file.declined', 'refused'), false);
    });
  }

  // -------------------------------------------------------------- вспомогательное

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return oldCopy(text); });
    }
    return Promise.resolve(oldCopy(text));
  }

  function oldCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function flash(btn, text) {
    if (!btn) return;
    var was = btn.textContent;
    btn.textContent = text;
    setTimeout(function () { btn.textContent = was; }, 1200);
  }

  function diag() {
    var link = state.mem ? state.mem.link : (state.room && state.room.peers[0] && state.room.peers[0].link);
    var out = $('diagout');
    if (!link) return;
    P2P.diagnose(link).then(function (d) {
      show(out, true);
      out.textContent = T('p2p.hint.' + d.hint, d.hint) + '\n\n' + JSON.stringify(d, null, 1);
    });
  }

  // динамические надписи: при смене языка в шапке перерисовываем их сами
  function relabel() {
    if (state.room) $('hstate').textContent = state.room.peers.length
      ? T('p2p.state.n', 'guests') + ': ' + state.room.peers.length
      : T('p2p.state.host', 'waiting for guests');
    if (state.mem) $('gstate').textContent = state.mem.link.opened
      ? T('p2p.state.online', 'connected')
      : (state.mem.short ? T('p2p.state.joining', 'connecting…') : T('p2p.state.guest', 'give the answer code back'));
    if (state.room && $('invcode').value) sizeLine('invsize', $('invcode').value);
    if (state.mem && state.mem.code) sizeLine('gsize', state.mem.code);
    members(state.room ? state.room.members : (state.mem ? state.mem.members : []));
  }

  // -------------------------------------------------------------------- запуск

  function boot() {
    if (!window.P2P) { err('no-rtc'); return; }
    if (me) $('myname').value = me;
    if (window.UI && UI.onLang === undefined) UI.onLang = relabel;

    $('myname').addEventListener('change', function () {
      me = this.value.trim().slice(0, 24);
      store(NAME, me);
      if (state.room) state.room.name = me || state.room.name;
    });

    $('makeHost').addEventListener('click', function () { me = $('myname').value.trim(); startHost(); });
    $('makeGuest').addEventListener('click', function () {
      me = $('myname').value.trim();
      show($('joinbox'), true);
      $('joincode').focus();
    });
    $('doJoin').addEventListener('click', function () {
      var code = $('joincode').value.trim();
      if (code) startGuest(code);
    });
    $('invite').addEventListener('click', invite);
    $('doAccept').addEventListener('click', accept);
    $('copyRoom').addEventListener('click', function () { copyFrom(this, function () { return $('roomcode').textContent; }); });
    $('copyRoomLink').addEventListener('click', function () { copyFrom(this, function () { return $('roomcode').dataset.link || ''; }); });
    signalReady();   // сразу ищем сервер: к нажатию кнопки адрес обычно уже есть

    function copyFrom(btn, text) {
      copyText(text()).then(function (ok) {
        flash(btn, ok ? T('p2p.copied', 'Copied') : T('p2p.copyfail', 'Select and copy'));
      });
    }
    $('copyInv').addEventListener('click', function () { copyFrom(this, function () { return $('invcode').value; }); });
    $('copyLink').addEventListener('click', function () { copyFrom(this, function () { return $('invcode').dataset.link || ''; }); });
    $('copyGuest').addEventListener('click', function () { copyFrom(this, function () { return $('gcode').value; }); });
    $('copyGuestLink').addEventListener('click', function () {
      copyFrom(this, function () { return P2P.link_to($('gcode').value); });
    });
    $('send').addEventListener('click', send);
    $('msg').addEventListener('keydown', function (e) { if (e.key === 'Enter') send(); });
    $('fsend').addEventListener('click', sendFile);
    $('stop').addEventListener('click', stop);
    $('diag').addEventListener('click', diag);

    // пришли по ссылке с кодом — подставляем его в поле: короткий код (#r=…) или приглашение (#j=…)
    var mr = String(location.hash || '').match(/[#&]r=([^&]+)/);
    var m = String(location.hash || '').match(/[#&]j=([^&]+)/);
    if (mr) {
      $('joincode').value = decodeURIComponent(mr[1]);
      show($('joinbox'), true);
    } else if (m) {
      $('joincode').value = m[1];
      show($('joinbox'), true);
    }
    $('whoami').textContent = me ? '· ' + me : '';
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
