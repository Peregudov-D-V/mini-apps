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

  function err(code) {
    var box = $('err');
    if (!box) return;
    box.textContent = T('p2p.err.' + code, 'Error: ' + code);
    show(box, true);
    setTimeout(function () { show(box, false); }, 9000);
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
    state.room = P2P.host({ name: me });
    state.room.on('peer', function (p) {
      say(T('p2p.joined', 'joined') + ': ' + p.name, 'sys');
      show($('roompane'), true);
      show($('invbox'), false);
      $('anscode').value = '';
      $('hstate').textContent = T('p2p.state.n', 'guests') + ': ' + state.room.peers.length;
    });
    state.room.on('leave', function () { members(state.room.members); });
    state.room.on('roster', members);
    state.room.on('message', onMessage);
    show($('start'), false);
    show($('hostpane'), true);
    invite();
  }

  function invite() {
    if (!state.room) return;
    show($('invbox'), false);
    state.room.invite().then(function (inv) {
      $('invcode').value = inv.code;
      $('invcode').dataset.link = P2P.link_to(inv.code);
      show($('invbox'), true);
      sizeLine('invsize', inv.code);
    }, function (e) { err((e && e.code) || 'timeout'); });
  }

  function accept() {
    var box = $('anscode'), code = box ? box.value : '';
    if (!state.room) return;
    show($('err'), false);
    state.room.accept(code).then(function () {
      box.value = '';
      $('invcode').value = '';                      // код уже отработал — второй раз не нужен
      show($('invbox'), false);
      show($('roompane'), true);
    }, function (e) { err((e && e.code) || 'timeout'); });
  }

  // ------------------------------------------------------------------- гость

  function startGuest(code) {
    show($('err'), false);
    if (!P2P || !P2P.join) { err('no-rtc'); return; }
    P2P.join(code, { name: me }).then(function (mem) {
      state.role = 'guest';
      state.mem = mem;
      $('gcode').value = mem.code;
      sizeLine('gsize', mem.code);
      show($('start'), false);
      show($('guestpane'), true);
      mem.on('open', function () {
        $('gstate').textContent = T('p2p.state.online', 'connected');
        show($('roompane'), true);
        show($('guestpane'), true);
        say(T('p2p.connected', 'connected') + (mem.hostName ? ' · ' + mem.hostName : ''), 'sys');
      });
      mem.on('roster', members);
      mem.on('message', onMessage);
      mem.on('closed', function () { $('roomstate').textContent = T('p2p.state.off', 'closed'); });
      mem.on('failed', function () { err('timeout'); });
    }, function (e) { err((e && e.code) || 'bad-code'); });
  }

  // ------------------------------------------------------------------ остановка

  function stop() {
    if (state.room) { try { state.room.close(); } catch (e) {} }
    if (state.mem) { try { state.mem.close(); } catch (e) {} }
    state = { role: '', room: null, mem: null, peers: [] };
    $('log').innerHTML = '';
    $('members').innerHTML = '';
    ['hostpane', 'guestpane', 'roompane', 'invbox'].forEach(function (id) { show($(id), false); });
    show($('start'), true);
    store(KEY, '');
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
      ? T('p2p.state.online', 'connected') : T('p2p.state.guest', 'give the answer code back');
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
    $('stop').addEventListener('click', stop);
    $('diag').addEventListener('click', diag);

    // пришли по ссылке с кодом — подставляем его в поле
    var m = String(location.hash || '').match(/[#&]j=([^&]+)/);
    if (m) {
      $('joincode').value = m[1];
      show($('joinbox'), true);
      $('whoami').textContent = '';
    }
    $('whoami').textContent = me ? '· ' + me : '';
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
