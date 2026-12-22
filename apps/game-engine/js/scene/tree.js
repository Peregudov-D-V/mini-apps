/* tree.js — дерево коробок (AABB) для отсева лучей: строит процессор.
   Шейдер только ходит по готовому дереву (shaders/primitives.wgsl → traceScene).

   Зачем дерево. Пока у сцены была одна коробка на тело, луч всё равно перебирал все
   тела: коробка делала лист дешёвым, но не убирал сам перебор. Здесь появляются
   промежуточные узлы — коробка в коробке, — и луч идёт только туда, куда попал.

   Устройство:
     * корень (узел 0) — вся сцена;
     * однородное k-ичное дерево (v2): k ветвей в узле, k уровней глубины, листьев
       k^k, проверок коробки на луч в худшем случае k². Тир k (2…8) выбирается по
       числу объектов до сборки шейдера (js/gfx/v2/scale.js) и входит в вариант;
       делится только то, где что-то есть: пустых узлов и узлов с одним ребёнком нет;
     * узел, у которого получился РОВНО один ребёнок и нет своих объектов, не создаётся:
       его коробка сразу сжимается до коробки этого ребёнка, а деление продолжается
       в нём же. Смысл — не тратить на путь из одной ветки ни лишнего узла, ни лишней
       проверки: тело в одиночестве проверяется одной коробкой, а не восьмью;
     * объект кладётся в октант по своему ЦЕНТРУ, а коробка узла расправляется до его
       коробки (перекрытие соседей — обычное дело для BVH, зато крупное тело не
       застревает у корня);
     * объекты CSG (корень булевой операции и то, на что он ссылается) неразлучны:
       они попадают в один узел, иначе вычитание потеряло бы то, что вырезает.

   Система координат (важное). Каждый узел — своё начало координат: в буфер кладётся
   начало коробки узла и её размер, а ГЕОМЕТРИЯ объектов внутри узла хранится
   относительно начала своей коробки (js/scene/pack.js вычитает его при упаковке).
   Поэтому мелкое тело в большом мире не теряет точность: в float32 попадает не
   абсолютная координата (у 1000 км шаг сетки уже 6 см), а смещение внутри узла —
   маленькое число с полной точностью. Заодно сдвиг узла сдвигает всё его содержимое:
   это готовый рычаг, чтобы двигать целые скопления объектов.

   Начала всех узлов хранятся относительно начала СЦЕНЫ (центр корневой коробки):
   камера тоже приходит в этой системе, поэтому луч у корня и у соседних узлов
   одинаково точный.

   Модель (тип 2 — «объект с моделью внутри»). В дерево сцены она попадает
   ОДНОЙ коробкой — кубом, который обтягивает повёрнутую и масштабированную
   модель. Своё дерево BVH модель хранит отдельно (js/scene/mesh.js), строит
   его один раз при загрузке и в общее дерево не спускает; луч переводит в
   систему модели шейдер (shaders/primitives.wgsl → modelLeaf). Поворот
   экземпляра меняет только коробку в дереве, но не BVH модели.

   Виды узлов (ms.m.x в буфере узлов):
     1 — коробка с коробками (самый обычный)
     2 — коробка с примитивами (сферы, кубы — им своей коробки не нужно)
     3 — коробка и с коробками, и с объектами (крупный объект остался на границе)
     0 — пустая (не создаётся; шейдер такие пропускает)

   Раскладка буферов — та же, что у примитивов: её читает шейдер и пишет
   js/scene/pack.js. Здесь только построение: узлы, коробки, программы.
*/
(function (GE) {
  'use strict';

  // Виды узлов: должны совпадать с shaders/primitives.wgsl
  var T_EMPTY = 0;
  var T_NODES = 1;
  var T_OBJS = 2;
  var T_MIX = 3;

  // v2: однородное L-ичное дерево — L ветвей в узле и L уровней глубины.
  // Листьев L^L, проверок коробки на луч в худшем случае L² (см. js/gfx/v2/scale.js).
  // Уровень выбирается по числу объектов ДО сборки и входит в ключ варианта шейдера.
  var LEVEL = 4;            // тир: 4×4 = 256 листьев, 16 шагов
  var MAX_DEPTH = LEVEL;
  var LEAVES = Math.pow(LEVEL, LEVEL);
  var MAX_CSG_INSTR = 131072;
  var BOX_PAD = 1e-3;       // запас коробок: касание силуэта не должно отсекаться

  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  // коробка вокруг базиса: |X|·hx + |Y|·hy + |Z|·hz (габарит повёрнутого куба по осям мира)
  function absHalf(X, Y, Z, hx, hy, hz, out) {
    out[0] = Math.abs(X[0]) * hx + Math.abs(Y[0]) * hy + Math.abs(Z[0]) * hz;
    out[1] = Math.abs(X[1]) * hx + Math.abs(Y[1]) * hy + Math.abs(Z[1]) * hz;
    out[2] = Math.abs(X[2]) * hx + Math.abs(Y[2]) * hy + Math.abs(Z[2]) * hz;
    return out;
  }

  // Тип 1 — «невидимый»: проход граней его полностью игнорирует (ни цвета,
  // ни тени, ни участия в отсеве). В дерево коробок он не попадает вовсе;
  // его рёбра рисует проход линий (там он виден только в режиме рёбер).
  // Мёртвый (dead) — удалённый со сцены объект: слот его примитива остаётся
  // (js/gfx/renderer.js → killObject/restoreObject), но в дерево и CSG он не входит.
  function isHidden(obj) { return (obj.type || 0) === 1 || obj.dead; }

  // Флаги ветви (узел дерева, слово aux[..+7] на GPU):
  //   ACTIVE — ветвь живая: её коробки и содержимое обновляются, пока в ней есть
  //            активные (dynamic) тела или она явно разморожена;
  //   FROZEN — ветвь запечена: последний раз обновлена и не трогается, пока
  //            объект внутри не изменится (тогда размораживается путь до корня);
  //   DEAD   — ветвь удалена целиком: шейдер пропускает её с поддеревом (один бит
  //            в буфере узлов, js/gfx/renderer.js → killBranch).
  // Заморозка узла замораживает детей; разморозка ребёнка размораживает родителей.
  var NF_ACTIVE = 1;
  var NF_FROZEN = 2;
  var NF_DEAD = 4;

  // ---- мировые габариты одного объекта (AABB) ----
  // Возвращает {mn, mx, inf}: inf — габарита нет (бесконечная плоскость), отсекать нельзя.
  function boxOf(obj) {
    var k = obj.kind;
    var mn, mx, h = [0, 0, 0], c = [0, 0, 0], i;

    if (k === 'sphere') {
      var r = obj.r;
      mn = [obj.x - r, obj.y - r, obj.z - r];
      mx = [obj.x + r, obj.y + r, obj.z + r];
    } else if (k === 'box') {
      var X = obj.X || [1, 0, 0], Y = obj.Y || [0, 1, 0];
      var Z = cross(X, Y);
      absHalf(X, Y, Z, obj.hx, obj.hy, obj.hz, h);
      c = [obj.cx, obj.cy, obj.cz];
      mn = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
      mx = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
    } else if (k === 'cone' || k === 'cylinder') {
      // усечённое тело вращения лежит внутри выпуклой оболочки двух торцов
      var A = [obj.ax, obj.ay, obj.az], B = [obj.bx, obj.by, obj.bz];
      var ra = obj.rA || 0, rb = obj.rB || 0;
      mn = []; mx = [];
      for (i = 0; i < 3; i++) {
        mn.push(Math.min(A[i] - ra, B[i] - rb));
        mx.push(Math.max(A[i] + ra, B[i] + rb));
      }
    } else if (k === 'plane') {
      var rad = obj.radius || 0;
      if (rad <= 0) return { mn: [0, 0, 0], mx: [0, 0, 0], inf: true };
      mn = [obj.px - rad, obj.py - rad, obj.pz - rad];
      mx = [obj.px + rad, obj.py + rad, obj.pz + rad];
    } else if (k === 'rect') {
      absHalf(obj.u, obj.v, [0, 0, 0], obj.hw, obj.hh, 0, h);
      c = [obj.cx, obj.cy, obj.cz];
      mn = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
      mx = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
    } else if (k === 'model') {
      var res = obj.model;
      if (!res || !res.bboxMin || !res.bboxMax) return { mn: [0, 0, 0], mx: [0, 0, 0], inf: true };
      // куб объекта: поворот, равномерный масштаб и сдвиг экземпляра — как в modelLeaf
      var scl = obj.scale || 1;
      var bx = obj.X || [1, 0, 0], by = obj.Y || [0, 1, 0], bz = obj.Z || [0, 0, 1];
      var bmn = res.bboxMin, bmx = res.bboxMax;
      var cm = [(bmn[0] + bmx[0]) * 0.5, (bmn[1] + bmx[1]) * 0.5, (bmn[2] + bmx[2]) * 0.5];
      var hm = [(bmx[0] - bmn[0]) * 0.5 * scl, (bmx[1] - bmn[1]) * 0.5 * scl,
        (bmx[2] - bmn[2]) * 0.5 * scl];
      absHalf(bx, by, bz, hm[0], hm[1], hm[2], h);
      var px = obj.x || 0, py = obj.y || 0, pz = obj.z || 0;
      c = [
        px + (bx[0] * cm[0] + by[0] * cm[1] + bz[0] * cm[2]) * scl,
        py + (bx[1] * cm[0] + by[1] * cm[1] + bz[1] * cm[2]) * scl,
        pz + (bx[2] * cm[0] + by[2] * cm[1] + bz[2] * cm[2]) * scl
      ];
      mn = [c[0] - h[0], c[1] - h[1], c[2] - h[2]];
      mx = [c[0] + h[0], c[1] + h[1], c[2] + h[2]];
    } else {
      return { mn: [0, 0, 0], mx: [0, 0, 0], inf: true };
    }

    for (i = 0; i < 3; i++) { mn[i] -= BOX_PAD; mx[i] += BOX_PAD; }
    return { mn: mn, mx: mx, inf: false };
  }

  // ---- постфиксная запись булева выражения объекта (как в pack.js было раньше) ----
  function emitCSG(index, objects, byId, csg, pos) {
    var obj = objects[index];
    var ops = obj.ops;
    csg[pos++] = 0;                 // OP_LEAF
    csg[pos++] = index;
    if (!ops || !ops.length) return pos;
    for (var j = 0; j < ops.length; j++) {
      var refIdx = byId[ops[j].ref];
      if (refIdx == null) continue;
      pos = emitCSG(refIdx, objects, byId, csg, pos);
      csg[pos++] = ops[j].op === 'intersect' ? 2 : (ops[j].op === 'subtract' ? 3 : 1);
      csg[pos++] = 0;
    }
    return pos;
  }

  // цвет в u32 (r<<16 | g<<8 | b) — для упрощённой коробки на расстоянии
  function packColor(c) {
    var r = Math.max(0, Math.min(1, c[0])) * 255 | 0;
    var g = Math.max(0, Math.min(1, c[1])) * 255 | 0;
    var b = Math.max(0, Math.min(1, c[2])) * 255 | 0;
    return ((r << 16) | (g << 8) | b) >>> 0;
  }

  /*
    build(objects) → дерево в виде плоских массивов, готовых к записи на GPU:

      count      — узлов всего (узел 0 — корень, вся сцена)
      origin     — [x, y, z] начало системы координат сцены (мир, double):
                   все начала узлов и камера приходят сюда же. Это центр корневой
                   коробки — «начало координат корня», которое наследуют узлы.
      minMax     — Float32Array(8·N): [начало.xyz, глубина], [размер.xyz, вид]
                   (начало — относительно origin; min внутри узла всегда 0)
      aux        — Uint32Array(8·N): [детейBase, детей, программаBase, программа,
                                      объектыBase, объектов, цвет, 0]
      objs       — Uint32Array(4·M): (примитив, узел BVH, узел-начало, 0) — прямые сетки
      orgs       — Float32Array(3·N): начала узлов (те же, что в minMax) — для упаковки
      objNode    — Int32Array(objects.length): в каком узле живёт объект (-1 — не попал)
      csg        — Uint32Array: программы всех узлов подряд (по 2 u32 на инструкцию)
      csgInstr   — сколько в нём инструкций
      stats      — {groups, nodes, depth, kinds, levels, fill, leaves, builds}
    */
  // ---- активные ветви: пересчёт на месте, без полной пересборки дерева ----
  // Коробка группы — объединение коробок её живых участников (мёртвые не в счёт).
  function reboxGroup(grp, objects) {
    var mn = [Infinity, Infinity, Infinity];
    var mx = [-Infinity, -Infinity, -Infinity];
    var inf = false;
    var mem = grp.members;
    for (var k = 0; k < mem.length; k++) {
      var obj = objects[mem[k]];
      if (!obj || isHidden(obj)) continue;
      var b = boxOf(obj);
      if (b.inf) { inf = true; continue; }
      for (var a = 0; a < 3; a++) {
        if (b.mn[a] < mn[a]) mn[a] = b.mn[a];
        if (b.mx[a] > mx[a]) mx[a] = b.mx[a];
      }
    }
    grp.inf = inf;
    if (!inf && mn[0] !== Infinity) { grp.mn = mn; grp.mx = mx; }
    else if (!inf) { grp.mn = [0, 0, 0]; grp.mx = [0, 0, 0]; }   // пустая (все мёртвые)
  }

  // Пересчёт коробок узлов, затронутых изменёнными объектами. Дерево не
  // пересобирается: индексы узлов, дети, программы CSG и запечённые (frozen)
  // ветви остаются на месте. Поднимаемся от изменённых групп к корню (дети
  // всегда лежат после родителя, поэтому обратный индекс = снизу вверх) и
  // останавливаемся, где коробка не изменилась. Возвращает:
  //   nodes — какие узлы изменились (их minMax/aux и коробки надо переписать),
  //   prims — какие примитивы переложить (сдвинулось начало узла или сам объект).
  function updateActive(tree, objects, changed) {
    var nodes = tree.nodes, groups = tree.groups;
    if (!nodes || !groups) return null;
    if (!tree._stamp || tree._stamp.length !== nodes.length) {
      tree._stamp = new Uint32Array(nodes.length);
      tree._epoch = 0;
    }
    var stamp = tree._stamp;
    var epoch = tree._epoch = (tree._epoch + 1) >>> 0;
    if (epoch === 0) { stamp.fill(0); epoch = tree._epoch = 1; }
    var dirtyGroups = [];
    var gi, k, i;
    var gseen = new Uint32Array(groups.length);
    var primMark = {};
    var dirtyPrims = [];
    for (i = 0; i < changed.length; i++) {
      gi = tree.objGroup[changed[i]];
      if (gi < 0 || !groups[gi]) continue;
      if (gseen[gi]) continue;
      gseen[gi] = 1;
      dirtyGroups.push(gi);
    }
    // пересчёт коробок изменённых групп и какие узлы ими затронуты
    var work = [];
    for (k = 0; k < dirtyGroups.length; k++) {
      gi = dirtyGroups[k];
      var grp = groups[gi];
      reboxGroup(grp, objects);
      var ni = tree.objNode[grp.root];
      if (ni < 0) continue;
      if (stamp[ni] !== epoch) { stamp[ni] = epoch; work.push(ni); }
    }
    // снизу вверх: узлы отсортированы по индексу, дети — после родителей
    work.sort(function (a, b) { return b - a; });
    var dirtyNodes = [];
    var nodeMark = {};
    function markNode(n) {
      if (!nodeMark[n]) { nodeMark[n] = 1; dirtyNodes.push(n); }
    }
    var pos = 0;
    while (pos < work.length) {
      var nidx = work[pos]; pos += 1;
      var nd = nodes[nidx];
      if (!nd) continue;
      // коробка узла: свои группы + коробки детей (мёртвая ветвь тоже учитывается:
      // её коробка просто остаётся в родителе, шейдер в неё не заходит)
      var mn = [Infinity, Infinity, Infinity];
      var mx = [-Infinity, -Infinity, -Infinity];
      var inf = false;
      var moved = false;
      var gg = nd.groups;
      for (k = 0; k < gg.length; k++) {
        var gb = gg[k];
        if (gb.inf) { inf = true; continue; }
        for (var a = 0; a < 3; a++) {
          if (gb.mn[a] < mn[a]) mn[a] = gb.mn[a];
          if (gb.mx[a] > mx[a]) mx[a] = gb.mx[a];
        }
      }
      for (k = 0; k < nd.childCount; k++) {
        var ch = nodes[nd.childBase + k];
        if (!ch) continue;
        if (ch.mn[0] === -1e6 && ch.mx[0] === 1e6) { inf = true; continue; }
        for (var a2 = 0; a2 < 3; a2++) {
          if (ch.mn[a2] < mn[a2]) mn[a2] = ch.mn[a2];
          if (ch.mx[a2] > mx[a2]) mx[a2] = ch.mx[a2];
        }
      }
      if (inf) { mn = [-1e6, -1e6, -1e6]; mx = [1e6, 1e6, 1e6]; }
      if (mn[0] === Infinity) { mn = [0, 0, 0]; mx = [0, 0, 0]; }
      for (var a3 = 0; a3 < 3; a3++) {
        if (mn[a3] !== nd.mn[a3] || mx[a3] !== nd.mx[a3]) { moved = true; break; }
      }
      if (!moved) continue;
      var originMoved = mn[0] !== nd.mn[0] || mn[1] !== nd.mn[1] || mn[2] !== nd.mn[2];
      nd.mn = mn; nd.mx = mx;
      markNode(nidx);
      if (originMoved) {
        // начало узла переехало — все примитивы узла перекладываются от него
        for (k = 0; k < gg.length; k++) {
          var mem = gg[k].members;
          for (var m = 0; m < mem.length; m++) {
            var pi = mem[m];
            if (!primMark[pi]) { primMark[pi] = 1; dirtyPrims.push(pi); }
          }
        }
      }
      if (nd.parent >= 0 && stamp[nd.parent] !== epoch) {
        stamp[nd.parent] = epoch;
        work.push(nd.parent);
      }
    }
    // сами изменённые объекты перекладываются всегда (они сдвинулись)
    for (i = 0; i < changed.length; i++) {
      var ci = changed[i];
      if (!primMark[ci] && tree.objNode[ci] >= 0) { primMark[ci] = 1; dirtyPrims.push(ci); }
    }
    return { nodes: dirtyNodes, prims: dirtyPrims };
  }

  // Пересборка CSG-программ всех узлов по текущим объектам: мёртвые и
  // отсутствующие ссылки пропускаются (js/scene/tree.js → emitCSG). Нужна после
  // удаления/восстановления объекта: программа в буфере не должна содержать
  // ссылок на мёртвых. Возвращает новую программу и какие узлы поменялись.
  function reemitCSG(tree, objects) {
    var byId = {};
    var n = objects.length;
    for (var i = 0; i < n; i++) {
      if (isHidden(objects[i])) continue;
      var id = objects[i].id != null ? objects[i].id : 'obj' + i;
      byId[id] = i;
    }
    var csg = [];
    var changedNodes = [];
    var nodes = tree.nodes || [];
    for (i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      var base = csg.length / 2;
      var gg = nd.groups || [];
      for (var g = 0; g < gg.length; g++) {
        emitCSG(gg[g].root, objects, byId, csg, csg.length);
        csg.push(4, 0);      // OP_ROOT
      }
      var cnt = csg.length / 2 - base;
      if (nd.progBase !== base || nd.progCount !== cnt) changedNodes.push(i);
      nd.progBase = base;
      nd.progCount = cnt;
    }
    return { csg: csg, changedNodes: changedNodes };
  }

  GE.Tree = {
    MAX_DEPTH: MAX_DEPTH,
    LEAVES: LEAVES,
    LEVEL: LEVEL,
    NF_ACTIVE: NF_ACTIVE,
    NF_FROZEN: NF_FROZEN,
    NF_DEAD: NF_DEAD,
    setLevel: function (k) {
      LEVEL = Math.max(2, Math.min(8, k | 0));
      MAX_DEPTH = LEVEL;
      LEAVES = Math.pow(LEVEL, LEVEL);
      this.LEVEL = LEVEL; this.MAX_DEPTH = MAX_DEPTH; this.LEAVES = LEAVES;
    },
    boxOf: boxOf,
    reboxGroup: reboxGroup,
    updateActive: updateActive,
    reemitCSG: reemitCSG,

    build: function (objects) {
      var n = objects.length;
      var lim = GE.Limits || (GE.limitsFor ? GE.limitsFor(null) : { nodes: 60000, objs: 60000 });
      var MAX_NODES = lim.nodes;
      var MAX_OBJS = lim.objs;

      var LEVEL_NOW = GE.V2Scale ? GE.V2Scale.choose(n, LEVEL) : LEVEL;
      // галочка «авто понижение» снята — тир может только расти, вниз не опускаем
      if (GE.Tree.keepLevel && LEVEL_NOW < LEVEL) LEVEL_NOW = LEVEL;
      LEVEL = LEVEL_NOW;
      MAX_DEPTH = LEVEL;
      LEAVES = Math.pow(LEVEL, LEVEL);
      GE.Tree.LEVEL = LEVEL;
      GE.Tree.MAX_DEPTH = MAX_DEPTH;
      GE.Tree.LEAVES = LEAVES;

      // ---- id → индекс, и кто на кого ссылается ----
      // Невидимые (тип 1) в дерево не входят: их нет ни в коробках, ни в программах.
      var byId = {};
      for (var i = 0; i < n; i++) {
        if (isHidden(objects[i])) continue;
        var id = objects[i].id != null ? objects[i].id : 'obj' + i;
        byId[id] = i;
      }
      var refBy = {};
      for (i = 0; i < n; i++) {
        if (isHidden(objects[i])) continue;
        var ops = objects[i].ops;
        if (ops) {
          for (var j = 0; j < ops.length; j++) {
            var r = byId[ops[j].ref];
            if (r != null) refBy[r] = i;
          }
        }
      }

      // ---- группы: корень булевой операции + всё, на что он ссылается ----
      var boxes = new Array(n);
      for (i = 0; i < n; i++) boxes[i] = isHidden(objects[i]) ? null : boxOf(objects[i]);
      var objGroup = new Int32Array(n);
      for (i = 0; i < n; i++) objGroup[i] = -1;

      // цена тел (js/scene/cost.js): по ней решается, что делить дальше, что унести
      // в свой узел и сколько всего стоит кадр. Нет модуля — всё по единице.
      var costs = GE.Cost ? GE.Cost.scene(objects) : null;
      var costOf = costs ? costs.per : null;
      var costHeavy = (GE.Cost && GE.Cost.HEAVY) || 1e9;
      var costStop = (GE.Cost && GE.Cost.SPLIT_STOP) || 0;

      var groupOf = new Array(n);
      var groups = [];
      var a, gg2;
      for (i = 0; i < n; i++) {
        if (!boxes[i]) continue;
        var top = i, guard = 0;
        while (refBy[top] != null && guard < 64) { top = refBy[top]; guard += 1; }
        var grp = groupOf[top];
        if (!grp) {
          grp = { root: top, members: [], mn: [Infinity, Infinity, Infinity],
            mx: [-Infinity, -Infinity, -Infinity], inf: false,
            index: groups.length };
          groupOf[top] = grp;
          groups.push(grp);
        }
        grp.members.push(i);
        objGroup[i] = grp.index;
        var b = boxes[i];
        if (b.inf) { grp.inf = true; continue; }
        for (a = 0; a < 3; a++) {
          if (b.mn[a] < grp.mn[a]) grp.mn[a] = b.mn[a];
          if (b.mx[a] > grp.mx[a]) grp.mx[a] = b.mx[a];
        }
      }
      // цена группы — цена её ПРОГРАММЫ (корень + всё, что он вызывает): участники
      // булевой операции отдельно не считаются, они уже внутри цены корня
      for (i = 0; i < groups.length; i++) {
        var g0 = groups[i];
        g0.cost = costOf ? costOf[g0.root] : g0.members.length;
        if (!(g0.cost > 0)) g0.cost = 1;
      }
      // объект, на который ссылаются, своей группы не создаёт — он уже в чужой

      // ---- узлы ----
      var nodes = [];
      function addNode(mn, mx, depth, parent) {
        nodes.push({
          mn: mn, mx: mx, depth: depth, parent: parent == null ? -1 : parent,
          childBase: 0, childCount: 0,
          groups: [], objs: [],
          progBase: 0, progCount: 0,
          objBase: 0, objCount: 0,
          color: [0.8, 0.8, 0.8], type: T_EMPTY,
          cost: 0, dyn: 0, flags: 0,
          // размер ветви на момент сборки (для проверки свободного места при
          // росте дерева, js/gfx/renderer.js → treeFreeSpace)
          born: 0
        });
        return nodes.length - 1;
      }

      // корень: объединение всех коробок сцены
      var rmn = [Infinity, Infinity, Infinity];
      var rmx = [-Infinity, -Infinity, -Infinity];
      var rootInf = n === 0;
      for (i = 0; i < n; i++) {
        var bb = boxes[i];
        if (!bb) continue;
        if (bb.inf) { rootInf = true; continue; }
        for (a = 0; a < 3; a++) {
          if (bb.mn[a] < rmn[a]) rmn[a] = bb.mn[a];
          if (bb.mx[a] > rmx[a]) rmx[a] = bb.mx[a];
        }
      }
      if (rootInf || rmn[0] === Infinity) {
        // бесконечная плоскость или только невидимые в сцене: корень ничего не отсекает
        // (1e6 — заведомо больше любой сцены, но без риска переполнения в тесте плиток)
        rmn = [-1e6, -1e6, -1e6];
        rmx = [1e6, 1e6, 1e6];
      }

      var rootIdx = addNode(rmn, rmx, 0, -1);
      var queue = [{ node: rootIdx, groups: groups }];
      var collapses = 0;      // сколько узлов не создано: содержимое переехало в родителя
      var kidsHeavy = 0;      // сколько тяжёлых групп увезли в свой узел

      // коробка вокруг всех коробок группы: луч, попавший в тело, попадёт и в неё
      function growToGroups(box, grps) {
        var mn = [box.mn[0], box.mn[1], box.mn[2]];
        var mx = [box.mx[0], box.mx[1], box.mx[2]];
        for (var q = 0; q < grps.length; q++) {
          var g2 = grps[q];
          for (var a2 = 0; a2 < 3; a2++) {
            if (g2.mn[a2] < mn[a2]) mn[a2] = g2.mn[a2];
            if (g2.mx[a2] > mx[a2]) mx[a2] = g2.mx[a2];
          }
        }
        return { mn: mn, mx: mx };
      }

      // ---- деление узла на L корзин (однородное L-ичное дерево) ----
      // Ось деления — самая длинная у коробки узла; группы сортируются по центру
      // вдоль неё и делятся на L примерно равных по числу частей. Полное L-ичное
      // дерево глубины L даёт L^L листьев за L проверок коробки на уровень.
      // Пустых корзин и узлов с единственным ребёнком не бывает: такой узел
      // сворачивается в самого ребёнка.
      var head = 0;
      while (head < queue.length) {
        var task = queue[head];
        head += 1;
        var node = nodes[task.node];
        var rest = [];
        var heavy = [];
        var grps = task.groups;

        // цена этого узла — сумма цен его групп (каждая группа живёт ровно в одном узле)
        var nodeCost = 0;
        for (var gci = 0; gci < grps.length; gci++) nodeCost += grps[gci].cost || 0;
        node.cost = nodeCost;

        // один объект в узле — лист, дальше делить незачем
        if (grps.length <= 1) { node.groups = grps; continue; }
        // Дешёвое поддерево тоже оставляем как есть: лишний узел — это лишний шаг
        // обхода для КАЖДОГО луча, а промах по нему и так стоит одного теста коробки.
        if (nodeCost <= costStop) { node.groups = grps; continue; }

        // самая длинная ось коробки узла
        var ax = 0;
        var ext = [node.mx[0] - node.mn[0], node.mx[1] - node.mn[1], node.mx[2] - node.mn[2]];
        if (ext[1] > ext[ax]) ax = 1;
        if (ext[2] > ext[ax]) ax = 2;

        var sorted = [];
        for (var g = 0; g < grps.length; g++) {
          var grp = grps[g];
          if (node.depth >= MAX_DEPTH || grp.inf) { rest.push(grp); continue; }
          // Тяжёлое тело уносим в свой узел: его коробка обтягивает ТОЛЬКО его,
          // и лучи, идущие мимо, не платят за его программу.
          if (grp.cost >= costHeavy) { heavy.push(grp); continue; }
          sorted.push(grp);
        }
        if (sorted.length === 1 && heavy.length === 0 && rest.length === 0) {
          node.groups = grps; continue;
        }
        var buckets = [];
        if (sorted.length > 0) {
          sorted.sort(function (a2, b2) {
            return ((a2.mn[ax] + a2.mx[ax]) - (b2.mn[ax] + b2.mx[ax]));
          });
          var nb = Math.min(LEVEL, sorted.length);
          for (var bi = 0; bi < nb; bi++) {
            var s0 = Math.floor(bi * sorted.length / nb);
            var s1 = Math.floor((bi + 1) * sorted.length / nb);
            if (s1 > s0) buckets.push(sorted.slice(s0, s1));
          }
        }

        var room = MAX_NODES - nodes.length;
        if (buckets.length + heavy.length > room) {
          // места нет: остальное остаётся в этом же узле (правильность важнее глубины)
          for (var kk = 0; kk < buckets.length; kk++) {
            for (var q = 0; q < buckets[kk].length; q++) rest.push(buckets[kk][q]);
          }
          buckets = [];
          for (var hq = 0; hq < heavy.length; hq++) rest.push(heavy[hq]);
          heavy = [];
        }

        // Пустых узлов не бывает, а узел с ЕДИНСТВЕННЫМ ребёнком не нужен: его коробка
        // просто становится коробкой этого ребёнка, и деление продолжается в нём же.
        if (rest.length === 0 && buckets.length + heavy.length === 1) {
          collapses += 1;
          if (buckets.length === 1) {
            var only = buckets[0];
            var cbox = growToGroups({ mn: [1e30, 1e30, 1e30], mx: [-1e30, -1e30, -1e30] }, only);
            node.mn = cbox.mn;
            node.mx = cbox.mx;
            node.depth += 1;          // уровень пройден: он не пустой
            queue.push({ node: task.node, groups: only });
            continue;
          }
          if (heavy.length === 1) {
            var honly = heavy[0];
            node.mn = honly.mn.slice();
            node.mx = honly.mx.slice();
            node.depth += 1;
            node.groups = [honly];
            continue;
          }
        }

        var base = nodes.length;
        var kidCount = 0;
        for (var k = 0; k < buckets.length; k++) {
          var cb = growToGroups({ mn: [1e30, 1e30, 1e30], mx: [-1e30, -1e30, -1e30] }, buckets[k]);
          addNode(cb.mn, cb.mx, node.depth + 1, task.node);
          kidCount += 1;
        }
        // тяжёлые группы — по своему узлу каждой; они листья
        for (var hh = 0; hh < heavy.length; hh++) {
          var hg = heavy[hh];
          var hidx = addNode(hg.mn.slice(), hg.mx.slice(), node.depth + 1, task.node);
          nodes[hidx].groups = [hg];
          nodes[hidx].cost = hg.cost;
          kidsHeavy += 1;
          kidCount += 1;
        }
        if (kidCount > 0) {
          node.childBase = base;
          node.childCount = kidCount;
        }
        for (k = 0; k < buckets.length; k++) {
          queue.push({ node: base + k, groups: buckets[k] });
        }

        node.groups = rest;
      }

      // ---- программы узлов + цвет + в каком узле живёт объект ----
      var objNode = new Int32Array(n);
      for (i = 0; i < n; i++) objNode[i] = -1;

      var csg = [];
      for (i = 0; i < nodes.length; i++) {
        var nd = nodes[i];
        var dynHere = 0;      // есть ли в узле хоть одно динамичное тело
        if (nd.groups.length) {
          nd.progBase = csg.length / 2;
          for (gg2 = 0; gg2 < nd.groups.length; gg2++) {
            if (csg.length / 2 + 2 > MAX_CSG_INSTR) break;
            emitCSG(nd.groups[gg2].root, objects, byId, csg, csg.length);
            csg.push(4, 0);      // OP_ROOT — слить листья в ответ узла
            var mem = nd.groups[gg2].members;
            for (var mi = 0; mi < mem.length; mi++) {
              objNode[mem[mi]] = i;
              if (objects[mem[mi]].dynamic !== 0) dynHere = 1;
            }
          }
          nd.progCount = csg.length / 2 - nd.progBase;
          // цвет узла — средний по объектам: этим цветом рисуется коробка на расстоянии
          var cr = 0, cg = 0, cb = 0, cm = 0;
          for (gg2 = 0; gg2 < nd.groups.length; gg2++) {
            var members = nd.groups[gg2].members;
            for (var me = 0; me < members.length; me++) {
              var col = objects[members[me]].color || [0.8, 0.8, 0.8];
              cr += col[0]; cg += col[1]; cb += col[2]; cm += 1;
            }
          }
          if (cm > 0) nd.color = [cr / cm, cg / cm, cb / cm];
        }
        // вид узла
        if (nd.childCount > 0 && nd.progCount > 0) nd.type = T_MIX;
        else if (nd.childCount > 0) nd.type = T_NODES;
        else if (nd.progCount > 0) nd.type = T_OBJS;
        else nd.type = T_EMPTY;
        nd.dyn = dynHere;
      }

      // ---- статичные и динамические ветки -------------------------------------
      // Узел динамический, если в его ПОДДЕРЕВЕ есть хоть одно динамичное тело.
      // Всё остальное — статика: её коробки и содержимое по договору не меняются,
      // и её не надо ни обходить, ни обновлять. Дети в этом дереве всегда идут
      // после родителя (обход в ширину), поэтому один обратный проход поднимает
      // признак до корня.
      for (i = nodes.length - 1; i >= 0; i--) {
        var dn = nodes[i];
        var dy = dn.dyn ? 1 : 0;
        for (var cj = 0; !dy && cj < dn.childCount; cj++) {
          if (nodes[dn.childBase + cj].dyn) dy = 1;
        }
        dn.dyn = dy;
      }
      var dynNodes = 0;
      for (i = 0; i < nodes.length; i++) if (nodes[i].dyn) dynNodes += 1;
      var dynBodies = 0;
      for (i = 0; i < n; i++) if (objects[i].dynamic !== 0 && !isHidden(objects[i])) dynBodies += 1;

      // Состояние ветвей объявляет движок: ветвь с активными (dynamic) телами
      // в поддереве — active, остальные запекаются (frozen). Дальше сцену можно
      // явно замораживать/размораживать (renderer.freezeBranch/unfreezeBranch).
      for (i = 0; i < nodes.length; i++) {
        nodes[i].flags = nodes[i].dyn ? NF_ACTIVE : NF_FROZEN;
      }

      // ---- система координат сцены: начало — центр корневой коробки ----
      // Все начала узлов хранятся относительно него, и камера приходит сюда же
      // (js/scene/pack.js → GE.writeFrame): луч и коробки живут в одном масштабе чисел.
      var r0 = nodes[0];
      var origin = [
        (r0.mn[0] + r0.mx[0]) * 0.5,
        (r0.mn[1] + r0.mx[1]) * 0.5,
        (r0.mn[2] + r0.mx[2]) * 0.5
      ];

      // ---- укладка в плоские массивы ----
      var count = nodes.length;
      var minMax = new Float32Array(count * 8);
      var aux = new Uint32Array(count * 8);
      var orgs = new Float32Array(count * 3);
      var depthMax = 0;
      var kinds = [0, 0, 0, 0];
      // заполнение по уровням: узлов на уровне против 8^уровень (16 777 216 на восьмом)
      var levelNodes = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      var levelObjs = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (i = 0; i < count; i++) {
        var d2 = nodes[i];
        var o2 = i * 8;
        var ox = d2.mn[0] - origin[0];
        var oy = d2.mn[1] - origin[1];
        var oz = d2.mn[2] - origin[2];
        orgs[i * 3] = ox; orgs[i * 3 + 1] = oy; orgs[i * 3 + 2] = oz;
        minMax[o2] = ox; minMax[o2 + 1] = oy; minMax[o2 + 2] = oz;
        minMax[o2 + 3] = d2.depth;
        // размер коробки: min локально всегда 0, поэтому размер и есть вторая граница
        minMax[o2 + 4] = d2.mx[0] - d2.mn[0];
        minMax[o2 + 5] = d2.mx[1] - d2.mn[1];
        minMax[o2 + 6] = d2.mx[2] - d2.mn[2];
        minMax[o2 + 7] = d2.type;
        aux[o2] = d2.childBase; aux[o2 + 1] = d2.childCount;
        aux[o2 + 2] = d2.progBase; aux[o2 + 3] = d2.progCount;
        aux[o2 + 4] = d2.objBase; aux[o2 + 5] = d2.objCount;
        // .z — цвет узла, .w — флаги ветви (NF_ACTIVE/NF_FROZEN/NF_DEAD):
        // шейдер проверяет DEAD (бит 2) и пропускает ветвь с поддеревом
        aux[o2 + 6] = packColor(d2.color); aux[o2 + 7] = d2.flags >>> 0;
        if (d2.depth > depthMax) depthMax = d2.depth;
        var lv = Math.min(MAX_DEPTH, d2.depth | 0);
        levelNodes[lv] += 1;
        levelObjs[lv] += d2.groups.length;
        kinds[d2.type] += 1;
      }

      // таблица уровней: сколько узлов на уровне
      var levels = [];
      for (var lvI = 0; lvI <= MAX_DEPTH; lvI++) {
        var cap = Math.pow(LEVEL, lvI);
        levels.push({
          depth: lvI,
          capacity: cap,
          nodes: levelNodes[lvI],
          objs: levelObjs[lvI],
          fill: levelNodes[lvI] / cap
        });
      }
      // занятые листья: узлы, в которых есть объекты. Именно это число решает,
      // какой тир брать (шкала — js/gfx/v2/scale.js).
      var leavesUsed = 0;
      for (i = 0; i < count; i++) if (nodes[i].groups.length > 0) leavesUsed += 1;

      return {
        count: count,
        origin: origin,
        minMax: minMax,
        aux: aux,
        // прямых сеток в дереве больше нет: модель живёт одним кубом в программе узла
        objs: new Uint32Array(0),
        orgs: orgs,
        objNode: objNode,
        objGroup: objGroup,
        nodes: nodes,
        // группы булевых операций с общей коробкой (mn/mx) — по ним js/scene/screen.js
        // считает экранные данные: группа считается одним объектом
        groups: groups,
        csg: new Uint32Array(csg),
        csgInstr: csg.length / 2,
        stats: {
          groups: groups.length,
          nodes: count,
          depth: depthMax,
          mirrorDepth: 0,
          kinds: kinds,
          collapses: collapses,
          levels: levels,
          leaves: LEAVES,
          leavesUsed: leavesUsed,
          level: LEVEL,
          steps: LEVEL * LEVEL,
          fill: count / LEAVES,             // n / L^L — то, что видно на экране
          // стоимость кадра в этих единицах (js/scene/cost.js) и сколько тяжёлых
          // групп получили свой узел
          cost: costs ? costs.total : 0,
          heavy: kidsHeavy,
          // сколько тел в сцене помечено динамичными и сколько узлов затронуто
          dynamic: dynBodies,
          dynNodes: dynNodes
        }
      };
    }
  };
})(window.GE = window.GE || {});
