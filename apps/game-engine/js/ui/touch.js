/* touch.js — управление пальцем поверх кадра.
   Джойстик в левом нижнем углу двигает цель по земле, перетаскивание по кадру
   облетает камеру (это по-прежнему input/input.js), кнопки справа поднимают и опускают
   цель, сверху слева — зум, сверху по середине — пауза и полный экран.
   Своих чисел тут нет: ручка пишет camera.stick, кнопки высоты — camera.lift,
   решение принимает camera.update. */
(function (GE) {
  'use strict';

  var REPEAT_MS = 120;      // как часто повторяется кнопка, пока держишь палец
  var STICK_TRAVEL = 0.62;  // доля радиуса основания, на которую уходит ручка

  function $(id) { return document.getElementById(id); }

  // Экранное управление нужно там, где есть палец: телефон, планшет, ноутбук с тачскрином.
  // Проверить руками на большом экране можно адресом: ?touch=1 показать, ?touch=0 спрятать.
  function wanted() {
    var m = /[?&]touch=(0|1)/.exec(location.search);
    if (m) return m[1] === '1';
    if (navigator.maxTouchPoints > 0) return true;
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  }

  function Touch(opts) {
    opts = opts || {};
    this.camera = opts.camera || null;
    this.onPause = opts.onPause || null;                  // переключить паузу: этим занят hud.js
    this.getPaused = opts.getPaused || function () { return false; };

    this.viewport = $('viewport');
    this.root = $('touch');
    this.el = {
      stick: $('tc-stick'), knob: $('tc-knob'),
      up: $('tc-up'), down: $('tc-down'),
      dollyIn: $('tc-dolly-in'), dollyOut: $('tc-dolly-out'),
      pause: $('tc-pause'), full: $('tc-full')
    };
    this.stickId = null;   // чей палец сейчас на джойстике
    this.liftDir = 0;      // что держит рука на кнопках высоты: +1 вверх, −1 вниз

    if (!this.root || !this.viewport || !this.camera) return;

    this.wireStick();
    // «+» — к цели и шире, «−» — отойти и сузить: это dolly zoom, размер цели не меняется
    this.hold(this.el.dollyIn, function () { opts.camera.dolly(-1); });
    this.hold(this.el.dollyOut, function () { opts.camera.dolly(1); });
    this.press(this.el.up, 1);
    this.press(this.el.down, -1);
    this.wirePause();
    this.wireFull();
    this.watch();
    this.setPaused(this.getPaused());
  }

  // ---- джойстик: направление и скорость движения цели ------------------------

  Touch.prototype.wireStick = function () {
    var self = this;
    var el = this.el.stick;
    var knob = this.el.knob;
    var cam = this.camera;
    if (!el) return;

    function place(ev) {
      var r = el.getBoundingClientRect();
      var travel = Math.max(r.width * 0.5 * STICK_TRAVEL, 8);
      var dx = ev.clientX - (r.left + r.width / 2);
      var dy = ev.clientY - (r.top + r.height / 2);
      var len = Math.sqrt(dx * dx + dy * dy);
      if (len > travel) { dx = dx / len * travel; dy = dy / len * travel; }  // ручка по кругу
      if (knob) knob.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
      // длина ручки — это скорость: у края полная, в центре ноль
      cam.stick.x = dx / travel;
      cam.stick.y = -dy / travel;   // вверх по экрану — вперёд
    }

    function release() {
      self.stickId = null;
      el.classList.remove('on');
      if (knob) knob.style.transform = '';
      cam.stick.x = 0;
      cam.stick.y = 0;
    }

    el.addEventListener('pointerdown', function (ev) {
      if (self.stickId !== null) return;   // второй палец ручку не перехватывает
      self.stickId = ev.pointerId;
      el.classList.add('on');
      if (el.setPointerCapture) { try { el.setPointerCapture(ev.pointerId); } catch (x) {} }
      ev.preventDefault();
      place(ev);
    });
    el.addEventListener('pointermove', function (ev) {
      if (self.stickId === null || ev.pointerId !== self.stickId) return;
      ev.preventDefault();
      place(ev);
    });
    el.addEventListener('pointerup', function (ev) {
      if (ev.pointerId === self.stickId) release();
    });
    el.addEventListener('pointercancel', release);
    el.addEventListener('lostpointercapture', release);
    window.addEventListener('blur', release);
  };

  // ---- кнопки, которые повторяют действие, пока держишь палец (угол обзора) --

  Touch.prototype.hold = function (el, fn) {
    if (!el) return;
    var timer = 0;

    function stop() {
      el.classList.remove('on');
      if (timer) { clearInterval(timer); timer = 0; }
    }
    function start() {
      if (timer) return;
      el.classList.add('on');
      fn();
      // без повтора одно нажатие — один шаг, а от телевика до широкого угла шагов много
      timer = setInterval(fn, REPEAT_MS);
    }

    el.addEventListener('pointerdown', function (ev) {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (el.setPointerCapture) { try { el.setPointerCapture(ev.pointerId); } catch (x) {} }
      ev.preventDefault();
      start();
    });
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener('lostpointercapture', stop);
    window.addEventListener('blur', stop);
  };

  // ---- кнопки высоты: держишь — цель едет вверх или вниз ---------------------
  // Сейчас это то же, что Q и E. Когда появится тело игрока, здесь будут прыжок
  // и приседание: менять надо только camera.lift в этом месте и в camera.update.

  Touch.prototype.press = function (el, dir) {
    if (!el) return;
    var self = this;

    function start(ev) {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      if (el.setPointerCapture) { try { el.setPointerCapture(ev.pointerId); } catch (x) {} }
      ev.preventDefault();
      el.classList.add('on');
      self.liftDir = dir;
      self.camera.lift = dir;
    }
    function stop() {
      el.classList.remove('on');
      if (self.liftDir === dir) { self.liftDir = 0; self.camera.lift = 0; }
    }

    el.addEventListener('pointerdown', start);
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener('lostpointercapture', stop);
    window.addEventListener('blur', stop);
  };

  // ---- пауза: значок и подпись идут за общим состоянием hud.js ---------------

  Touch.prototype.wirePause = function () {
    var self = this;
    var el = this.el.pause;
    if (!el) return;
    el.addEventListener('click', function () {
      if (self.onPause) self.onPause();
    });
  };

  // пауза нажата и в панели, и с клавиатуры — значок на кадре должен это показать
  Touch.prototype.setPaused = function (value) {
    var el = this.el.pause;
    if (!el) return;
    var on = !!value;
    el.classList.toggle('on', on);
    var key = on ? 'game-engine.resume' : 'game-engine.pause';
    el.setAttribute('data-i18n-aria', key);
    el.setAttribute('aria-label', GE.t(key, on ? 'Resume' : 'Pause'));
  };

  // ---- полный экран: сам кадр, без страницы вокруг ---------------------------

  Touch.prototype.wireFull = function () {
    var el = this.el.full;
    var vp = this.viewport;
    var doc = document;
    if (!el) return;

    var request = vp.requestFullscreen || vp.webkitRequestFullscreen || vp.msRequestFullscreen;
    var exit = doc.exitFullscreen || doc.webkitExitFullscreen || doc.msExitFullscreen;
    if (!request) { el.hidden = true; return; }   // iOS не отдаёт странице полный экран

    el.addEventListener('click', function () {
      var now = doc.fullscreenElement || doc.webkitFullscreenElement;
      if (now) {
        if (exit) exit.call(doc);
        return;
      }
      var job = request.call(vp);
      if (job && job.catch) job.catch(function () {});   // отказ браузера — не сбой страницы
    });

    function sync() {
      var on = !!(doc.fullscreenElement || doc.webkitFullscreenElement);
      el.classList.toggle('on', on);
      var key = on ? 'game-engine.exitFull' : 'game-engine.fullscreen';
      el.setAttribute('data-i18n-aria', key);
      el.setAttribute('aria-label', GE.t(key, on ? 'Exit full screen' : 'Full screen'));
    }

    doc.addEventListener('fullscreenchange', sync);
    doc.addEventListener('webkitfullscreenchange', sync);
  };

  // ---- показывать ли управление ---------------------------------------------

  Touch.prototype.show = function (on) {
    if (this.root) this.root.hidden = !on;
    // отладочная строка уступает место кнопкам зума (см. app.css)
    if (this.viewport) this.viewport.classList.toggle('has-touch', !!on);
  };

  Touch.prototype.watch = function () {
    var self = this;
    this.show(wanted());
    // к планшету подключили мышь или наоборот — правило решает заново
    var mq = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
    if (!mq) return;
    var onChange = function () { self.show(wanted()); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  };

  // сменили сцену, свернули окно — прежнее движение за собой не тянем
  Touch.prototype.reset = function () {
    this.stickId = null;
    this.liftDir = 0;
    if (this.el) {
      if (this.el.stick) this.el.stick.classList.remove('on');
      if (this.el.knob) this.el.knob.style.transform = '';
    }
    if (this.camera) this.camera.clearScreen();
  };

  GE.Touch = Touch;
  GE.attachTouch = function (opts) { return new Touch(opts); };
})(window.GE = window.GE || {});
