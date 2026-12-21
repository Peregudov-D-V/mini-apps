/* mesh.js — полигональная модель в виде, который понимает шейдер: вершины
   (позиция + нормаль), индексы треугольников и дерево ограничивающих коробок (BVH).
   Строится один раз при загрузке OBJ (js/scene/obj.js) и дальше не пересчитывается:
   ни при повороте, ни при другом размере, ни при повторном появлении на сцене.

   Зачем дерево. Луч в шейдере проверяется против всех треугольников модели, если
   перебирать их подряд: модель на 100 тыс. треугольников — это 100 тыс. проверок на
   каждый пиксель кадра (и на каждый луч к солнцу). Дерево отсекает сразу целые
   пачки: на путь луча остаётся 2–3 десятка проверок.

   Хранение без дублирования. Вершина хранится один раз (позиция + нормаль), а
   треугольник ссылается на неё тремя индексами uint32. Нормаль нужна на вершину,
   поэтому на жёстком стыке (разные нормали у одной точки) позиция дублируется с
   другой нормалью — это неизбежно у любой индексной сетки; зато больше нет трёх
   копий каждой вершины на каждый треугольник, как было в плоском формате.

   Раскладка блока модели (в общем буфере моделей, shaders/data.wgsl → models,
   массив vec4u; смещения ниже — в vec4):
     вершина:     2 vec4 (8 u32) — (x, y, z, 0), (nx, ny, nz, 0)
     треугольник: 1 vec4 (4 u32) — (i0, i1, i2, 0)
     узел BVH:    2 vec4 (8 u32) — (bmin.xyz, left|лист), (bmax.xyz, right|число)
       лист:  в первом .w — 0x80000000 | номер первого треугольника, во втором — их число
       ветвь: в .w — номера левого и правого потомков (левый сразу за родителем)
     Заголовок модели (256 мест по 3 vec4, id 0..254) пишет рендерер при первом
     размещении модели в буфере (js/gfx/renderer.js → modelSlot):
       (vBase, vCount, triBase, triCount), (nodeBase, nodeCount, root, flags),
       (edgeBase, edgeCount, 0, 0). Рёбра — уникальные (общее ребро двух
     треугольников записано один раз): по vec4u на ребро, (i0, i1, 0, 0).

   Модель нормирована: центр габаритов в нуле, длинная сторона = 1. Размер, поворот
   и положение задаёт экземпляр на сцене (примитив типа 2 «с моделью внутри»):
   поэтому одна модель может стоять на сцене сколько угодно раз и крутиться без
   пересборки дерева — луч переводится в систему модели в шейдере. */
(function (GE) {
  'use strict';

  var LEAF = 4;            // треугольников в листе дерева
  var VERT_WORDS = 8;      // вершина: pos vec4 + normal vec4
  var TRI_WORDS = 4;       // треугольник: три индекса + запас
  var NODE_WORDS = 8;      // узел BVH: bmin/left, bmax/right
  var LEAF_BIT = 0x80000000;

  var nextUid = 1;

  // float ↔ u32 биты через один буфер: в общем буфере моделей лежат и числа, и индексы
  var fb = new Float32Array(1);
  var ub = new Uint32Array(fb.buffer);
  function f2u(x) { fb[0] = x; return ub[0]; }

  function norm3(x, y, z) {
    var l = Math.sqrt(x * x + y * y + z * z);
    if (!(l > 1e-20)) return [0, 1, 0];
    return [x / l, y / l, z / l];
  }

  GE.Mesh = {
    LEAF: LEAF,
    VERT_WORDS: VERT_WORDS,
    TRI_WORDS: TRI_WORDS,
    NODE_WORDS: NODE_WORDS,

    // Разобранный OBJ (js/scene/obj.js → GE.Obj.parse) -> ресурс модели.
    // opts: { smooth: true, color: [r,g,b] }  (smooth: false — жёсткие грани)
    fromObj: function (obj, opts) {
      var o = opts || {};
      var smooth = o.smooth !== false;
      var v = obj.v;
      var faces = obj.faces;
      var nTri = (faces.length / 7) | 0;
      if (!nTri) throw new Error('в модели нет граней');
      var nv = (v.length / 3) | 0;

      // ---- габариты и нормировка: центр в ноль, длинная сторона = 1 ----
      var bmin = [Infinity, Infinity, Infinity];
      var bmax = [-Infinity, -Infinity, -Infinity];
      var i, a;
      for (i = 0; i < nv; i++) {
        for (a = 0; a < 3; a++) {
          var q = v[i * 3 + a];
          if (q < bmin[a]) bmin[a] = q;
          if (q > bmax[a]) bmax[a] = q;
        }
      }
      var cx = (bmin[0] + bmax[0]) * 0.5;
      var cy = (bmin[1] + bmax[1]) * 0.5;
      var cz = (bmin[2] + bmax[2]) * 0.5;
      var ext = Math.max(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2]);
      var k = 1 / (ext > 1e-9 ? ext : 1);

      var pos = new Float32Array(nv * 3);
      var nmin = [Infinity, Infinity, Infinity];
      var nmax = [-Infinity, -Infinity, -Infinity];
      for (i = 0; i < nv; i++) {
        for (a = 0; a < 3; a++) {
          var p = (v[i * 3 + a] - (a === 0 ? cx : (a === 1 ? cy : cz))) * k;
          pos[i * 3 + a] = p;
          if (p < nmin[a]) nmin[a] = p;
          if (p > nmax[a]) nmax[a] = p;
        }
      }

      // ---- обмотка наружу: знак объёма меша ----------------------------------
      // Растеризатор отсекает задние грани по нормали грани (векторное произведение
      // в порядке обхода). У разных OBJ обмотка бывает обратной, поэтому вначале
      // проверяем знак суммарного объёма (Σ a·(b×c)): отрицательный — меняем местами
      // два угла каждой грани (вместе с их нормалями), и нормали из обмотки тоже
      // становятся наружу.
      var vol = 0;
      for (i = 0; i < nTri; i++) {
        var vf = i * 7;
        var va = faces[vf], vb = faces[vf + 1], vc = faces[vf + 2];
        var ax2 = pos[va * 3], ay2 = pos[va * 3 + 1], az2 = pos[va * 3 + 2];
        var bx2 = pos[vb * 3], by2 = pos[vb * 3 + 1], bz2 = pos[vb * 3 + 2];
        var cx2 = pos[vc * 3], cy2 = pos[vc * 3 + 1], cz2 = pos[vc * 3 + 2];
        vol += ax2 * (by2 * cz2 - bz2 * cy2) + ay2 * (bz2 * cx2 - bx2 * cz2) +
          az2 * (bx2 * cy2 - by2 * cx2);
      }
      if (vol < 0) {
        for (i = 0; i < nTri; i++) {
          var sf = i * 7;
          var t1 = faces[sf + 1]; faces[sf + 1] = faces[sf + 2]; faces[sf + 2] = t1;
          var n1 = faces[sf + 4]; faces[sf + 4] = faces[sf + 5]; faces[sf + 5] = n1;
        }
      }

      // ---- нормали ----
      // есть в файле (vn) и включено сглаживание — берём их; иначе для гладкой
      // модели считаем средние по площади нормали вершин (как раньше)
      var useFileNormals = smooth && obj.hasNormals && obj.vn.length >= 3;
      var vnrm = null;
      if (smooth && !useFileNormals) {
        vnrm = new Float32Array(nv * 3);
        for (i = 0; i < nTri; i++) {
          var f0 = i * 7;
          var ia = faces[f0], ib = faces[f0 + 1], ic = faces[f0 + 2];
          var ax = pos[ia * 3], ay = pos[ia * 3 + 1], az = pos[ia * 3 + 2];
          var e1x = pos[ib * 3] - ax, e1y = pos[ib * 3 + 1] - ay, e1z = pos[ib * 3 + 2] - az;
          var e2x = pos[ic * 3] - ax, e2y = pos[ic * 3 + 1] - ay, e2z = pos[ic * 3 + 2] - az;
          // векторное произведение — длина пропорциональна площади грани
          var nx = e1y * e2z - e1z * e2y;
          var ny = e1z * e2x - e1x * e2z;
          var nz = e1x * e2y - e1y * e2x;
          vnrm[ia * 3] += nx; vnrm[ia * 3 + 1] += ny; vnrm[ia * 3 + 2] += nz;
          vnrm[ib * 3] += nx; vnrm[ib * 3 + 1] += ny; vnrm[ib * 3 + 2] += nz;
          vnrm[ic * 3] += nx; vnrm[ic * 3 + 1] += ny; vnrm[ic * 3 + 2] += nz;
        }
      }

      // ---- вершины: пара «позиция + нормаль», одинаковые пары склеиваются ----
      var vx = [], vy = [], vz = [], nxA = [], nyA = [], nzA = [];
      var vmap = new Map();
      function addVertex(pi, nx, ny, nz) {
        var qx = Math.round(nx * 1e4), qy = Math.round(ny * 1e4), qz = Math.round(nz * 1e4);
        var key = pi + '|' + qx + ',' + qy + ',' + qz;
        var id = vmap.get(key);
        if (id !== undefined) return id;
        var n = norm3(nx, ny, nz);
        id = vx.length;
        vmap.set(key, id);
        vx.push(pos[pi * 3]); vy.push(pos[pi * 3 + 1]); vz.push(pos[pi * 3 + 2]);
        nxA.push(n[0]); nyA.push(n[1]); nzA.push(n[2]);
        return id;
      }

      var triI = new Uint32Array(nTri * 3);
      var gn = [0, 0, 0];
      for (i = 0; i < nTri; i++) {
        var ff = i * 7;
        var A = faces[ff], B = faces[ff + 1], C = faces[ff + 2];
        var p0x = pos[A * 3], p0y = pos[A * 3 + 1], p0z = pos[A * 3 + 2];
        var q1x = pos[B * 3] - p0x, q1y = pos[B * 3 + 1] - p0y, q1z = pos[B * 3 + 2] - p0z;
        var q2x = pos[C * 3] - p0x, q2y = pos[C * 3 + 1] - p0y, q2z = pos[C * 3 + 2] - p0z;
        gn = norm3(q1y * q2z - q1z * q2y, q1z * q2x - q1x * q2z, q1x * q2y - q1y * q2x);

        var r0 = gn, r1 = gn, r2 = gn;
        if (useFileNormals) {
          var na = faces[ff + 3], nb = faces[ff + 4], nc = faces[ff + 5];
          if (na >= 0 && nb >= 0 && nc >= 0) {
            r0 = norm3(obj.vn[na * 3], obj.vn[na * 3 + 1], obj.vn[na * 3 + 2]);
            r1 = norm3(obj.vn[nb * 3], obj.vn[nb * 3 + 1], obj.vn[nb * 3 + 2]);
            r2 = norm3(obj.vn[nc * 3], obj.vn[nc * 3 + 1], obj.vn[nc * 3 + 2]);
          }
        } else if (vnrm) {
          r0 = norm3(vnrm[A * 3], vnrm[A * 3 + 1], vnrm[A * 3 + 2]);
          r1 = norm3(vnrm[B * 3], vnrm[B * 3 + 1], vnrm[B * 3 + 2]);
          r2 = norm3(vnrm[C * 3], vnrm[C * 3 + 1], vnrm[C * 3 + 2]);
        }
        triI[i * 3] = addVertex(A, r0[0], r0[1], r0[2]);
        triI[i * 3 + 1] = addVertex(B, r1[0], r1[1], r1[2]);
        triI[i * 3 + 2] = addVertex(C, r2[0], r2[1], r2[2]);
      }

      var nVerts = vx.length;
      var vertsData = new Uint32Array(nVerts * VERT_WORDS);
      for (i = 0; i < nVerts; i++) {
        var w = i * VERT_WORDS;
        vertsData[w] = f2u(vx[i]); vertsData[w + 1] = f2u(vy[i]); vertsData[w + 2] = f2u(vz[i]);
        vertsData[w + 4] = f2u(nxA[i]); vertsData[w + 5] = f2u(nyA[i]); vertsData[w + 6] = f2u(nzA[i]);
      }

      // ---- коробки и центры треугольников для BVH ----
      var tmin = new Float32Array(nTri * 3);
      var tmax = new Float32Array(nTri * 3);
      var cen = new Float32Array(nTri * 3);
      for (i = 0; i < nTri; i++) {
        var a0 = triI[i * 3], b0 = triI[i * 3 + 1], c0 = triI[i * 3 + 2];
        for (a = 0; a < 3; a++) {
          var pa = (a === 0 ? vx : (a === 1 ? vy : vz));
          var v0a = pa[a0], v1a = pa[b0], v2a = pa[c0];
          var lo = Math.min(v0a, v1a, v2a), hi = Math.max(v0a, v1a, v2a);
          tmin[i * 3 + a] = lo; tmax[i * 3 + a] = hi;
          cen[i * 3 + a] = (lo + hi) * 0.5;
        }
      }

      // ---- дерево BVH: делим пополам по самой длинной оси центров ----
      var order = new Int32Array(nTri);
      for (i = 0; i < nTri; i++) order[i] = i;
      var nodes = [];            // 8 u32 на узел
      var maxDepth = 0;

      function sortRange(lo, hi, axis) {
        var tmp = [];
        for (var t = lo; t < hi; t++) tmp.push(order[t]);
        tmp.sort(function (p, q) { return cen[p * 3 + axis] - cen[q * 3 + axis]; });
        for (var u = 0; u < tmp.length; u++) order[lo + u] = tmp[u];
      }

      function build(lo, hi, depth) {
        var ni = nodes.length / NODE_WORDS;
        nodes.length += NODE_WORDS;
        nodes[ni * NODE_WORDS + 3] = 0;
        nodes[ni * NODE_WORDS + 7] = 0;

        var mnx = Infinity, mny = Infinity, mnz = Infinity;
        var mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
        for (var t = lo; t < hi; t++) {
          var ti = order[t];
          if (tmin[ti * 3] < mnx) mnx = tmin[ti * 3];
          if (tmin[ti * 3 + 1] < mny) mny = tmin[ti * 3 + 1];
          if (tmin[ti * 3 + 2] < mnz) mnz = tmin[ti * 3 + 2];
          if (tmax[ti * 3] > mxx) mxx = tmax[ti * 3];
          if (tmax[ti * 3 + 1] > mxy) mxy = tmax[ti * 3 + 1];
          if (tmax[ti * 3 + 2] > mxz) mxz = tmax[ti * 3 + 2];
        }
        var o2 = ni * NODE_WORDS;
        nodes[o2] = f2u(mnx); nodes[o2 + 1] = f2u(mny); nodes[o2 + 2] = f2u(mnz);
        nodes[o2 + 4] = f2u(mxx); nodes[o2 + 5] = f2u(mxy); nodes[o2 + 6] = f2u(mxz);

        if (hi - lo <= LEAF) {
          nodes[o2 + 3] = (LEAF_BIT | lo) >>> 0;
          nodes[o2 + 7] = hi - lo;
          if (depth > maxDepth) maxDepth = depth;
          return ni;
        }

        // ось деления — самая длинная по центрам треугольников
        var lx = Infinity, ly = Infinity, lz = Infinity;
        var hx = -Infinity, hy = -Infinity, hz = -Infinity;
        for (t = lo; t < hi; t++) {
          var ci = order[t] * 3;
          if (cen[ci] < lx) lx = cen[ci];
          if (cen[ci] > hx) hx = cen[ci];
          if (cen[ci + 1] < ly) ly = cen[ci + 1];
          if (cen[ci + 1] > hy) hy = cen[ci + 1];
          if (cen[ci + 2] < lz) lz = cen[ci + 2];
          if (cen[ci + 2] > hz) hz = cen[ci + 2];
        }
        var ex = hx - lx, ey = hy - ly, ez = hz - lz;
        if (ex <= 0 && ey <= 0 && ez <= 0) {
          // все центры совпали (вырожденная пачка) — дальше не делим
          nodes[o2 + 3] = (LEAF_BIT | lo) >>> 0;
          nodes[o2 + 7] = hi - lo;
          if (depth > maxDepth) maxDepth = depth;
          return ni;
        }
        var axis = (ex >= ey && ex >= ez) ? 0 : (ey >= ez ? 1 : 2);
        sortRange(lo, hi, axis);
        var mid = (lo + hi) >> 1;
        var left = build(lo, mid, depth + 1);
        var right = build(mid, hi, depth + 1);
        nodes[o2 + 3] = left >>> 0;
        nodes[o2 + 7] = right >>> 0;
        return ni;
      }

      build(0, nTri, 1);

      // треугольники в порядке обхода дерева: лист ссылается на них подряд
      var trisData = new Uint32Array(nTri * TRI_WORDS);
      for (i = 0; i < nTri; i++) {
        var src = order[i] * 3;
        var dst = i * TRI_WORDS;
        trisData[dst] = triI[src];
        trisData[dst + 1] = triI[src + 1];
        trisData[dst + 2] = triI[src + 2];
        trisData[dst + 3] = 0;
      }

      // ---- уникальные рёбра: по паре позиций вершин (js/gfx/renderer.js → растеризатор) ----
      // Растеризатор рисует рёбра моделей линиями: общее ребро двух треугольников
      // встречается дважды, и без склейки линия рисуется поверх самой себя. Ключ —
      // пара округлённых позиций (жёсткие швы с разными нормалями склеиваются),
      // в буфер ложатся индексы первой встречи.
      var emap = new Map();
      var eList = [];
      function pkey(v) {
        return Math.round(vx[v] * 1e4) + ',' + Math.round(vy[v] * 1e4) + ',' + Math.round(vz[v] * 1e4);
      }
      function addEdge(p, q) {
        if (p === q) return;
        var kp = pkey(p), kq = pkey(q);
        if (kp === kq) return;                 // вырожденное ребро нулевой длины
        var key = kp < kq ? kp + '#' + kq : kq + '#' + kp;
        if (emap.has(key)) return;
        emap.set(key, 1);
        eList.push(p, q);
      }
      for (i = 0; i < nTri; i++) {
        var ea = triI[i * 3], eb = triI[i * 3 + 1], ec = triI[i * 3 + 2];
        addEdge(ea, eb); addEdge(eb, ec); addEdge(ec, ea);
      }
      var eCount = eList.length / 2;
      // одно ребро = один vec4u: (i0, i1, 0, 0) — адрес в models[edgeBase + e]
      var edgesData = new Uint32Array(eCount * 4);
      for (i = 0; i < eCount; i++) {
        edgesData[i * 4] = eList[i * 2];
        edgesData[i * 4 + 1] = eList[i * 2 + 1];
      }

      var nodesData = new Uint32Array(nodes.length);
      for (i = 0; i < nodes.length; i++) nodesData[i] = nodes[i] >>> 0;

      var bytes = (vertsData.length + trisData.length + nodesData.length + edgesData.length) * 4;
      return {
        uid: nextUid++,
        verts: nVerts,
        tris: nTri,
        nodes: nodesData.length / NODE_WORDS,
        edges: eCount,
        depth: maxDepth,
        bytes: bytes,
        bboxMin: nmin,
        bboxMax: nmax,
        vertsData: vertsData,
        trisData: trisData,
        nodesData: nodesData,
        edgesData: edgesData,
        color: GE.Obj.colorOf(obj, o.color)
      };
    },

    // Загрузка одной или нескольких моделей: GE.Mesh.load(['3d_objects/model.obj'], {smooth:true})
    // Готовая модель запоминается по адресу файла: сколько бы раз она ни стояла на
    // сцене и сколько бы сцен её ни показывали, файл читается и BVH строится один раз.
    // Модель нормирована (длинная сторона = 1), размер задаёт экземпляр на сцене.
    load: function (urls, opts) {
      var list = [].concat(urls || []);
      var o = opts || {};
      var jobs = [];
      for (var i = 0; i < list.length; i++) {
        jobs.push(loadOne(list[i], o));
      }
      return Promise.all(jobs);
    }
  };

  var cache = {};

  function loadOne(url, opts) {
    var key = url + '|' + (opts.smooth === false ? 'flat' : 'smooth');
    if (cache[key]) return cache[key];
    var job = GE.Obj.load(url).then(function (obj) {
      return GE.Mesh.fromObj(obj, opts);
    });
    // неудачу не запоминаем: следующий заход попробует ещё раз
    job.catch(function () { delete cache[key]; });
    cache[key] = job;
    return job;
  }
})(window.GE = window.GE || {});
