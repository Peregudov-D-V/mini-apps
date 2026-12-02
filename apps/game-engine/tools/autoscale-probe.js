// Прогон ПИД-авто-масштаба на модели: цена кадра = C·scale², интервал кадра кратен
// периоду экрана. Смотрим, куда он приходит и не дёргается ли у края полосы.
const fs = require('fs');
const src = fs.readFileSync('js/perf/autoscale.js', 'utf8');
const window = {};
new Function('window', src)(window);
const GE = window.GE;

function run(label, opt) {
  const auto = new GE.AutoScale({ min: 0.01, max: 4 });
  let scale = opt.startScale;
  let t = 0;
  const log = [];
  let changes = 0, shrink = 0;
  let fpsSum = 0, fpsN = 0, worst = 1e9, worstAt = '';
  while (t < opt.seconds) {
    const load = opt.load ? opt.load(t) : 500;
    const cost = opt.cost(t) * scale * scale;          // цена кадра, мс
    // интервал = ближайшее кратное периоду экрана, но не меньше цены
    const periods = Math.max(1, Math.ceil(cost / opt.vsync));
    const interval = periods * opt.vsync;
    const before = scale;
    scale = auto.push(interval, scale, opt.ceil, load);
    if (scale !== before) {
      changes++;
      if (scale < before) shrink++;
      log.push(`${t.toFixed(2)}s ${before.toFixed(3)}→${scale.toFixed(3)} ${auto.state}`);
    }
    const fps = 1000 / interval;
    if (t > 3) { fpsSum += fps; fpsN++; if (fps < worst) { worst = fps; worstAt = t.toFixed(1) + 's'; } }
    t += interval / 1000;
  }
  console.log(`\n=== ${label} ===`);
  console.log(`итог: scale ${scale.toFixed(3)}× · fps после 3с: ${(fpsSum / fpsN).toFixed(1)} (худший ${worst.toFixed(0)} в ${worstAt}) · смен ${changes}, из них вниз ${shrink}`);
  const show = opt.verbose ? log : log.slice(-5);
  show.forEach(l => console.log('  ' + l));
}

// 1) слабое устройство: на 1× кадр 60 мс при 60 Гц
run('слабое, 60 Гц, потолок 1×', { seconds: 30, vsync: 16.7, startScale: 1, ceil: 1, cost: () => 60 });

// 2) быстрая карта + 144 Гц: на 1× кадр 4 мс — раньше он гнался за 120 fps
run('быстрая, 144 Гц, потолок 1×', { seconds: 10, vsync: 6.94, startScale: 1, ceil: 1, cost: () => 4 });
run('быстрая, 144 Гц, кадр 9 мс (было бы 110 fps)', { seconds: 20, vsync: 6.94, startScale: 1, ceil: 1, cost: () => 9 });

// 3) средняя: на 1× кадр 26 мс (на 60 Гц это 30 fps — ровно в полосе)
run('средняя, 60 Гц, потолок 1×', { seconds: 14, vsync: 16.7, startScale: 0.1, ceil: 1, cost: () => 26 });

// 4) нагрузка утроилась на 8-й секунде и вернулась на 16-й
run('скачок нагрузки', {
  seconds: 26, vsync: 16.7, startScale: 0.5, ceil: 1, verbose: true, load: (t) => (t > 8 && t < 16 ? 1500 : 500),
  cost: (t) => (t > 8 && t < 16 ? 40 : 5)
});

// 5) потолок 0.5× — выше не должен лезть никогда
run('потолок 0.5×', { seconds: 15, vsync: 16.7, startScale: 0.5, ceil: 0.5, cost: () => 3 });

// 6) самый край: на 1× ровно 16.5 мс — кадр «влезает-не влезает» впритык
run('впритык к обновлению (16.5 мс), 60 Гц', { seconds: 40, vsync: 16.7, startScale: 1, ceil: 1, cost: () => 16.5 });
run('впритык 17.5 мс, 60 Гц', { seconds: 40, vsync: 16.7, startScale: 0.5, ceil: 1, cost: () => 17.5 });
