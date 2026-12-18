/* num.js — краткая запись больших чисел: 108900 → 109×10³, 16777216 → 16.8×10⁶.
   Экспонента кратна трём (как в инженерной записи), значащих цифр — три.
   Числа меньше 10 000 пишутся как есть, целыми: 4321 → 4321. */
(function (GE) {
  'use strict';

  var SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹';

  // число в верхнем индексе: 6 → ⁶, 12 → ¹², -3 → ⁻³
  function sup(n) {
    var s = String(n);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      var d = ch.charCodeAt(0) - 48;
      out += (d >= 0 && d <= 9) ? SUP.charAt(d) : (ch === '-' ? '⁻' : ch);
    }
    return out;
  }

  function trim(s) {
    return s.indexOf('.') < 0 ? s : s.replace(/\.?0+$/, '');
  }

  function fmtShort(v) {
    var n = Number(v);
    if (!isFinite(n)) return String(v);
    var a = Math.abs(n);
    if (a < 10000) return String(Math.round(n));
    var exp = Math.floor(Math.log10(a) / 3) * 3;
    var mant = n / Math.pow(10, exp);
    var m = Math.abs(mant);
    var s = m >= 100 ? mant.toFixed(0) : (m >= 10 ? trim(mant.toFixed(1)) : trim(mant.toFixed(2)));
    // округление могло дотянуть до 1000 (999 600 → 1000×10³): тогда ещё один разряд
    if (Math.abs(Number(s)) >= 1000) {
      exp += 3;
      s = trim((mant / 1000).toFixed(2));
    }
    return s + '×10' + sup(exp);
  }

  GE.fmtShort = fmtShort;
})(window.GE = window.GE || {});
