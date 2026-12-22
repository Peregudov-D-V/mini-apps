/* screen.js — экранные данные объектов, посчитанные на процессоре.

   Зачем. Луч в шейдере сам отсекает коробки дерева, но процессору тоже нужно
   знать про объект: попадает ли он в зону видимости, на каком он расстоянии
   (ближайшая грань коробки) и какую долю экрана занимают его коробка и описанная
   сфера. Эти числа нужны для сортировки по глубине (объект с тем же центром, но
   крупнее, стоит ближе), для будущих проходов и LOD, а также для оценки того,
   сколько объектов вообще имеет смысл держать в сцене.

   Что хранится (по индексу объекта в scene.objects):
     renderer.screenBox   Float32Array(6·n)  — коробка объекта в мире: min.xyz, max.xyz
     renderer.screenFlags Uint8Array(n)      — биты:
       1  объект сейчас в зоне видимости (прошёл проверку пирамиды)
       2  самостоятельный объект (корень, считается в итогах граней)
       4  невидимый (тип 1: гранями не рисуется, но в данных есть)
       8  часть булевой операции (ссылка): данные скопированы с её корня
       16 коробка бесконечная (плоскость без радиуса): отсекать нельзя
     renderer.screenObj   Float32Array(8·n) — запись на объект:
       0 расстояние до ближайшей грани коробки (м; отрицательное — камера внутри)
       1..4 экранный прямоугольник коробки x0, y0, x1, y1 (пиксели, обрезан экраном)
       5 площадь прямоугольника на экране (пиксели²)
       6 площадь описанной сферы на экране (пиксели², пересечение с экраном)
       7 радиус описанной сферы на экране (пиксели)

   Булевы операции. У группы (корень + всё, на что он ссылается) своя общая
   коробка — объединение коробок участников. Видимость/расстояние/площадь
   считаются один раз по этой коробке и записываются и корню, и всем участникам
   (у них стоит бит «часть»), а в итогах группа считается одним объектом:
   иначе «сфера минус цилиндр» считалась бы дважды и с неправильной коробкой.

   Невидимые (тип 1) в дерево и проход граней не входят, но их коробка тоже
   считается и попадает в запись — с битом «невидимый», отдельно от итогов.

   Узел дерева. Его коробка уже лежит в структуре узла (minMax: начало и размер),
   и её можно проверить той же функцией GE.Screen.testBox без хранения лишних
   массивов на каждый узел: при миллионах узлов отдельная запись на узел стоила бы
   десятки мегабайт ради данных, которые шейдер не читает. Для объектов коробки
   в дереве нет отдельно (у CSG — общая), поэтому запись на объект нужна.

   Память: GE.Screen.memory(renderer) отдаёт занятое сейчас и потолки устройства
   (примитив 128 Б, узел дерева 64 Б, инструкция CSG 8 Б, запись объекта здесь
   57 Б вместе с коробкой и флагами). */
(function (GE) {
  'use strict';

  var STRIDE = 8;
  var F_VISIBLE = 1;
  var F_ENTITY = 2;
  var F_HIDDEN = 4;
  var F_PART = 8;
  var F_INF = 16;
  var NEAR = 1e-4;

  // рабочие углы: один буфер на все вызовы (обновление идёт в один поток)
  var corner = new Float64Array(8 * 3);
  var projX = new Float64Array(24);
  var projY = new Float64Array(24);

  // без аллокаций: одна рабочая таблица точек разбиения на все вызовы
  var bp = new Float64Array(16);

  function arcPrim(r, x) {
    var q = r * r - x * x;
    if (q < 0) q = 0;
    var z = x / r;
    if (z < -1) z = -1; else if (z > 1) z = 1;
    return 0.5 * (x * Math.sqrt(q) + r * r * Math.asin(z));
  }

  // пересечение круга (cx, cy, r) с прямоугольником [x0, x1] × [y0, y1].
  // Точная площадь: интегрируем высоту круга по полосам, где верх/низ меняются
  // между границей прямоугольника и дугой (первообразная от sqrt(r² − x²)).
  function circleRectArea(cx, cy, r, x0, y0, x1, y1) {
    if (!(r > 0)) return 0;
    if (cx + r <= x0 || cx - r >= x1 || cy + r <= y0 || cy - r >= y1) return 0;
    if (cx - r >= x0 && cx + r <= x1 && cy - r >= y0 && cy + r <= y1) {
      return Math.PI * r * r;
    }
    var a = x0 - cx, b = x1 - cx, c = y0 - cy, d = y1 - cy;
    if (c < -r) c = -r;
    if (d > r) d = r;
    if (c >= d) return 0;
    if (a < -r) a = -r;
    if (b > r) b = r;
    if (a >= b) return 0;

    // точки, где дуга достигает y = c или y = d
    var m = 0;
    bp[m++] = a; bp[m++] = b;
    var t, s;
    t = r * r - c * c;
    if (t > 0) {
      s = Math.sqrt(t);
      if (s > a && s < b) bp[m++] = s;
      if (-s > a && -s < b) bp[m++] = -s;
    }
    t = r * r - d * d;
    if (t > 0) {
      s = Math.sqrt(t);
      if (s > a && s < b) bp[m++] = s;
      if (-s > a && -s < b) bp[m++] = -s;
    }
    // сортировка вставкой: точек не больше шести
    var i, j, key;
    for (i = 1; i < m; i++) {
      key = bp[i];
      j = i - 1;
      while (j >= 0 && bp[j] > key) { bp[j + 1] = bp[j]; j -= 1; }
      bp[j + 1] = key;
    }
    var area = 0;
    for (i = 0; i + 1 < m; i++) {
      var u = bp[i], v = bp[i + 1];
      if (v - u < 1e-9) continue;
      var mid = (u + v) * 0.5;
      var sm = Math.sqrt(Math.max(0, r * r - mid * mid));
      var topS = sm <= d;          // верх — дуга, иначе горизонталь d
      var botS = -sm >= c;         // низ — дуга, иначе горизонталь c
      if (!topS && !botS) {
        area += (d - c) * (v - u);
      } else if (topS && botS) {
        area += 2 * (arcPrim(r, v) - arcPrim(r, u));
      } else {
        var seg = arcPrim(r, v) - arcPrim(r, u);
        if (topS) area += seg - c * (v - u);
        else area += d * (v - u) + seg;
      }
    }
    return area;
  }

  // Проверка коробки в мире камерой: видимость, расстояние до ближайшей
  // грани, экранный прямоугольник, площади коробки и описанной сферы.
  // out — объект-приёмник (переиспользуется, чтобы не сорить мусором каждый кадр).
  function testCoords(mnx, mny, mnz, mxx, mxy, mxz, cam, w, h, out) {
    var o = out || {};
    var camx = cam.position[0], camy = cam.position[1], camz = cam.position[2];
    var rx = cam.right[0], ry = cam.right[1], rz = cam.right[2];
    var ux = cam.up[0], uy = cam.up[1], uz = cam.up[2];
    var fx = cam.forward[0], fy = cam.forward[1], fz = cam.forward[2];
    var tanV = Math.tan(cam.fov * 0.5);
    var tanH = tanV * (w / h);
    var focal = (h * 0.5) / tanV;

    // расстояние до коробки: снаружи — до ближайшей точки (грани/ребра/угла),
    // изнутри — отрицательное расстояние до ближайшей грани (крупнее — ближе)
    var dx = 0, dy = 0, dz = 0, inside = true;
    if (camx < mnx) { dx = mnx - camx; inside = false; }
    else if (camx > mxx) { dx = camx - mxx; inside = false; }
    if (camy < mny) { dy = mny - camy; inside = false; }
    else if (camy > mxy) { dy = camy - mxy; inside = false; }
    if (camz < mnz) { dz = mnz - camz; inside = false; }
    else if (camz > mxz) { dz = camz - mxz; inside = false; }
    if (inside) {
      var d0 = Math.min(camx - mnx, mxx - camx, camy - mny, mxy - camy,
        camz - mnz, mxz - camz);
      o.dist = -d0;
    } else {
      o.dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    // 8 углов в системе камеры: x — вправо, y — вверх, z — вперёд.
    // Сначала центр и половинные оси, потом углы — так на угол только сложения,
    // а не девять умножений (на 32 тыс. тел это заметная разница).
    var ex = (mxx - mnx) * 0.5, ey = (mxy - mny) * 0.5, ez = (mxz - mnz) * 0.5;
    var ccx = mnx + ex, ccy = mny + ey, ccz = mnz + ez;
    var vcx0 = ccx - camx, vcy0 = ccy - camy, vcz0 = ccz - camz;
    var x0c = vcx0 * rx + vcy0 * ry + vcz0 * rz;
    var y0c = vcx0 * ux + vcy0 * uy + vcz0 * uz;
    var z0c = vcx0 * fx + vcy0 * fy + vcz0 * fz;
    var axx = ex * rx, axy = ex * ux, axz = ex * fx;
    var ayx = ey * ry, ayy = ey * uy, ayz = ey * fy;
    var azx = ez * rz, azy = ez * uz, azz = ez * fz;
    var maxZ = -Infinity, minZ = Infinity;
    var minFR = Infinity, minFL = Infinity, minFT = Infinity, minFB = Infinity;
    for (var ci = 0; ci < 8; ci++) {
      var sxs = (ci & 1) ? 1 : -1;
      var sys = (ci & 2) ? 1 : -1;
      var szs = (ci & 4) ? 1 : -1;
      var xc = x0c + sxs * axx + sys * ayx + szs * azx;
      var yc = y0c + sxs * axy + sys * ayy + szs * azy;
      var zc = z0c + sxs * axz + sys * ayz + szs * azz;
      corner[ci * 3] = xc; corner[ci * 3 + 1] = yc; corner[ci * 3 + 2] = zc;
      if (zc > maxZ) maxZ = zc;
      if (zc < minZ) minZ = zc;
      var fr = xc - tanH * zc;
      var fl = -xc - tanH * zc;
      var ft = yc - tanV * zc;
      var fb = -yc - tanV * zc;
      if (fr < minFR) minFR = fr;
      if (fl < minFL) minFL = fl;
      if (ft < minFT) minFT = ft;
      if (fb < minFB) minFB = fb;
    }
    var culled = maxZ < NEAR || minFR > 0 || minFL > 0 || minFT > 0 || minFB > 0;
    if (culled) {
      o.visible = 0;
      o.x0 = 0; o.y0 = 0; o.x1 = 0; o.y1 = 0;
      o.boxArea = 0; o.sphereArea = 0; o.sphereRadius = 0;
      return o;
    }

    // проекция: углы впереди плюс пересечения рёбер с ближней плоскостью
    var nPts = 0;
    var i, j;
    if (minZ >= NEAR) {
      for (i = 0; i < 8; i++) {
        var z1 = corner[i * 3 + 2];
        var iz = focal / z1;
        projX[nPts] = corner[i * 3] * iz;
        projY[nPts] = corner[i * 3 + 1] * iz;
        nPts += 1;
      }
    } else {
      // рёбра коробки: различаются одним битом (ось 0, 1, 2)
      var invNear = focal / NEAR;
      for (i = 0; i < 8; i++) {
        var zi = corner[i * 3 + 2];
        if (zi >= NEAR) {
          var izi = focal / zi;
          projX[nPts] = corner[i * 3] * izi;
          projY[nPts] = corner[i * 3 + 1] * izi;
          nPts += 1;
        }
        for (var ax = 0; ax < 3; ax++) {
          var bit = 1 << ax;
          if (i & bit) continue;
          j = i | bit;
          var zj = corner[j * 3 + 2];
          if ((zi < NEAR) === (zj < NEAR)) continue;
          var t = (NEAR - zi) / (zj - zi);
          var xi = corner[i * 3] + (corner[j * 3] - corner[i * 3]) * t;
          var yi = corner[i * 3 + 1] + (corner[j * 3 + 1] - corner[i * 3 + 1]) * t;
          projX[nPts] = xi * invNear;
          projY[nPts] = yi * invNear;
          nPts += 1;
        }
      }
    }
    var px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
    for (i = 0; i < nPts; i++) {
      var sx = w * 0.5 + projX[i];
      var sy = h * 0.5 - projY[i];
      if (sx < px0) px0 = sx;
      if (sx > px1) px1 = sx;
      if (sy < py0) py0 = sy;
      if (sy > py1) py1 = sy;
    }
    o.visible = (px1 >= 0 && px0 <= w && py1 >= 0 && py0 <= h) ? 1 : 0;
    var cx0 = px0 < 0 ? 0 : px0;
    var cy0 = py0 < 0 ? 0 : py0;
    var cx1 = px1 > w ? w : px1;
    var cy1 = py1 > h ? h : py1;
    if (cx1 < cx0) cx1 = cx0;
    if (cy1 < cy0) cy1 = cy0;
    o.x0 = cx0; o.y0 = cy0; o.x1 = cx1; o.y1 = cy1;
    o.boxArea = (cx1 - cx0) * (cy1 - cy0);

    // описанная сфера коробки: центр — центр коробки, радиус — половина диагонали
    var rad = Math.sqrt(ex * ex + ey * ey + ez * ez);
    var vcx = ccx - camx, vcy = ccy - camy, vcz = ccz - camz;
    var dc = Math.sqrt(vcx * vcx + vcy * vcy + vcz * vcz);
    var sPx = 0, sRad = 0;
    if (dc <= rad) {
      // камера внутри сферы: все лучи вперёд её пересекают — весь экран
      sPx = w * h;
      sRad = Math.max(w, h);
    } else {
      var zc2 = vcx * fx + vcy * fy + vcz * fz;
      if (zc2 <= NEAR) {
        if (zc2 + rad > NEAR) { sPx = w * h; sRad = Math.max(w, h); }
      } else {
        var cxS = w * 0.5 + ((vcx * rx + vcy * ry + vcz * rz) / zc2) * focal;
        var cyS = h * 0.5 - ((vcx * ux + vcy * uy + vcz * uz) / zc2) * focal;
        var den = Math.sqrt(Math.max(1e-9, dc * dc - rad * rad));
        sRad = focal * rad / den;
        sPx = circleRectArea(cxS, cyS, sRad, 0, 0, w, h);
      }
    }
    o.sphereArea = sPx;
    o.sphereRadius = sRad;
    return o;
  }

  function testBox(mn, mx, cam, w, h, out) {
    return testCoords(mn[0], mn[1], mn[2], mx[0], mx[1], mx[2], cam, w, h, out);
  }

  // ---- подготовка по объектам: коробки, флаги, список того, что тестировать ----
  // Вызывается при пересборке дерева (js/scene/pack.js): коробки уже посчитаны
  // там (GE.Tree.build → groups), заново их каждый кадр не пересчитываем.
  function prepare(objects, renderer, tree) {
    var n = objects.length;
    var box = new Float32Array(n * 6);
    var flags = new Uint8Array(n);
    var roots = [];
    var parts = [];
    var groups = tree.groups || [];
    var seen = new Uint8Array(n);
    var i, k, g, m;

    for (g = 0; g < groups.length; g++) {
      var grp = groups[g];
      var root = grp.root;
      var mem = grp.members;
      var inf = !!grp.inf;
      // бесконечная коробка (плоскость без радиуса): координаты для теста не нужны
      var mnx = inf ? 0 : grp.mn[0], mny = inf ? 0 : grp.mn[1], mnz = inf ? 0 : grp.mn[2];
      var mxx = inf ? 0 : grp.mx[0], mxy = inf ? 0 : grp.mx[1], mxz = inf ? 0 : grp.mx[2];
      var list = null;
      for (k = 0; k < mem.length; k++) {
        m = mem[k];
        seen[m] = 1;
        var o6 = m * 6;
        box[o6] = mnx; box[o6 + 1] = mny; box[o6 + 2] = mnz;
        box[o6 + 3] = mxx; box[o6 + 4] = mxy; box[o6 + 5] = mxz;
        if (m === root) {
          flags[m] |= F_ENTITY;
          if (inf) flags[m] |= F_INF;
        } else {
          flags[m] |= F_PART;
          if (inf) flags[m] |= F_INF;
          if (!list) list = [];
          list.push(m);
        }
      }
      roots.push(root);
      if (list) parts.push({ root: root, members: list });
    }

    // всё, что не попало в группы: скрытые (тип 1) и, на всякий случай, прочие
    for (i = 0; i < n; i++) {
      if (seen[i]) continue;
      var obj = objects[i];
      var hidden = (obj.type || 0) === 1 || obj.dead;
      var b = GE.Tree && GE.Tree.boxOf ? GE.Tree.boxOf(obj) : null;
      if (b && !b.inf) {
        var p6 = i * 6;
        box[p6] = b.mn[0]; box[p6 + 1] = b.mn[1]; box[p6 + 2] = b.mn[2];
        box[p6 + 3] = b.mx[0]; box[p6 + 4] = b.mx[1]; box[p6 + 5] = b.mx[2];
      } else {
        flags[i] |= F_INF;
      }
      flags[i] |= hidden ? F_HIDDEN : F_ENTITY;
      roots.push(i);
    }

    renderer.screenBox = box;
    renderer.screenFlags = flags;
    renderer.screenObj = new Float32Array(n * STRIDE);
    renderer.screenRoots = new Int32Array(roots.length);
    for (i = 0; i < roots.length; i++) renderer.screenRoots[i] = roots[i];
    renderer.screenParts = parts;
    renderer.screenCount = n;
    renderer.screenRootCount = roots.length;
    renderer.screenCsgGroups = parts.length;
    renderer.screenCsgParts = 0;
    for (i = 0; i < parts.length; i++) renderer.screenCsgParts += parts[i].members.length;
    renderer.screenCam = new Float64Array(16);
    renderer.screenKeyW = -1;
    renderer.screenKeyH = -1;
    renderer.screenKeyBuild = -1;
    renderer.screenPend = null;
  }

  function emptyStats() {
    return {
      entities: 0, visible: 0, culled: 0, hidden: 0, hiddenVisible: 0,
      csgGroups: 0, csgParts: 0, infinite: 0,
      boxArea: 0, sphereArea: 0, screenPx: 0,
      boxPct: 0, spherePct: 0, near: 0, ms: 0
    };
  }

  // После пересчёта активных коробок (js/scene/pack.js → packActive): обновить
  // экранные коробки только затронутых объектов и попросить пересчёт по камере.
  // Полная prepare не нужна: состав групп тот же, меняются только положения.
  function refresh(objects, renderer, tree, changed) {
    if (!renderer.screenBox || renderer.screenCount !== objects.length) {
      return prepare(objects, renderer, tree);
    }
    var box = renderer.screenBox, flags = renderer.screenFlags;
    var groups = tree.groups || [];
    var seen = {};
    for (var k = 0; k < changed.length; k++) {
      var i = changed[k];
      var gi = tree.objGroup ? tree.objGroup[i] : -1;
      if (gi >= 0 && groups[gi]) {
        var grp = groups[gi], mem = grp.members;
        for (var m = 0; m < mem.length; m++) {
          var idx = mem[m];
          if (seen[idx]) continue;
          seen[idx] = 1;
          var o6 = idx * 6;
          if (grp.inf) {
            flags[idx] |= F_INF;
          } else {
            flags[idx] &= ~F_INF;
            box[o6] = grp.mn[0]; box[o6 + 1] = grp.mn[1]; box[o6 + 2] = grp.mn[2];
            box[o6 + 3] = grp.mx[0]; box[o6 + 4] = grp.mx[1]; box[o6 + 5] = grp.mx[2];
          }
        }
      } else {
        var obj = objects[i];
        if (!obj) continue;
        var b = GE.Tree && GE.Tree.boxOf ? GE.Tree.boxOf(obj) : null;
        var p6 = i * 6;
        if (b && !b.inf) {
          flags[i] &= ~F_INF;
          box[p6] = b.mn[0]; box[p6 + 1] = b.mn[1]; box[p6 + 2] = b.mn[2];
          box[p6 + 3] = b.mx[0]; box[p6 + 4] = b.mx[1]; box[p6 + 5] = b.mx[2];
        } else {
          flags[i] |= F_INF;
        }
      }
    }
    // запомнить затронутые корни: записи обновятся точечно при той же камере
    renderer.screenPend = renderer.screenPend || {};
    for (var k2 = 0; k2 < changed.length; k2++) {
      var ci = changed[k2];
      var g2 = tree.objGroup ? tree.objGroup[ci] : -1;
      var root = (g2 >= 0 && groups[g2]) ? groups[g2].root : ci;
      renderer.screenPend[root] = 1;
    }
  }

  // ---- обновление на камеру: вызывается каждый кадр из GE.writeFrame ----
  function update(objects, renderer, camera) {
    var stats = renderer.screenStats || (renderer.screenStats = emptyStats());
    var n = renderer.screenCount || 0;
    var w = renderer.canvas.width || 1;
    var h = renderer.canvas.height || 1;
    if (!n || !camera) {
      stats.entities = 0; stats.visible = 0; stats.culled = 0; stats.hidden = 0;
      stats.hiddenVisible = 0; stats.csgGroups = renderer.screenCsgGroups || 0;
      stats.csgParts = renderer.screenCsgParts || 0; stats.infinite = 0;
      stats.boxArea = 0; stats.sphereArea = 0; stats.screenPx = w * h;
      stats.boxPct = 0; stats.spherePct = 0; stats.near = 0; stats.ms = 0;
      return stats;
    }

    // камера, размер и состав те же — полный пересчёт не нужен; но если коробки
    // активных тел пересчитаны (refresh), обновим только их записи
    var cam = renderer.screenCam;
    var p = camera.position, f = camera.forward, r = camera.right, u = camera.up;
    var sameCam = renderer.screenKeyW === w && renderer.screenKeyH === h &&
      renderer.screenKeyBuild === renderer.treeBuilds &&
      cam[0] === p[0] && cam[1] === p[1] && cam[2] === p[2] &&
      cam[3] === f[0] && cam[4] === f[1] && cam[5] === f[2] &&
      cam[6] === r[0] && cam[7] === r[1] && cam[8] === r[2] &&
      cam[9] === u[0] && cam[10] === u[1] && cam[11] === u[2] &&
      cam[12] === camera.fov;
    if (sameCam) {
      if (renderer.screenPend) {
        updatePending(renderer, camera, w, h, stats);
        renderer.screenPend = null;
      }
      return stats;
    }
    cam[0] = p[0]; cam[1] = p[1]; cam[2] = p[2];
    cam[3] = f[0]; cam[4] = f[1]; cam[5] = f[2];
    cam[6] = r[0]; cam[7] = r[1]; cam[8] = r[2];
    cam[9] = u[0]; cam[10] = u[1]; cam[11] = u[2];
    cam[12] = camera.fov;
    renderer.screenKeyW = w; renderer.screenKeyH = h;
    renderer.screenKeyBuild = renderer.treeBuilds;
    renderer.screenPend = null;

    var t0 = (typeof performance !== 'undefined' && performance.now) ?
      performance.now() : 0;
    var box = renderer.screenBox;
    var flags = renderer.screenFlags;
    var rec = renderer.screenObj;
    var roots = renderer.screenRoots;
    var parts = renderer.screenParts;
    var rc = roots.length;
    var out = { dist: 0, visible: 0, x0: 0, y0: 0, x1: 0, y1: 0,
      boxArea: 0, sphereArea: 0, sphereRadius: 0 };

    var entities = 0, visible = 0, culled = 0, hidden = 0, hiddenVisible = 0;
    var boxArea = 0, sphereArea = 0, near = Infinity;
    var infCount = 0;

    // отдельный прогон для каждой записи: корень группы получает и результаты,
    // и его участники (части булевой операции) копируются после него
    for (var qi = 0; qi < rc; qi++) {
      var idx = roots[qi];
      var fl = flags[idx];
      var o6 = idx * 6;
      var vis = 0;
      if (fl & F_INF) {
        // бесконечная плоскость: не отсекаем, занимает весь экран
        out.visible = 1; out.dist = 0;
        out.x0 = 0; out.y0 = 0; out.x1 = w; out.y1 = h;
        out.boxArea = w * h; out.sphereArea = w * h;
        out.sphereRadius = Math.max(w, h);
      } else {
        testCoords(box[o6], box[o6 + 1], box[o6 + 2],
          box[o6 + 3], box[o6 + 4], box[o6 + 5], camera, w, h, out);
      }
      vis = out.visible ? 1 : 0;
      var o8 = idx * STRIDE;
      rec[o8] = out.dist;
      rec[o8 + 1] = out.x0; rec[o8 + 2] = out.y0;
      rec[o8 + 3] = out.x1; rec[o8 + 4] = out.y1;
      rec[o8 + 5] = out.boxArea;
      rec[o8 + 6] = out.sphereArea;
      rec[o8 + 7] = out.sphereRadius;
      flags[idx] = (flags[idx] & ~F_VISIBLE) | (vis ? F_VISIBLE : 0);

      if (fl & F_HIDDEN) {
        hidden += 1;
        if (vis) hiddenVisible += 1;
      } else {
        entities += 1;
        if (vis) {
          visible += 1;
          boxArea += out.boxArea;
          sphereArea += out.sphereArea;
          if (out.dist < near) near = out.dist;
        } else {
          culled += 1;
        }
        if (fl & F_INF) infCount += 1;
      }
    }

    // части булевых операций: копия записи своего корня (свой бит «часть» остаётся)
    for (var gi = 0; gi < parts.length; gi++) {
      var pa = parts[gi];
      var r8 = pa.root * STRIDE;
      var rfl = flags[pa.root] & F_VISIBLE;
      for (var mi = 0; mi < pa.members.length; mi++) {
        var m = pa.members[mi];
        var m8 = m * STRIDE;
        for (var z = 0; z < STRIDE; z++) rec[m8 + z] = rec[r8 + z];
        flags[m] = (flags[m] & ~F_VISIBLE) | rfl;
      }
    }

    var screenPx = w * h;
    stats.entities = entities;
    stats.visible = visible;
    stats.culled = culled;
    stats.hidden = hidden;
    stats.hiddenVisible = hiddenVisible;
    stats.csgGroups = renderer.screenCsgGroups || 0;
    stats.csgParts = renderer.screenCsgParts || 0;
    stats.infinite = infCount;
    stats.boxArea = boxArea;
    stats.sphereArea = sphereArea;
    stats.screenPx = screenPx;
    stats.boxPct = screenPx > 0 ? boxArea * 100 / screenPx : 0;
    stats.spherePct = screenPx > 0 ? sphereArea * 100 / screenPx : 0;
    stats.near = near === Infinity ? 0 : near;
    stats.ms = t0 ? (typeof performance !== 'undefined' && performance.now ?
      performance.now() - t0 : 0) : 0;
    return stats;
  }

  // точечное обновление экранных записей после движения активных тел: только
  // затронутые корни (renderer.screenPend), итоговые суммы правятся дельтой
  function updatePending(renderer, camera, w, h, stats) {
    var box = renderer.screenBox, flags = renderer.screenFlags;
    var rec = renderer.screenObj, parts = renderer.screenParts;
    var out = { dist: 0, visible: 0, x0: 0, y0: 0, x1: 0, y1: 0,
      boxArea: 0, sphereArea: 0, sphereRadius: 0 };
    var t0 = (typeof performance !== 'undefined' && performance.now) ?
      performance.now() : 0;
    var pend = renderer.screenPend;
    for (var key in pend) {
      var idx = key | 0;
      var fl = flags[idx];
      var o6 = idx * 6, o8 = idx * STRIDE;
      var oldVis = (fl & F_VISIBLE) !== 0;
      var oldBox = oldVis ? rec[o8 + 5] : 0;
      var oldSph = oldVis ? rec[o8 + 6] : 0;
      if (fl & F_INF) {
        out.visible = 1; out.dist = 0;
        out.x0 = 0; out.y0 = 0; out.x1 = w; out.y1 = h;
        out.boxArea = w * h; out.sphereArea = w * h;
        out.sphereRadius = Math.max(w, h);
      } else {
        testCoords(box[o6], box[o6 + 1], box[o6 + 2],
          box[o6 + 3], box[o6 + 4], box[o6 + 5], camera, w, h, out);
      }
      var vis = out.visible ? 1 : 0;
      rec[o8] = out.dist;
      rec[o8 + 1] = out.x0; rec[o8 + 2] = out.y0;
      rec[o8 + 3] = out.x1; rec[o8 + 4] = out.y1;
      rec[o8 + 5] = out.boxArea; rec[o8 + 6] = out.sphereArea;
      rec[o8 + 7] = out.sphereRadius;
      flags[idx] = (flags[idx] & ~F_VISIBLE) | (vis ? F_VISIBLE : 0);
      if (!(fl & F_HIDDEN)) {
        var newBox = vis ? out.boxArea : 0;
        var newSph = vis ? out.sphereArea : 0;
        stats.boxArea += newBox - oldBox;
        stats.sphereArea += newSph - oldSph;
        if (vis && !oldVis) { stats.visible += 1; stats.culled -= 1; }
        else if (!vis && oldVis) { stats.visible -= 1; stats.culled += 1; }
        if (vis && out.dist < stats.near) stats.near = out.dist;
      }
    }
    // части булевых операций — копия записи своего корня
    for (var gi = 0; gi < parts.length; gi++) {
      var pa = parts[gi];
      if (!pend[pa.root]) continue;
      var r8 = pa.root * STRIDE;
      var rfl = flags[pa.root] & F_VISIBLE;
      for (var mi = 0; mi < pa.members.length; mi++) {
        var m = pa.members[mi];
        var m8 = m * STRIDE;
        for (var z = 0; z < STRIDE; z++) rec[m8 + z] = rec[r8 + z];
        flags[m] = (flags[m] & ~F_VISIBLE) | rfl;
      }
    }
    var screenPx = w * h;
    stats.screenPx = screenPx;
    stats.boxPct = screenPx > 0 ? stats.boxArea * 100 / screenPx : 0;
    stats.spherePct = screenPx > 0 ? stats.sphereArea * 100 / screenPx : 0;
    stats.ms = t0 ? (typeof performance !== 'undefined' && performance.now ?
      performance.now() - t0 : 0) : 0;
  }

  // запись одного объекта для консоли/панели: { visible, dist, box:[x0,y0,x1,y1],
  // boxArea, sphereArea, sphereRadius, entity, part, hidden, infinite }
  function at(renderer, i) {
    var n = renderer.screenCount || 0;
    if (i < 0 || i >= n || !renderer.screenObj) return null;
    var f = renderer.screenFlags[i];
    var o = i * STRIDE;
    var r = renderer.screenObj;
    return {
      visible: !!(f & F_VISIBLE),
      entity: !!(f & F_ENTITY),
      part: !!(f & F_PART),
      hidden: !!(f & F_HIDDEN),
      infinite: !!(f & F_INF),
      dist: r[o],
      box: [r[o + 1], r[o + 2], r[o + 3], r[o + 4]],
      boxArea: r[o + 5],
      sphereArea: r[o + 6],
      sphereRadius: r[o + 7]
    };
  }

  // коробка узла дерева в мировых числах (начало сцены + смещение узла)
  function nodeBox(renderer, i) {
    var mm = renderer.nodeMinMax;
    var o = renderer.treeOrigin || [0, 0, 0];
    var k = i * 8;
    var x = o[0] + mm[k], y = o[1] + mm[k + 1], z = o[2] + mm[k + 2];
    return {
      mn: [x, y, z],
      mx: [x + mm[k + 4], y + mm[k + 5], z + mm[k + 6]]
    };
  }

  // ---- сколько объектов практично держать: память и потолки ----
  // Возвращает байты по статьям и пределы устройства. «Практично» — не только
  // память: сборка дерева идёт на процессоре (1 млн тел — 8.3 с и 1.4 ГБ пика),
  // а упаковка сцены каждый кадр стоит 32 float на тело (262 тыс. — 56 мс кадра).
  function memory(renderer) {
    var lim = GE.Limits || (GE.limitsFor ? GE.limitsFor(null) : null) ||
      { bytes: 256 * 1024 * 1024, prims: 2097152, nodes: 4194304, leaves: 16777216 };
    var prims = renderer ? (renderer.primCount || 0) : 0;
    var nodes = renderer ? (renderer.nodeCount || 0) : 0;
    var csg = renderer ? (renderer.csgCount || 0) : 0;
    var wires = renderer ? (renderer.wireCount || 0) : 0;
    var models = (renderer && renderer.modelCount > 0) ? renderer.modelVec4 * 16 : 0;
    var nObj = renderer ? (renderer.screenCount || 0) : 0;
    var screenBytes = nObj * (STRIDE * 4 + 1 + 6 * 4);
    var maxPrims = renderer ? renderer.maxPrims : lim.prims;
    var maxNodes = renderer ? renderer.maxNodes : lim.nodes;

    var cur = {
      prims: prims,
      primBytes: prims * 128,          // 32 float на примитив (включая пол)
      nodes: nodes,
      nodeBytes: nodes * 64,           // два буфера по 32 Б на узел
      csgInstr: csg,
      csgBytes: csg * 8,               // 2 u32 на инструкцию
      wires: wires,
      wireBytes: wires * 96,           // 6 vec4 на запись каркаса
      modelBytes: models,
      screenBytes: screenBytes,
      screenObjects: nObj,
      totalBytes: prims * 128 + nodes * 64 + csg * 8 + wires * 96 + models + screenBytes
    };
    var reserved = {
      primBuffer: maxPrims * 128,
      nodeBuffers: maxNodes * 64,
      cpuPrim: maxPrims * 128,
      cpuNodes: maxNodes * 64,
      total: maxPrims * 128 * 2 + maxNodes * 64 * 2
    };
    var levels = 9;
    var fullNodes = 0, p8 = 1;
    for (var L = 0; L < levels; L++) { fullNodes += p8; p8 *= 8; }
    return {
      limits: { bytes: lim.bytes, prims: lim.prims, nodes: lim.nodes, leaves: lim.leaves },
      per: {
        prim: 128, node: 64, csgInstr: 8, wire: 96,
        screenObject: STRIDE * 4 + 1 + 6 * 4
      },
      current: cur,
      reserved: reserved,
      theory: {
        leaves: lim.leaves || 16777216,
        fullNodes: fullNodes,
        fullNodeBytes: fullNodes * 64,
        fullPrimBytes: (lim.leaves || 16777216) * 128
      }
    };
  }

  GE.Screen = {
    STRIDE: STRIDE,
    F_VISIBLE: F_VISIBLE,
    F_ENTITY: F_ENTITY,
    F_HIDDEN: F_HIDDEN,
    F_PART: F_PART,
    F_INF: F_INF,
    prepare: prepare,
    refresh: refresh,
    update: update,
    testBox: testBox,
    at: at,
    nodeBox: nodeBox,
    memory: memory
  };
})(window.GE = window.GE || {});
