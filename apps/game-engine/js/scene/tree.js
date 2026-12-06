/* tree.js — дерево коробок (AABB) для отсева лучей: строит процессор.
   Шейдер только ходит по готовому дереву (shaders/primitives.wgsl → traceScene).

   Зачем дерево. Пока у сцены была одна коробка на тело, луч всё равно перебирал все
   тела: коробка делала лист дешёвым, но не убирал сам перебор. Здесь появляются
   промежуточные узлы — коробка в коробке, — и луч идёт только туда, куда попал.

   Устройство:
     * корень (узел 0) — вся сцена;
     * восемь уровней деления: каждый узел делится на 8 октантов, в теории 8^8 =
       16 777 216 листьев. Делится только то, где что-то есть: пустых узлов в дереве
       нет вовсе (вид 0 — пустая коробка — не создаётся);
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

   Сетка (полигональная модель). У неё уже есть своё дерево коробок (js/scene/mesh.js),
   глубина ~10. Модель спускается вниз по общему дереву на столько узлов, сколько
   вложений у её собственного: узлы BVH становятся узлами общего дерева, а в листьях
   лежит «сетка с номером узла BVH». Все они считаются от начала ОДНОЙ коробки —
   корня зеркала, — поэтому в паре «сетка + узел BVH» третьим числом лежит номер
   узла-начала: по нему шейдер переводит луч в систему координат модели.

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

  var MAX_DEPTH = 8;        // уровней деления ниже корня: 8^8 листьев в теории
  var LEAVES = 16777216;    // 8^8 — теоретический предел дерева, знаменатель заполнения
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
    } else if (k === 'mesh') {
      var res = obj.mesh;
      if (!res || !res.bboxMin || !res.bboxMax) return { mn: [0, 0, 0], mx: [0, 0, 0], inf: true };
      // модель: поворот, равномерный масштаб и сдвиг — как в meshLeaf шейдера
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
  GE.Tree = {
    MAX_DEPTH: MAX_DEPTH,
    LEAVES: LEAVES,
    boxOf: boxOf,

    build: function (objects) {
      var n = objects.length;
      var lim = GE.Limits || (GE.limitsFor ? GE.limitsFor(null) : { nodes: 60000, objs: 60000 });
      var MAX_NODES = lim.nodes;
      var MAX_OBJS = lim.objs;

      // ---- id → индекс, и кто на кого ссылается ----
      var byId = {};
      for (var i = 0; i < n; i++) {
        var id = objects[i].id != null ? objects[i].id : 'obj' + i;
        byId[id] = i;
      }
      var refBy = {};
      for (i = 0; i < n; i++) {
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
      for (i = 0; i < n; i++) boxes[i] = boxOf(objects[i]);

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
        var top = i, guard = 0;
        while (refBy[top] != null && guard < 64) { top = refBy[top]; guard += 1; }
        var grp = groupOf[top];
        if (!grp) {
          grp = { root: top, members: [], mn: [Infinity, Infinity, Infinity],
            mx: [-Infinity, -Infinity, -Infinity], inf: false };
          groupOf[top] = grp;
          groups.push(grp);
        }
        grp.members.push(i);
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
      function addNode(mn, mx, depth) {
        nodes.push({
          mn: mn, mx: mx, depth: depth,
          childBase: 0, childCount: 0,
          groups: [], objs: [],
          progBase: 0, progCount: 0,
          objBase: 0, objCount: 0,
          color: [0.8, 0.8, 0.8], type: T_EMPTY,
          cost: 0
        });
        return nodes.length - 1;
      }

      // корень: объединение всех коробок сцены
      var rmn = [Infinity, Infinity, Infinity];
      var rmx = [-Infinity, -Infinity, -Infinity];
      var rootInf = n === 0;
      for (i = 0; i < n; i++) {
        var bb = boxes[i];
        if (bb.inf) { rootInf = true; continue; }
        for (a = 0; a < 3; a++) {
          if (bb.mn[a] < rmn[a]) rmn[a] = bb.mn[a];
          if (bb.mx[a] > rmx[a]) rmx[a] = bb.mx[a];
        }
      }
      if (rootInf) {
        // бесконечная плоскость в сцене: корень ничего не отсекает (1e6 — заведомо
        // больше любой сцены, но без риска переполнения в тесте плиток)
        rmn = [-1e6, -1e6, -1e6];
        rmx = [1e6, 1e6, 1e6];
      }

      var rootIdx = addNode(rmn, rmx, 0);
      var queue = [{ node: rootIdx, groups: groups }];
      var mirrorMaxDepth = 0;
      var collapses = 0;      // сколько узлов не создано: содержимое переехало в родителя
      var kidsHeavy = 0;      // сколько тяжёлых групп увезли в свой узел

      // Плоскость деления узла — медиана ЦЕНТРОВ коробок, а не середина коробки узла:
      // у геометрического центра октанты в реальной сцене часто пустые (вся мебель
      // в одном углу), и дерево вырождается в корень. По медиане на каждую сторону
      // приходится ровно половина объектов, глубина растёт как log₈.
      function splitsOf(grps, node) {
        var s = [0, 0, 0];
        for (var a2 = 0; a2 < 3; a2++) {
          var vals = [];
          for (var q = 0; q < grps.length; q++) {
            vals.push((grps[q].mn[a2] + grps[q].mx[a2]) * 0.5);
          }
          vals.sort(function (x, y) { return x - y; });
          var mid = vals.length ? vals[vals.length >> 1] : (node.mn[a2] + node.mx[a2]) * 0.5;
          // плоскость всегда внутри коробки узла, иначе ребёнок получится вывернутым
          var lo = node.mn[a2] + (node.mx[a2] - node.mn[a2]) * 0.001;
          var hi = node.mx[a2] - (node.mx[a2] - node.mn[a2]) * 0.001;
          s[a2] = Math.max(lo, Math.min(hi, mid));
        }
        return s;
      }

      // октант по ЦЕНТРУ объекта: всегда 0…7 (перекрытие соседей допустимо)
      function centerOctant(grp, s) {
        var bit = 0;
        for (var a2 = 0; a2 < 3; a2++) {
          if ((grp.mn[a2] + grp.mx[a2]) * 0.5 >= s[a2]) bit |= (1 << a2);
        }
        return bit;
      }

      // коробка ребёнка = коробка октанта, расправленная до своих объектов:
      // луч, попавший в тело, обязательно попадёт и в коробку его узла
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

      function octantBox(node, s, oct) {
        var mn = [], mx = [];
        for (var a2 = 0; a2 < 3; a2++) {
          if (oct & (1 << a2)) { mn.push(s[a2]); mx.push(node.mx[a2]); }
          else { mn.push(node.mn[a2]); mx.push(s[a2]); }
        }
        return { mn: mn, mx: mx };
      }

      // мир вокруг коробки узла BVH: так модель попадает в общее дерево
      function bvhBoxWorld(meshObj, bvh) {
        var res = meshObj.mesh;
        var d = res.data;
        var o = bvh * 8;
        var scl = meshObj.scale || 1;
        var bx = meshObj.X || [1, 0, 0], by = meshObj.Y || [0, 1, 0], bz = meshObj.Z || [0, 0, 1];
        var lmn = [d[o], d[o + 1], d[o + 2]];
        var lmx = [d[o + 4], d[o + 5], d[o + 6]];
        var cm = [(lmn[0] + lmx[0]) * 0.5, (lmn[1] + lmx[1]) * 0.5, (lmn[2] + lmx[2]) * 0.5];
        var hm = [(lmx[0] - lmn[0]) * 0.5 * scl, (lmx[1] - lmn[1]) * 0.5 * scl,
          (lmx[2] - lmn[2]) * 0.5 * scl];
        var h = absHalf(bx, by, bz, hm[0], hm[1], hm[2], [0, 0, 0]);
        var px = meshObj.x || 0, py = meshObj.y || 0, pz = meshObj.z || 0;
        var c = [
          px + (bx[0] * cm[0] + by[0] * cm[1] + bz[0] * cm[2]) * scl,
          py + (bx[1] * cm[0] + by[1] * cm[1] + bz[1] * cm[2]) * scl,
          pz + (bx[2] * cm[0] + by[2] * cm[1] + bz[2] * cm[2]) * scl
        ];
        return {
          mn: [c[0] - h[0] - BOX_PAD, c[1] - h[1] - BOX_PAD, c[2] - h[2] - BOX_PAD],
          mx: [c[0] + h[0] + BOX_PAD, c[1] + h[1] + BOX_PAD, c[2] + h[2] + BOX_PAD]
        };
      }

      // сетку кладём деревом: узел BVH = узел общего дерева.
      // rootNode — узел-начало координат всей модели: геометрия примитива считается
      // от него, поэтому он же записывается в пару «сетка + узел BVH».
      function fillMirror(idx, meshObj, primIndex, bvh, depth, rootNode) {
        var node = nodes[idx];
        var res = meshObj.mesh;
        var d = res.data;
        var left = d[bvh * 8 + 3];
        if (depth > mirrorMaxDepth) mirrorMaxDepth = depth;
        if (left < 0 || nodes.length + 2 > MAX_NODES) {
          // лист BVH (треугольники) — здесь и лежит «сетка с номером узла»
          node.objs.push([primIndex, bvh, rootNode]);
          node.type = T_OBJS;
          return;
        }
        var right = d[bvh * 8 + 7] | 0;
        var base = nodes.length;
        var bl = bvhBoxWorld(meshObj, bvh + 1);
        var br = bvhBoxWorld(meshObj, right);
        addNode(bl.mn, bl.mx, depth + 1);
        addNode(br.mn, br.mx, depth + 1);
        node.childBase = base;
        node.childCount = 2;
        node.type = T_NODES;
        fillMirror(base, meshObj, primIndex, bvh + 1, depth + 1, rootNode);
        fillMirror(base + 1, meshObj, primIndex, right, depth + 1, rootNode);
      }

      // можно ли спускать объект деревом BVH: только одиночную сетку вне CSG
      function mirrorable(grp) {
        if (grp.members.length !== 1) return null;
        var obj = objects[grp.members[0]];
        if (obj.kind !== 'mesh' || !obj.mesh || !obj.mesh.data) return null;
        var idx = grp.members[0];
        if ((obj.ops && obj.ops.length) || refBy[idx] != null) return null;
        return obj;
      }

      // ---- обход в ширину: узлы делятся на октанты ----
      // Объект идёт в тот октант, где его ЦЕНТР, а коробка октанта расширяется
      // до его коробки. Иначе крупное тело (или тело на стыке) застряло бы у корня:
      // в сцене из десятка крупных тел все они «не влезают» ни в один октант, и дерево
      // вырождается в одну коробку. С расширением коробка узла всегда накрывает
      // своё содержимое, а перекрытие соседей — обычное дело для BVH.
      //
      // Очередь читается указателем, а не shift(): у 45 тыс. узлов сдвиг массива
      // каждый раз — это квадратичная работа (сборка разбросанной сцены с 3.8 с).
      var head = 0;
      while (head < queue.length) {
        var task = queue[head];
        head += 1;
        var node = nodes[task.node];
        var rest = [];
        var buckets = {};
        var mirrors = [];
        var heavy = [];
        var grps = task.groups;

        // цена этого узла — сумма цен его групп (каждая группа живёт ровно в одном узле)
        var nodeCost = 0;
        for (var gci = 0; gci < grps.length; gci++) nodeCost += grps[gci].cost || 0;
        node.cost = nodeCost;

        // один объект в узле — дальше делить незачем (иначе цепочка из 8 узлов, каждый
        // вокруг одного и того же тела)
        var single = grps.length === 1 ? mirrorable(grps[0]) : null;
        if (grps.length <= 1 && !single) { node.groups = grps; continue; }
        // Дешёвое поддерево тоже оставляем как есть: лишний узел — это лишний шаг
        // обхода для КАЖДОГО луча, а промах по нему и так стоит одного теста коробки.
        if (!single && nodeCost <= costStop) { node.groups = grps; continue; }

        var s = splitsOf(grps, node);
        if (!single) {
          for (var g = 0; g < grps.length; g++) {
            var grp = grps[g];
            if (node.depth >= MAX_DEPTH || grp.inf) { rest.push(grp); continue; }
            var meshObj = mirrorable(grp);
            if (meshObj) { mirrors.push({ grp: grp, obj: meshObj }); continue; }
            // Тяжёлое тело уносим в свой узел: его коробка обтягивает ТОЛЬКО его,
            // и лучи, идущие мимо, не платят за его программу (у булевых операций
            // это интерпретатор интервалов, у сетки — обход треугольников).
            if (grp.cost >= costHeavy) { heavy.push(grp); continue; }
            var oct = centerOctant(grp, s);
            (buckets[oct] || (buckets[oct] = [])).push(grp);
          }
        } else {
          mirrors.push({ grp: grps[0], obj: single });
        }

        var keys = Object.keys(buckets).map(Number).sort(function (x, y) { return x - y; });
        var room = MAX_NODES - nodes.length;
        if (keys.length + heavy.length + mirrors.length > room) {
          // места нет: остальное остаётся в этом же узле (правильность важнее глубины)
          for (var kk = 0; kk < keys.length; kk++) {
            var lost = buckets[keys[kk]];
            for (var q = 0; q < lost.length; q++) rest.push(lost[q]);
          }
          keys = [];
          for (var hq = 0; hq < heavy.length; hq++) rest.push(heavy[hq]);
          heavy = [];
          for (var mm = 0; mm < mirrors.length; mm++) {
            rest.push(mirrors[mm].grp);
            mirrors[mm].skip = true;
          }
        }

        // Пустых узлов не бывает, а узел с ЕДИНСТВЕННЫМ ребёнком не нужен: его коробка
        // просто становится коробкой этого ребёнка, и деление продолжается в нём же.
        // Так путь к одинокому телу — одна коробка, а не лестница из восьми.
        if (rest.length === 0 && keys.length + heavy.length + mirrors.length === 1) {
          collapses += 1;
          if (keys.length === 1) {
            var only = buckets[keys[0]];
            var cbox = growToGroups(octantBox(node, s, keys[0]), only);
            node.mn = cbox.mn;
            node.mx = cbox.mx;
            node.depth += 1;          // уровень пройден: он не пустой
            queue.push({ node: task.node, groups: only });
            continue;
          }
          if (heavy.length === 1) {
            // единственный ребёнок — тяжёлая группа: узел становится её коробкой
            var honly = heavy[0];
            node.mn = honly.mn.slice();
            node.mx = honly.mx.slice();
            node.depth += 1;
            node.groups = [honly];
            continue;
          }
          // единственный ребёнок — сетка: спускаемся своим деревом BVH прямо в этом узле
          var broot = bvhBoxWorld(mirrors[0].obj, 0);
          node.mn = broot.mn;
          node.mx = broot.mx;
          fillMirror(task.node, mirrors[0].obj, mirrors[0].grp.members[0], 0, node.depth,
            task.node);
          continue;
        }

        var base = nodes.length;
        var kidCount = 0;
        for (var k = 0; k < keys.length; k++) {
          var ob = octantBox(node, s, keys[k]);
          var cb = growToGroups(ob, buckets[keys[k]]);
          addNode(cb.mn, cb.mx, node.depth + 1);
          kidCount += 1;
        }
        // тяжёлые группы — по своему узлу каждой; они листья: внутри одной группы
        // делить нечего (коробка группы уже обтягивает всё, что в ней есть)
        for (var hh = 0; hh < heavy.length; hh++) {
          var hg = heavy[hh];
          var hidx = addNode(hg.mn.slice(), hg.mx.slice(), node.depth + 1);
          nodes[hidx].groups = [hg];
          nodes[hidx].cost = hg.cost;
          kidsHeavy += 1;
          kidCount += 1;
        }
        // корни зеркал сеток идут сразу за октантами — дети узла остаются подряд
        var mirrorRoots = [];
        for (var m2 = 0; m2 < mirrors.length; m2++) {
          if (mirrors[m2].skip) continue;
          var rig = addNode(mirrors[m2].grp.mn.slice(), mirrors[m2].grp.mx.slice(), node.depth + 1);
          mirrorRoots.push({ idx: rig, grp: mirrors[m2].grp, obj: mirrors[m2].obj });
          kidCount += 1;
        }
        if (kidCount > 0) {
          node.childBase = base;
          node.childCount = kidCount;
        }
        for (k = 0; k < keys.length; k++) {
          queue.push({ node: base + k, groups: buckets[keys[k]] });
        }
        // зеркала строятся сразу: их поддеревья уходят в конец списка узлов
        for (var mr = 0; mr < mirrorRoots.length; mr++) {
          var item = mirrorRoots[mr];
          fillMirror(item.idx, item.obj, item.grp.members[0], 0, node.depth + 1, item.idx);
        }

        node.groups = rest;
      }

      // ---- программы узлов + цвет + в каком узле живёт объект ----
      var objNode = new Int32Array(n);
      for (i = 0; i < n; i++) objNode[i] = -1;

      var csg = [];
      var objPairs = [];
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
        if (nd.objs.length) {
          nd.objBase = objPairs.length / 4;
          for (var oo = 0; oo < nd.objs.length && objPairs.length / 4 < MAX_OBJS; oo++) {
            var ent = nd.objs[oo];
            objPairs.push(ent[0], ent[1], ent[2], 0);
            if (ent[0] >= 0 && ent[0] < n) {
              objNode[ent[0]] = ent[2];
              if (objects[ent[0]].dynamic !== 0) dynHere = 1;
            }
          }
          nd.objCount = objPairs.length / 4 - nd.objBase;   // сколько реально поместилось
          var mc = objects[nd.objs[0][0]].color;
          if (mc) nd.color = mc;
        }
        // вид узла
        if (nd.childCount > 0 && (nd.progCount > 0 || nd.objCount > 0)) nd.type = T_MIX;
        else if (nd.childCount > 0) nd.type = T_NODES;
        else if (nd.progCount > 0 || nd.objCount > 0) nd.type = T_OBJS;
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
      for (i = 0; i < n; i++) if (objects[i].dynamic !== 0) dynBodies += 1;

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
        // .z — цвет узла, .w — динамическая ветка (шейдер пока не читает: место под
        // частичное обновление дерева на процессоре)
        aux[o2 + 6] = packColor(d2.color); aux[o2 + 7] = d2.dyn ? 1 : 0;
        if (d2.depth > depthMax) depthMax = d2.depth;
        var lv = Math.min(MAX_DEPTH, d2.depth | 0);
        levelNodes[lv] += 1;
        levelObjs[lv] += d2.groups.length + d2.objCount;
        kinds[d2.type] += 1;
      }

      // таблица уровней: сколько узлов из скольких возможных (8^уровень)
      var levels = [];
      for (var L = 0; L <= MAX_DEPTH; L++) {
        var cap = Math.pow(8, L);
        levels.push({
          depth: L,
          capacity: cap,
          nodes: levelNodes[L],
          objs: levelObjs[L],
          fill: levelNodes[L] / cap          // 0…1: доля занятых мест этого уровня
        });
      }

      return {
        count: count,
        origin: origin,
        minMax: minMax,
        aux: aux,
        objs: new Uint32Array(objPairs.slice(0, MAX_OBJS * 4)),
        orgs: orgs,
        objNode: objNode,
        csg: new Uint32Array(csg),
        csgInstr: csg.length / 2,
        stats: {
          groups: groups.length,
          nodes: count,
          depth: depthMax,
          mirrorDepth: mirrorMaxDepth,
          kinds: kinds,
          collapses: collapses,
          levels: levels,
          leaves: LEAVES,
          fill: count / LEAVES,             // n / 16 777 216 — то, что видно на экране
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
