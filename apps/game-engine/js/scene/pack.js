/* pack.js — солнце, упаковка сцены в буферы и компиляция CSG-программы.
   Это единственное место, где задан порядок float'ов uniform-буфера (shaders/params.wgsl)
   и раскладка буфера примитивов + CSG-программы (shaders/primitives.wgsl).
   Сцена приходит сюда обычными числами: массив объектов, солнце, окружение.
   Раскладка дерева коробок — тоже здесь (js/scene/tree.js его только строит).

   Объект сцены (то, что читает packScene):
     { kind, color:[r,g,b], invert:0|1, doubleSided:0|1, matId:0, id?, ops:[{op, ref}] }
   + геометрия вида (см. ниже). Фабрики GE.Prim.* собирают эти поля (js/scene/prims.js).

   ops — булевы зависимости: { op:'union'|'intersect'|'subtract', ref:<id другого объекта> }.
   Объект без ops и без ссылок на него — корень (рисуется). Объект, на который ссылаются, —
   часть; он рисуется только внутри того, кто на него ссылается. */
(function (GE) {
  'use strict';

  var DEG = Math.PI / 180;
  var PRIM_FLOATS = GE.PRIM_FLOATS || 32;

  var KIND = {
    sphere: 1, box: 2, cone: 3, cylinder: 4, plane: 5, rect: 6, mesh: 7
  };

  // Пол — обычный примитив сцены, а не отдельная формула в шейдере:
  // плита 200×200×10 м, верхняя грань на y = 0. Он лежит в буфере примитивов,
  // входит в дерево коробок и освещается как любое тело. В списке объектов
  // сцены его намеренно нет: пол общий для всех сцен и не должен попадать
  // под «заполнить/очистить» бенчмарка (js/scene/bench.js → setCount).
  var FLOOR = {
    kind: 'box', cx: 0, cy: -5, cz: 0, hx: 100, hy: 5, hz: 100,
    X: [1, 0, 0], Y: [0, 1, 0], color: [0.085, 0.092, 0.105],
    faces: 1, edges: 0, noWire: true   // каркас у пола не рисуем даже при «рёбрах»
  };

  // азимут солнца зафиксирован: сцена смотрит так, что тени идут к камере
  var SUN_AZIMUTH = 215 * DEG;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function smoothstep(e0, e1, x) {
    var t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function mix3(a, b, k) {
    return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  }

  // ---- солнце: цвет и сила света зависят от высоты над горизонтом (-90°..+90°) ----
  GE.sunFor = function (heightDeg) {
    var el = clamp(heightDeg, -90, 90) * DEG;
    var az = SUN_AZIMUTH;
    var dir = [
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az)
    ];
    var y = dir[1];

    var color = mix3([1.00, 0.42, 0.16], [1.00, 0.97, 0.90], smoothstep(0.0, 0.50, y));
    var strength = 1.65 * smoothstep(-0.10, 0.10, y);

    var ambient = mix3([0.045, 0.060, 0.110], [0.230, 0.165, 0.200], smoothstep(-0.32, 0.02, y));
    ambient = mix3(ambient, [0.460, 0.560, 0.780], smoothstep(0.02, 0.38, y));

    return { dir: dir, color: color, strength: strength, ambient: ambient };
  };

  GE.SUN_AZIMUTH = SUN_AZIMUTH;

  // ---- один примитив в буфер (32 float, см. shaders/primitives.wgsl) ----
  // ox/oy/oz — начало координат УЗЛА, в котором живёт объект, В МИРОВЫХ числах
  // (начало узла в системе сцены + начало сцены, см. packPrims). Все положения
  // вычитаются на него, поэтому внутри узла лежат маленькие числа, а не мировые
  // координаты (у 1000 км шаг float32 уже 6 см).
  //
  // Та же мера — для плоскостей среза конуса и цилиндра: в объекте они записаны
  // мировыми числами (dot(n, p_мир) + d <= 0), а шейдер проверяет их на точке
  // в системе узла. Без поправки срез «уезжает» на dot(n, начало узла), и тело
  // обрезается не там (или пропадает целиком).
  function writePrim(d, o, obj, renderer, index, ox, oy, oz) {
    ox = ox || 0; oy = oy || 0; oz = oz || 0;
    d[o] = KIND[obj.kind] || 0;
    d[o + 1] = obj.invert ? 1 : 0;
    d[o + 2] = obj.doubleSided ? 1 : 0;
    d[o + 3] = obj.matId || 0;

    for (var k = 4; k < 28; k++) d[o + k] = 0;
    var c = obj.color || [0.8, 0.8, 0.8];
    d[o + 28] = c[0];
    d[o + 29] = c[1];
    d[o + 30] = c[2];
    d[o + 31] = 0;

    var k = obj.kind;
    if (k === 'sphere') {
      d[o + 4] = obj.x - ox; d[o + 5] = obj.y - oy; d[o + 6] = obj.z - oz; d[o + 7] = obj.r;
    } else if (k === 'box') {
      d[o + 4] = obj.cx - ox; d[o + 5] = obj.cy - oy; d[o + 6] = obj.cz - oz;
      d[o + 8] = obj.hx; d[o + 9] = obj.hy; d[o + 10] = obj.hz;
      var X = obj.X, Y = obj.Y;
      d[o + 12] = X[0]; d[o + 13] = X[1]; d[o + 14] = X[2];
      d[o + 16] = Y[0]; d[o + 17] = Y[1]; d[o + 18] = Y[2];
    } else if (k === 'cone' || k === 'cylinder') {
      d[o + 4] = obj.ax - ox; d[o + 5] = obj.ay - oy; d[o + 6] = obj.az - oz; d[o + 7] = obj.rA;
      d[o + 8] = obj.bx - ox; d[o + 9] = obj.by - oy; d[o + 10] = obj.bz - oz; d[o + 11] = obj.rB;
      var n1 = obj.n1 || [0, 1, 0], n2 = obj.n2 || [0, 1, 0];
      d[o + 12] = n1[0]; d[o + 13] = n1[1]; d[o + 14] = n1[2];
      d[o + 16] = n2[0]; d[o + 17] = n2[1]; d[o + 18] = n2[2];
      // d считается от начала узла: точка в шейдере = мир − начало узла
      d[o + 15] = (obj.d1 || 0) + n1[0] * ox + n1[1] * oy + n1[2] * oz;
      d[o + 19] = (obj.d2 || 0) + n2[0] * ox + n2[1] * oy + n2[2] * oz;
    } else if (k === 'plane') {
      d[o + 4] = obj.px - ox; d[o + 5] = obj.py - oy; d[o + 6] = obj.pz - oz;
      d[o + 8] = obj.nx; d[o + 9] = obj.ny; d[o + 10] = obj.nz;
      d[o + 20] = obj.radius || 0;      // e.x: 0 — бесконечная плоскость
    } else if (k === 'rect') {
      d[o + 4] = obj.cx - ox; d[o + 5] = obj.cy - oy; d[o + 6] = obj.cz - oz;
      var u = obj.u, v = obj.v;
      d[o + 8] = u[0]; d[o + 9] = u[1]; d[o + 10] = u[2];
      d[o + 12] = v[0]; d[o + 13] = v[1]; d[o + 14] = v[2];
      d[o + 16] = obj.hw; d[o + 17] = obj.hh;
    } else if (k === 'mesh') {
      // модель уже лежит своей копией в буфере сеток; здесь только смещение и поворот
      var res = obj.mesh;
      var slot = renderer ? renderer.meshSlot(res) : -1;
      if (!res || slot < 0) { d[o] = 0; return; }   // не поместилась — просто не рисуем
      d[o + 4] = slot + res.triBase;
      d[o + 5] = res.triCount;
      d[o + 6] = slot + res.nodeBase;
      d[o + 7] = res.nodeCount;
      d[o + 8] = res.bboxMin[0]; d[o + 9] = res.bboxMin[1]; d[o + 10] = res.bboxMin[2];
      d[o + 11] = obj.scale || 1;
      d[o + 12] = res.bboxMax[0]; d[o + 13] = res.bboxMax[1]; d[o + 14] = res.bboxMax[2];
      // сдвиг модели тоже приходит относительно узла: он лежит по осям поворота,
      // поэтому смещение проецируется на каждую ось отдельно
      var rx = (obj.x || 0) - ox, ry = (obj.y || 0) - oy, rz = (obj.z || 0) - oz;
      var bx = obj.X || [1, 0, 0], by = obj.Y || [0, 1, 0], bz = obj.Z || [0, 0, 1];
      d[o + 16] = bx[0]; d[o + 17] = bx[1]; d[o + 18] = bx[2];
      d[o + 19] = bx[0] * rx + bx[1] * ry + bx[2] * rz;
      d[o + 20] = by[0]; d[o + 21] = by[1]; d[o + 22] = by[2];
      d[o + 23] = by[0] * rx + by[1] * ry + by[2] * rz;
      d[o + 24] = bz[0]; d[o + 25] = bz[1]; d[o + 26] = bz[2];
      d[o + 27] = bz[0] * rx + bz[1] * ry + bz[2] * rz;
    }

    // Отладочный каркас: два флага (грани/рёбра), толщина линий и цвет рёбер — в e и f.
    // У плоскости e.x занято радиусом: у неё каркаса нет.
    if (k === 'box' || k === 'sphere' || k === 'cone' || k === 'cylinder') {
      d[o + 20] = obj.faces === 0 ? 0 : 1;      // e.x: грани
      d[o + 21] = obj.edges ? 1 : 0;            // e.y: рёбра-каркас
      d[o + 22] = obj.lineWidth || 1.5;         // e.z: толщина линий, пиксели экрана
      var ec = obj.edgeColor || [1.0, 1.0, 1.0];
      d[o + 24] = ec[0]; d[o + 25] = ec[1]; d[o + 26] = ec[2];   // f.rgb: цвет рёбер
    } else {
      // у прямоугольника и сетки e/f заняты геометрией, поэтому флаг граней — в g.w
      d[o + 31] = obj.faces === 0 ? 0 : 1;
    }
    if (k !== 'plane' && renderer) renderer.addWire(obj, index, ox, oy, oz);
  }

  // ---- объекты сцены → буфер примитивов + дерево коробок ----
  // Возвращает { primCount, csg, nodes, total }.
  //
  // Два шага по одной и той же сцене:
  //   1) положить примитивы от начал узлов, которые уже известны (прошлая сборка дерева);
  //   2) посчитать хеш и, если сцена правда изменилась, пересобрать дерево и переложить
  //      примитивы уже от новых начал.
  // Хеш берётся с того, что реально ляжет на GPU: вторая копия буфера для сверки
  // (а это те же 32 float на тело) больше не нужна — js/gfx/renderer.js → contentChanged.
  // check — сторож (только сразу после пересборки дерева): тело, у которого точка
  // из буфера оказалась ВНЕ коробки своего узла, — это ошибка систем координат,
  // и она тихо режет геометрию при отсеве. Число таких тел и худший зазор
  // попадают в отладочную строку (app.js), в обычных кадрах проверка не считается.
  var CHECK_GAP = 1e-2;     // 1 см — ошибки округления float32 сюда не доходят

  function packPrims(objects, renderer, count, check) {
    var data = renderer.primData;
    var orgs = renderer.treeOrgs;
    var objNode = renderer.treeObjNode;
    if (check) { renderer.packOutside = 0; renderer.packGap = 0; }
    // Начала узлов в дереве хранятся относительно начала СЦЕНЫ (js/scene/tree.js),
    // а луч в шейдере приходит в системе сцены. Но геометрия в объектах — мировые
    // числа, поэтому вычитать надо начало узла В МИРЕ: иначе содержимое уезжает
    // от своей коробки на начало сцены, и отсев режет тела не там (или целиком).
    var so = renderer.treeOrigin || [0, 0, 0];
    var hash = 2166136261;
    if (renderer) renderer.wireCount = 0;   // каркасы собираются заново вместе со сценой

    for (var i = 0; i < count; i++) {
      var o = i * PRIM_FLOATS;
      var obj = i < count - 1 ? objects[i] : FLOOR;   // последнее место — всегда пол
      var ni = objNode ? objNode[i] : -1;
      var ox = so[0], oy = so[1], oz = so[2];
      if (ni >= 0 && orgs) {
        ox += orgs[ni * 3]; oy += orgs[ni * 3 + 1]; oz += orgs[ni * 3 + 2];
      }
      writePrim(data, o, obj, renderer, i, ox, oy, oz);
      // тот же объём чисел, что и раньше, но без второй копии буфера в памяти
      for (var k = 0; k < PRIM_FLOATS; k++) {
        hash = Math.imul(hash ^ (data[o + k] * 4096 | 0), 16777619) >>> 0;
      }
      // сторож систем координат: первая точка геометрии должна лежать в коробке узла.
      // У сетки на этом месте не точка, а смещения в буфере сеток, — её не проверяем.
      if (check && ni >= 0 && data[o] < 7) {
        var mm = renderer.nodeMinMax;      // у узла: начало (0..2), глубина (3), размер (4..6)
        var nb = ni * 8 + 4;
        var worst = 0;
        for (var a = 0; a < 3; a++) {
          var v = data[o + 4 + a];
          var gap = v < 0 ? -v : (v > mm[nb + a] ? v - mm[nb + a] : 0);
          if (gap > worst) worst = gap;
        }
        if (worst > renderer.packGap) renderer.packGap = worst;
        if (worst > CHECK_GAP) renderer.packOutside += 1;
      }
    }
    return (hash ^ count) >>> 0;
  }

  GE.packScene = function (objects, renderer) {
    var data = renderer.primData;
    var cap = data.length / PRIM_FLOATS;      // сколько тел влезает в буфер
    // + пол: он есть даже в пустой сцене (бенчмарк начинается без сфер — но не без земли).
    // Место под него держим всегда: шейдер считает пол последним примитивом (counts.x - 1),
    // и в переполненном буфере последним должен остаться именно он, а не чужое тело.
    var keep = Math.min(objects.length, Math.max(0, cap - 1));
    var count = keep + 1;

    // примитивы от известных начал узлов (после первой сборки — уже локальные)
    var hash = packPrims(objects, renderer, count);
    renderer.contentHash = hash;

    // Дерево пересобирается только когда сцена ПРАВДА изменилась: любой сдвиг,
    // размер или цвет меняют хеш. Сборка — самое дорогое здесь (у 6859 сфер 32 мс),
    // и делать её каждый кадр нельзя.
    if (hash !== renderer.treeHash) {
      renderer.treeHash = hash;
      // В дерево идёт только сцена — без плиты пола. Плита шириной 200 м сделала бы
      // корневой коробкой весь горизонт: вместе с ней раздувались бы начало координат
      // сцены (центр корневой коробки) и все отладочные коробки, а коробка пола
      // никогда не упрощалась бы по расстоянию. Пол шейдер проверяет отдельно и всегда
      // (shaders/primitives.wgsl → traceScene): это одна проверка коробки на луч.
      var slice = keep === objects.length ? objects : objects.slice(0, keep);
      var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
      var tree = GE.Tree.build(slice);
      var buildMs = (typeof performance !== 'undefined' && performance.now) ?
        performance.now() - t0 : 0;
      tree.stats.ms = buildMs;   // цена сборки — в отладочной строке
      var n8 = tree.count * 8;
      var mm = renderer.nodeMinMax;
      var ax = renderer.nodeAux;
      var lim = Math.min(n8, mm.length, ax.length);
      mm.set(tree.minMax.subarray(0, lim));
      ax.set(tree.aux.subarray(0, lim));

      var objsN = Math.min(tree.objs.length, renderer.nodeObjData.length);
      renderer.nodeObjData.set(tree.objs.subarray(0, objsN));

      var csgN = Math.min(tree.csgInstr * 2, renderer.csgData.length);
      renderer.csgData.set(tree.csg.subarray(0, csgN));

      // начала узлов и система координат сцены переехали: примитивы перекладываются
      // от новых начал сразу же, иначе первый кадр после пересборки был бы смещён
      renderer.treeOrgs = tree.orgs;
      renderer.treeObjNode = tree.objNode;
      renderer.treeOrigin = tree.origin;
      hash = packPrims(objects, renderer, count, true);   // с проверкой систем координат
      renderer.contentHash = hash;
      renderer.treeHash = hash;
      renderer.treeBuilds += 1;

      renderer.nodeCount = Math.min(tree.count, renderer.maxNodes);
      renderer.nodeObjCount = objsN / 4;
      renderer.csgCount = csgN / 2;
      renderer.treeStats = tree.stats;
      GE.treeFill = treeFillOf(tree.stats);   // последняя сборка — для отладки
      if (GE.onTreeBuild) { try { GE.onTreeBuild(tree.stats); } catch (e) {} }
    }

    return { primCount: count, csg: renderer.csgCount,
      nodes: renderer.nodeCount, total: count };
  };

  // Таблица заполнения уровней: узел уровня k занимает одно из 8^k мест (на последнем —
  // одно из 16 777 216). На экран идёт только одно число — доля n / 16 777 216,
  // остальное доступно из консоли: GE.treeFill().
  function treeFillOf(stats) {
    return {
      nodes: stats.nodes,
      leaves: stats.leaves,
      percent: stats.fill * 100,
      levels: stats.levels,
      depth: stats.depth,
      collapses: stats.collapses
    };
  }

  // Система координат сцены: начала узлов и камера приходят в той же системе,
  // что и геометрия. Наружу отдаётся только она — остальное мир (солнце, звёзды).
  GE.sceneOrigin = function (renderer) {
    return (renderer && renderer.treeOrigin) || [0, 0, 0];
  };

  // ---- кадр целиком: примитивы + CSG + значения камеры, солнца и окружения ----
  // scene: {objects, sun, env:{exposure}}, gfx: {shadows, sky, objects}
  GE.writeFrame = function (renderer, scene, camera, gfx) {
    var counts = GE.packScene(scene.objects, renderer);
    renderer.primCount = counts.primCount;
    renderer.csgCount = counts.csg;

    var out = renderer.params;
    var cu = renderer.paramsU32;
    var w = renderer.canvas.width || 1;
    var h = renderer.canvas.height || 1;
    var sun = scene.sun;
    var env = scene.env;

    // Система координат сцены: её начало — центр корневой коробки (js/scene/tree.js).
    // Камера приходит сюда же вычитанием в double, поэтому в float32 попадают уже
    // небольшие числа — точность не тратится на абсолютное положение в мире.
    var org = renderer.treeOrigin || [0, 0, 0];

    out[0] = w;
    out[1] = h;
    out[2] = camera.fov;
    out[3] = scene.time;

    out[4] = camera.position[0] - org[0];
    out[5] = camera.position[1] - org[1];
    out[6] = camera.position[2] - org[2];
    out[7] = 0;

    out[8] = camera.forward[0];
    out[9] = camera.forward[1];
    out[10] = camera.forward[2];
    out[11] = 0;

    out[12] = camera.right[0];
    out[13] = camera.right[1];
    out[14] = camera.right[2];
    out[15] = 0;

    out[16] = camera.up[0];
    out[17] = camera.up[1];
    out[18] = camera.up[2];
    out[19] = 0;

    out[20] = sun.dir[0];
    out[21] = sun.dir[1];
    out[22] = sun.dir[2];
    out[23] = 0;

    out[24] = sun.color[0];
    out[25] = sun.color[1];
    out[26] = sun.color[2];
    out[27] = sun.strength;

    out[28] = sun.ambient[0];
    out[29] = sun.ambient[1];
    out[30] = sun.ambient[2];
    out[31] = 0;

    // [32..35] — те же байты, что и counts: пишем только через u32-вид.
    // Переключатели отладки в интерфейсе: грани (бит 0) и рёбра (бит 1).
    // Число листьев НЕ обнуляется: тела прячутся флагом в шейдере (facesOn),
    // иначе в режиме «только линии» обводка сфер не считалась бы вовсе — она
    // живёт в том же проходе, что и сами сферы. Рёбра спрятаны — counts.z = 0.
    var showFaces = (gfx.faces === undefined || gfx.faces > 0.5) ? 1 : 0;
    var showEdges = (gfx.edges === undefined || gfx.edges > 0.5) ? 1 : 0;
    // рёбра коробок отсева — отдельный флаг: рисуются поверх кадра, тела не трогают
    var showBoxes = (gfx.boxes !== undefined && gfx.boxes > 0.5) ? 1 : 0;
    cu[32] = counts.primCount;
    cu[33] = counts.csg;
    cu[34] = showEdges ? (renderer.wireCount | 0) : 0;   // сколько каркасов рисует шейдер
    cu[35] = (showFaces ? 1 : 0) | (showEdges ? 2 : 0) | (showBoxes ? 4 : 0);

    out[36] = env.exposure;
    out[37] = gfx.shadows > 0.5 ? 1 : 0;
    // [38..39] — свободны: звёзды теперь всегда часть неба, а сетка ушла
    // вместе с полом (пол — обычный примитив, см. FLOOR выше).
    out[38] = 0;
    out[39] = 0;

    // Рубильники проходов: небо и тела. Это настройки рендера, не сцены.
    renderer.skyOn = gfx.sky === undefined ? true : gfx.sky > 0.5;
    renderer.objectsOn = gfx.objects === undefined ? true : gfx.objects > 0.5;

    // [40..47] — постоянные кадра: всё, что не зависит от пикселя, считает процессор
    // (см. shaders/params.wgsl → frame и frame2)
    var sunY = sun.dir[1];
    out[40] = Math.tan(camera.fov * 0.5);                  // тот же луч, но без tan() в пикселе
    out[41] = smoothstep(-0.25, 0.20, sunY);               // насколько день
    out[42] = smoothstep(-0.15, 0.05, sunY);               // виден ли диск/ореол солнца
    out[43] = 1 - smoothstep(0.0, 0.35, Math.abs(sunY));   // полоса заката у горизонта
    out[44] = smoothstep(-0.05, 0.15, sunY);               // день для освещения поверхности
    out[45] = sun.color[0] * sun.strength;                 // цвет солнца сразу с силой
    out[46] = sun.color[1] * sun.strength;
    out[47] = sun.color[2] * sun.strength;

    // [52..55] — упрощение на расстоянии (см. shaders/primitives.wgsl → nodeProxy):
    // коробка меньше этого числа пикселей — дальше не ищем, пересечение со всей
    // коробкой. Для теней своё число: тень можно рисовать хуже, чем видимый край.
    out[52] = gfx.lodCam > 0 ? gfx.lodCam : 1;
    out[53] = gfx.lodShadow > 0 ? gfx.lodShadow : 1;
    out[54] = counts.nodes;      // сколько узлов дерева — в него упираются рёбра коробок
    out[55] = 0;

    // [56..59] — начало координат сцены: шейдер возвращает себе мир там, где он нужен
    // (земля, звёзды, отладочные каркасы), а всё остальное живёт в системе сцены.
    out[56] = org[0];
    out[57] = org[1];
    out[58] = org[2];
    out[59] = 0;

    return counts;
  };
})(window.GE = window.GE || {});
