// tools/v2scale_test.js — проверка шкалы тиров и k-ичного дерева без браузера.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
global.window = global;
global.GE = {
  limitsFor: () => ({ nodes: 2000000, objs: 2000000 }),
  t: (k, fb) => fb
};
const load = (f) => { new Function(fs.readFileSync(path.join(root, f), 'utf8'))(); };
load('js/core/num.js');
load('js/scene/cost.js');
load('js/gfx/v2/scale.js');
load('js/scene/tree.js');

const S = GE.V2Scale;
console.log('scale:', S.list.map(t => t.level + ':' + t.leaves + '/' + t.steps + '[' + t.low + '..' + t.high + ']').join(' '));
let cur = 4;
const seq = [230, 260, 230, 199, 19, 21, 5, 4, 3, 2500, 40000, 200, 190];
const out = [];
for (const n of seq) { cur = S.choose(n, cur); out.push(n + '->' + cur); }
console.log('choose:', out.join(' '));

function make(n) {
  const objs = [];
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < n; i++) {
    objs.push({ kind: 'sphere', x: (rnd() - 0.5) * 16, y: (rnd() - 0.5) * 16, z: (rnd() - 0.5) * 16, r: 0.2, color: [0.5, 0.6, 0.7] });
  }
  return objs;
}

for (const n of [5, 12, 512, 32768]) {
  const objs = make(n);
  const t0 = Date.now();
  const tree = GE.Tree.build(objs);
  const ms = Date.now() - t0;
  const st = tree.stats;
  // проверки инвариантов формата: у узла не больше L детей, лист не пуст
  let maxKids = 0, empty = 0;
  for (let i = 0; i < tree.count; i++) {
    const cc = tree.aux[i * 8 + 1];
    if (cc > maxKids) maxKids = cc;
    if (cc === 0 && tree.aux[i * 8 + 3] === 0) empty += 1;
  }
  console.log('n=' + n + ': level=' + st.level + ' capacity=' + st.leaves + ' steps=' + st.steps +
    ' nodes=' + st.nodes + ' depth=' + st.depth + ' leavesUsed=' + st.leavesUsed +
    ' maxKids=' + maxKids + ' empty=' + empty + ' ms=' + ms);
}
