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
   часть; он рисуется только внутри того, кто на него ссылается.

   dynamic — договор со сдвигом сцены: 0 значит «это тело не меняется никогда»
   (ни положение, ни размер, ни цвет). Такое тело кладётся в буфер один раз и дальше
   не перекладывается и не входит в ключи кадра. Нет поля — тело динамическое, как
   раньше: считается, кладётся и проверяется каждый кадр. Если сцена поменяла
   СТАТИЧНУЮ часть целиком (пересобрала план, сменила модель, переставила всё),
   она поднимает GE.repackAll — иначе движок про это не узнает. */
(function (GE) {
  'use strict';

  var DEG = Math.PI / 180;
  var PRIM_FLOATS = GE.PRIM_FLOATS || 32;

  var KIND = {
    sphere: 1, box: 2, cone: 3, cylinder: 4, plane: 5, rect: 6, model: 7
  };

  // Упакованные байты примитива (m.w): matId | modelId << 8 | type << 16 | мёртвый << 24.
  // Типы: 0 обычный, 1 невидимый, 2 с моделью внутри, 3..254 резерв (свой проход),
  // 255 — нет/неизвестно. Материалов и моделей тоже по 255 (0..254).
  // Бит 24 — слот удалённого объекта: шейдер пропускает его лист (shaders/data.wgsl
  // → primDead), а слот остаётся под восстановление или новый объект
  // (js/gfx/renderer.js → killObject / restoreObject / takeDeadSlot).
  var bitsF = new Float32Array(1);
  var bitsU = new Uint32Array(bitsF.buffer);
  function packedWord(matId, modelId, type, dead) {
    return (((matId || 0) & 255) |
      (((modelId == null ? 255 : modelId) & 255) << 8) |
      (((type || 0) & 255) << 16) |
      ((dead ? 1 : 0) << 24)) >>> 0;
  }
  function putPacked(d, o, w) {
    bitsU[0] = w >>> 0;
    d[o] = bitsF[0];
  }

  // Пол — обычный примитив сцены, а не отдельная формула в шейдере:
  // плита 200×200×10 м, верхняя грань на y = 0. Он лежит в буфере примитивов,
  // входит в дерево коробок и освещается как любое тело. В списке объектов
  // сцены его намеренно нет: пол общий для всех сцен и не должен попадать
  // под «заполнить/очистить» бенчмарка (js/scene/bench.js → setCount).
  var FLOOR = {
    kind: 'box', cx: 0, cy: -5, cz: 0, hx: 100, hy: 5, hz: 100,
    X: [1, 0, 0], Y: [0, 1, 0], color: [0.085, 0.092, 0.105],
    faces: 1, edges: 0, noWire: true,  // каркас у пола не рисуем даже при «рёбрах»
    dynamic: 0                         // пол не двигается никогда: кладём один раз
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

  // ---- ключи кадра: геометрия (дерево) и вид (только кадр) ----
  // Дерево коробок зависит от того, ГДЕ тело и КАКОГО оно размера: вид, положение,
  // поворот, масштаб, булевы связи. Цвет, рубильники граней, толщина и цвет линий на
  // коробки не влияют — их смена просит новый кадр, но НЕ новую сборку дерева.
  // Поэтому ключей два: geo (пересобирать ли дерево) и look (рисовать ли кадр заново).
  // Оба считаются по полям сцены, а не по буферу: иначе после пересборки дерева
  // начала узлов меняются, ключ меняется вместе с ними и дерево пересобиралось бы вечно.
  var FNV = 16777619;
  var fbits = new Float32Array(1);
  var ibits = new Int32Array(fbits.buffer);
  var DEF_X = [1, 0, 0], DEF_Y = [0, 1, 0], DEF_Z = [0, 0, 1], DEF_N = [0, 1, 0];

  // float → точные биты: у 1 000 000 сцена проверяет шаг в доли миллиметра
  function hMix(h, v) { fbits[0] = v; return Math.imul(h ^ ibits[0], FNV) >>> 0; }
  function hText(h, s) {
    s = '' + s;
    for (var i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), FNV) >>> 0;
    return h;
  }
  function hVec(h, v, def) {
    var a = v || def;
    return hMix(hMix(hMix(h, a[0]), a[1]), a[2]);
  }

  // геометрия объекта — всё, из чего считается его коробка
  function hashGeo(obj, h) {
    var k = obj.kind, i;
    h = hMix(h, KIND[k] || 0);
    if (k === 'sphere') {
      h = hMix(h, obj.x); h = hMix(h, obj.y); h = hMix(h, obj.z); h = hMix(h, obj.r);
    } else if (k === 'box') {
      h = hMix(h, obj.cx); h = hMix(h, obj.cy); h = hMix(h, obj.cz);
      h = hMix(h, obj.hx); h = hMix(h, obj.hy); h = hMix(h, obj.hz);
      h = hVec(h, obj.X, DEF_X); h = hVec(h, obj.Y, DEF_Y);
    } else if (k === 'cone' || k === 'cylinder') {
      h = hMix(h, obj.ax); h = hMix(h, obj.ay); h = hMix(h, obj.az); h = hMix(h, obj.rA);
      h = hMix(h, obj.bx); h = hMix(h, obj.by); h = hMix(h, obj.bz); h = hMix(h, obj.rB);
      h = hVec(h, obj.n1, DEF_N); h = hMix(h, obj.d1 || 0);
      h = hVec(h, obj.n2, DEF_N); h = hMix(h, obj.d2 || 0);
    } else if (k === 'plane') {
      h = hMix(h, obj.px); h = hMix(h, obj.py); h = hMix(h, obj.pz);
      h = hMix(h, obj.nx); h = hMix(h, obj.ny); h = hMix(h, obj.nz);
      h = hMix(h, obj.radius || 0);
    } else if (k === 'rect') {
      h = hMix(h, obj.cx); h = hMix(h, obj.cy); h = hMix(h, obj.cz);
      h = hVec(h, obj.u, DEF_X); h = hVec(h, obj.v, DEF_Y);
      h = hMix(h, obj.hw); h = hMix(h, obj.hh);
    } else if (k === 'model') {
      h = hMix(h, obj.x || 0); h = hMix(h, obj.y || 0); h = hMix(h, obj.z || 0);
      h = hMix(h, obj.scale || 1);
      h = hVec(h, obj.X, DEF_X); h = hVec(h, obj.Y, DEF_Y); h = hVec(h, obj.Z, DEF_Z);
      // сама модель: сменили модель (или её загрузку) — другая геометрия
      if (obj.model && obj.model.uid != null) h = hText(h, obj.model.uid);
    }
    // булевы связи: от них зависит, какие тела попадут в один узел
    var ops = obj.ops;
    if (ops && ops.length) {
      h = hMix(h, ops.length);
      for (i = 0; i < ops.length; i++) {
        var op = ops[i];
        h = hMix(h, op.op === 'subtract' ? 3 : (op.op === 'intersect' ? 2 : 1));
        h = hText(h, op.ref != null ? op.ref : '');
      }
    }
    return h;
  }

  // вид объекта — всё, что видно, но на коробки не влияет
  function hashLook(obj, h) {
    var c = obj.color;
    h = hMix(h, obj.type || 0);
    h = hMix(h, c ? c[0] : 0.8);
    h = hMix(h, c ? c[1] : 0.8);
    h = hMix(h, c ? c[2] : 0.8);
    h = hMix(h, obj.invert ? 1 : 0);
    h = hMix(h, obj.doubleSided ? 1 : 0);
    h = hMix(h, obj.matId || 0);
    h = hMix(h, obj.faces === 0 ? 0 : 1);
    h = hMix(h, obj.edges ? 1 : 0);
    h = hMix(h, obj.lineWidth || 1.5);
    var ec = obj.edgeColor;
    if (ec) { h = hMix(h, ec[0]); h = hMix(h, ec[1]); h = hMix(h, ec[2]); }
    return h;
  }

  // ключи всей сцены. Статичные тела в них не входят: по договору они не меняются.
  // dyn — сколько тел оказалось динамичными (0 — в кадре нечему меняться).
  // geoChanged/lookChanged — какие ИМЕННО динамичные тела сдвинулись/поменяли вид:
  // по ним обновляются только активные ветви дерева, без полной пересборки.
  function hashScene(objects, count, renderer) {
    var geo = 2166136261, look = 2166136261, dyn = 0;
    var geoChanged = [], lookChanged = [];
    var gSeen = renderer ? (renderer.objGeoSeen || (renderer.objGeoSeen = {})) : null;
    var lSeen = renderer ? (renderer.objLookSeen || (renderer.objLookSeen = {})) : null;
    for (var i = 0; i < count; i++) {
      var obj = objects[i];
      if (obj.dynamic === 0 || obj.dead) continue;
      dyn += 1;
      var og = hashGeo(obj, 2166136261);
      var ol = hashLook(obj, 2166136261);
      geo = Math.imul(geo ^ og, FNV) >>> 0;
      look = Math.imul(look ^ ol, FNV) >>> 0;
      if (gSeen) {
        if (gSeen[i] !== og) { geoChanged.push(i); gSeen[i] = og; }
        if (lSeen[i] !== ol) { lookChanged.push(i); lSeen[i] = ol; }
      }
    }
    return { geo: geo, look: look, dyn: dyn,
      geoChanged: geoChanged, lookChanged: lookChanged };
  }

  // Флаг для сцен: «статичная часть сцены собрана заново» (план куба, набор тел,
  // модель). Подняла — packScene всё перекладёт и пересоберёт дерево, иначе
  // статичные тела остались бы в буфере от прошлого состава.
  GE.repackAll = false;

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
  function writePrim(d, o, obj, renderer, index, ox, oy, oz, noWire) {
    ox = ox || 0; oy = oy || 0; oz = oz || 0;
    var k = obj.kind;
    var type = obj.type || 0;
    var kk = KIND[k] || 0;
    var modelId = 255;                         // 255 — «модели нет»
    if (k === 'model') {
      // тип 2 «с моделью внутри»: шейдер смотрит тип и modelId, форма не нужна
      var res0 = obj.model;
      modelId = (res0 && renderer) ? renderer.modelSlot(res0) : 255;
      kk = 0;
    }
    d[o] = kk;
    d[o + 1] = obj.invert ? 1 : 0;
    d[o + 2] = obj.doubleSided ? 1 : 0;
    putPacked(d, o + 3, packedWord(obj.matId || 0, modelId, type, obj.dead));

    for (var k0 = 4; k0 < 28; k0++) d[o + k0] = 0;
    var c = obj.color || [0.8, 0.8, 0.8];
    d[o + 28] = c[0];
    d[o + 29] = c[1];
    d[o + 30] = c[2];
    d[o + 31] = 0;

    var knd = obj.kind;
    if (knd === 'sphere') {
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
    } else if (k === 'model') {
      // Тип 2 «объект с моделью внутри»: здесь только экземпляр — положение,
      // равномерный масштаб и поворот (оси X/Y/Z); сама модель (вершины, индексы,
      // BVH) лежит в буфере моделей под своим id (m.w).
      // a = (позиция относительно узла, масштаб), b/c/d = оси X/Y/Z.
      var bx = obj.X || [1, 0, 0], by = obj.Y || [0, 1, 0], bz = obj.Z || [0, 0, 1];
      d[o + 4] = (obj.x || 0) - ox; d[o + 5] = (obj.y || 0) - oy; d[o + 6] = (obj.z || 0) - oz;
      d[o + 7] = obj.scale || 1;
      d[o + 8] = bx[0]; d[o + 9] = bx[1]; d[o + 10] = bx[2]; d[o + 11] = 0;
      d[o + 12] = by[0]; d[o + 13] = by[1]; d[o + 14] = by[2]; d[o + 15] = 0;
      d[o + 16] = bz[0]; d[o + 17] = bz[1]; d[o + 18] = bz[2]; d[o + 19] = 0;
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
      // у прямоугольника и модели e/f заняты геометрией, поэтому флаг граней — в g.w
      d[o + 31] = obj.faces === 0 ? 0 : 1;
    }
    if (k !== 'plane' && renderer && !noWire) renderer.addWire(obj, index, ox, oy, oz);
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

  // full — переложить заново ВСЁ: после пересборки дерева (начала узлов другие)
  // и после смены вида (цвет статичного тела тоже должен доехать до буфера).
  function packPrims(objects, renderer, count, check, full) {
    var data = renderer.primData;
    var orgs = renderer.treeOrgs;
    var objNode = renderer.treeObjNode;
    if (check) { renderer.packOutside = 0; renderer.packGap = 0; }
    // Начала узлов в дереве хранятся относительно начала СЦЕНЫ (js/scene/tree.js),
    // а луч в шейдере приходит в системе сцены. Но геометрия в объектах — мировые
    // числа, поэтому вычитать надо начало узла В МИРЕ: иначе содержимое уезжает
    // от своей коробки на начало сцены, и отсев режет тела не там (или целиком).
    var so = renderer.treeOrigin || [0, 0, 0];
    var epoch = renderer.packEpoch;
    if (renderer) {
      renderer.wireCount = 0;   // каркасы собираются заново вместе со сценой
      renderer.wireOverflow = 0;
    }

    for (var i = 0; i < count; i++) {
      var o = i * PRIM_FLOATS;
      var obj = i < count - 1 ? objects[i] : FLOOR;   // последнее место — всегда пол
      var ni = objNode ? objNode[i] : -1;
      var ox = so[0], oy = so[1], oz = so[2];
      if (ni >= 0 && orgs) {
        ox += orgs[ni * 3]; oy += orgs[ni * 3 + 1]; oz += orgs[ni * 3 + 2];
      }
      if (obj.dynamic === 0) {
        // статичное тело уже лежит в буфере (метка той же эпохи) — писать нечего.
        // Каркас всё равно досыпаем: у него свой лимит (WIRE_MAX) и свой порядок,
        // а иначе переключатель «рёбра» терял бы линии у неподвижных тел.
        if (!full && obj.__pk === epoch) { renderer.addWire(obj, i, ox, oy, oz); continue; }
        obj.__pk = epoch;
      }
      writePrim(data, o, obj, renderer, i, ox, oy, oz);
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
  }

  // ---- активные ветви: точечная перекладка без пересборки дерева ----
  function packColorU32(c) {
    var r = Math.max(0, Math.min(1, c[0])) * 255 | 0;
    var g = Math.max(0, Math.min(1, c[1])) * 255 | 0;
    var b = Math.max(0, Math.min(1, c[2])) * 255 | 0;
    return ((r << 16) | (g << 8) | b) >>> 0;
  }

  // начало узла объекта в МИРОВЫХ числах (та же формула, что в packPrims)
  function originOf(renderer, i) {
    var orgs = renderer.treeOrgs;
    var objNode = renderer.treeObjNode;
    var so = renderer.treeOrigin || [0, 0, 0];
    var ni = objNode ? objNode[i] : -1;
    var ox = so[0], oy = so[1], oz = so[2];
    if (ni >= 0 && orgs) {
      ox += orgs[ni * 3]; oy += orgs[ni * 3 + 1]; oz += orgs[ni * 3 + 2];
    }
    return [ox, oy, oz];
  }

  // узел дерева → буферы (minMax, aux, orgs) + отметка для частичной пересылки
  function syncNode(renderer, tr, ni) {
    var nd = tr.nodes[ni];
    if (!nd) return;
    var so = renderer.treeOrigin || [0, 0, 0];
    var o = ni * 8;
    var ox = nd.mn[0] - so[0], oy = nd.mn[1] - so[1], oz = nd.mn[2] - so[2];
    var mm = renderer.nodeMinMax;
    mm[o] = ox; mm[o + 1] = oy; mm[o + 2] = oz; mm[o + 3] = nd.depth;
    mm[o + 4] = nd.mx[0] - nd.mn[0];
    mm[o + 5] = nd.mx[1] - nd.mn[1];
    mm[o + 6] = nd.mx[2] - nd.mn[2];
    mm[o + 7] = nd.type;
    tr.orgs[ni * 3] = ox; tr.orgs[ni * 3 + 1] = oy; tr.orgs[ni * 3 + 2] = oz;
    var ax = renderer.nodeAux;
    ax[o] = nd.childBase; ax[o + 1] = nd.childCount;
    ax[o + 2] = nd.progBase; ax[o + 3] = nd.progCount;
    ax[o + 4] = nd.objBase; ax[o + 5] = nd.objCount;
    ax[o + 6] = packColorU32(nd.color); ax[o + 7] = nd.flags >>> 0;
    renderer.markNodeDirty(ni);
  }

  // средний цвет группы по её живым участникам (цвет коробки на расстоянии)
  function nodeColorOf(nd, objects) {
    var cr = 0, cg = 0, cb = 0, cm = 0;
    var gg = nd.groups || [];
    for (var k = 0; k < gg.length; k++) {
      var mem = gg[k].members;
      for (var m = 0; m < mem.length; m++) {
        var o = objects[mem[m]];
        if (!o || o.dead || (o.type || 0) === 1) continue;
        var c = o.color || [0.8, 0.8, 0.8];
        cr += c[0]; cg += c[1]; cb += c[2]; cm += 1;
      }
    }
    if (cm > 0) return [cr / cm, cg / cm, cb / cm];
    return [0.8, 0.8, 0.8];
  }

  // Обновить активные ветви по спискам изменившихся объектов: разморозить пути,
  // пересчитать коробки узлов на месте, переложить только затронутые примитивы и
  // пометить грязные диапазоны для частичной пересылки на GPU.
  GE.packActive = function (renderer, objects, geoList, lookList) {
    var tr = renderer.treeData;
    if (!tr || !tr.nodes) return false;
    var count = renderer.packCount + 1;
    var NF = GE.Tree;
    geoList = geoList || []; lookList = lookList || [];
    var i, k, ni;
    // разморозка: изменение в замороженной ветви будит её и всех родителей до корня
    for (k = 0; k < geoList.length; k++) {
      ni = renderer.treeObjNode ? renderer.treeObjNode[geoList[k]] : -1;
      if (ni >= 0 && (tr.nodes[ni].flags & NF.NF_FROZEN)) renderer.unfreezeBranch(ni);
    }
    var res = geoList.length ? GE.Tree.updateActive(tr, objects, geoList)
      : { nodes: [], prims: [] };
    if (!res) return false;
    // после удаления/восстановления коробки могли поменяться и без geoList
    for (k = 0; k < res.nodes.length; k++) syncNode(renderer, tr, res.nodes[k]);

    // вид (цвет): переписать примитивы и освежить цвет коробок их узлов
    if (lookList.length && renderer.v2) renderer.v2.matDirty = true;
    var seenNode = {};
    for (k = 0; k < lookList.length; k++) {
      i = lookList[k];
      ni = renderer.treeObjNode ? renderer.treeObjNode[i] : -1;
      if (ni < 0 || seenNode[ni]) continue;
      seenNode[ni] = 1;
      var nd = tr.nodes[ni];
      if (!nd) continue;
      nd.color = nodeColorOf(nd, objects);
      syncNode(renderer, tr, ni);
    }

    // примитивы: затронутые сменой начала узла + сами изменившиеся объекты
    var mark = {};
    function put(pi) {
      if (pi < 0 || pi >= count - 1) return;
      var obj = objects[pi];
      if (!obj) return;
      mark[pi] = 1;
      var org = originOf(renderer, pi);
      writePrim(renderer.primData, pi * PRIM_FLOATS, obj, renderer, pi,
        org[0], org[1], org[2], true);
      renderer.markPrimDirty(pi);
    }
    for (k = 0; k < res.prims.length; k++) put(res.prims[k]);
    for (k = 0; k < geoList.length; k++) if (!mark[geoList[k]]) put(geoList[k]);
    for (k = 0; k < lookList.length; k++) if (!mark[lookList[k]]) put(lookList[k]);

    // экранные коробки (js/scene/screen.js): пересчёт по изменённым объектам
    if (geoList.length && GE.Screen && GE.Screen.refresh) {
      GE.Screen.refresh(objects, renderer, tr, geoList);
    }
    return true;
  };

  // Пересобрать программы CSG по живым объектам (после удаления/восстановления):
  // ссылки на мёртвых и отсутствующих пропускаются (js/scene/tree.js → reemitCSG).
  GE.repackCsg = function (renderer, objects) {
    var tr = renderer.treeData;
    if (!tr || !tr.nodes) return false;
    var res = GE.Tree.reemitCSG(tr, objects);
    var n = Math.min(res.csg.length, renderer.csgData.length);
    for (var i = 0; i < n; i++) renderer.csgData[i] = res.csg[i];
    renderer.csgCount = (n >> 1);
    renderer.csgDirty = true;
    renderer.csgVersion = (renderer.csgVersion | 0) + 1;
    for (var k = 0; k < res.changedNodes.length; k++) syncNode(renderer, tr, res.changedNodes[k]);
    return true;
  };

  // Пересобрать записи каркасов/экземпляров моделей (после удаления или движения,
  // когда каркасы есть): дешёвый проход по сцене, только по делу.
  GE.packWires = function (objects, renderer, count) {
    renderer.wireCount = 0;
    renderer.wireOverflow = 0;
    for (var i = 0; i < count; i++) {
      var obj = i < count - 1 ? objects[i] : FLOOR;
      if (obj.dead) continue;
      var org = originOf(renderer, i);
      renderer.addWire(obj, i, org[0], org[1], org[2]);
    }
    renderer.wiresDirty = true;
    renderer.rastDirty = true;
  };

  GE.packScene = function (objects, renderer) {
    renderer.objectsRef = objects;
    var data = renderer.primData;
    var cap = data.length / PRIM_FLOATS;      // сколько тел влезает в буфер
    // + пол: он есть даже в пустой сцене (бенчмарк начинается без сфер — но не без земли).
    // Место под него держим всегда: шейдер считает пол последним примитивом (counts.x - 1),
    // и в переполненном буфере последним должен остаться именно он, а не чужое тело.
    var keep = Math.min(objects.length, Math.max(0, cap - 1));
    var count = keep + 1;

    // 1) ключи кадра — по полям сцены и ДО упаковки: сначала решаем, пересобирать ли
    //    дерево и перекладывать ли всё заново. Сравнивать упакованные числа нельзя:
    //    после пересборки дерева начала узлов меняются, ключ менялся бы вместе с ними
    //    и дерево пересобиралось бы каждый кадр.
    var force = false;
    if (GE.repackAll) { GE.repackAll = false; force = true; }
    if (keep !== renderer.packCount) { renderer.packCount = keep; force = true; }

    // В сцене нет ни одного динамичного тела и состав тот же — по договору меняться
    // нечему: ни упаковки, ни ключей, ни сборки. Это обычный кадр бенчмарка
    // (32 тыс. статичных сфер) и он не стоит ничего. Всё, что сцена меняет пачкой,
    // она объявляет через GE.repackAll (force).
    if (!force && renderer.dynBodies === 0) {
      return { primCount: count, csg: renderer.csgCount,
        nodes: renderer.nodeCount, total: count, cost: renderer.frameCost || 0,
        view: renderer.screenStats || null };
    }

    if (force) renderer.contentSerial = (renderer.contentSerial + 1) >>> 0;
    var keys = hashScene(objects, keep, renderer);
    renderer.dynBodies = keys.dyn;
    // Полная пересборка дерева — только когда меняется состав/структура сцены
    // (GE.repackAll, число тел). Сдвиг активных тел и смена их вида дерево НЕ
    // пересобирают: активные ветви обновляются на месте (GE.packActive), запечённые
    // (frozen) ветви остаются как есть, на GPU уходят только грязные диапазоны.
    var rebuild = force || !renderer.treeData || !renderer.treeData.nodes;
    var lookMoved = force || keys.look !== renderer.lookKey;
    renderer.lookKey = keys.look;
    renderer.geoKey = keys.geo;
    renderer.contentHash = (keys.geo ^ keys.look ^ count ^ renderer.contentSerial) >>> 0;

    if (rebuild) {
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

      var csgN = Math.min(tree.csgInstr * 2, renderer.csgData.length);
      renderer.csgData.set(tree.csg.subarray(0, csgN));

      // начала узлов и система координат сцены переехали: примитивы перекладываются
      // от новых начал сразу же, иначе первый кадр после пересборки был бы смещён
      renderer.treeOrgs = tree.orgs;
      renderer.treeObjNode = tree.objNode;
      renderer.treeOrigin = tree.origin;
      renderer.treeData = tree;   // дерево целиком: активные обновления и API состояния
      renderer.packEpoch += 1;    // начала узлов новые: статичное переложить заново
      renderer.treeBuilds += 1;   // по нему renderer.uploadAll видит, что дерево новое

      renderer.nodeCount = Math.min(tree.count, renderer.maxNodes);
      renderer.csgCount = csgN / 2;
      renderer.treeStats = tree.stats;
      // полная пересылка: и дерево, и примитивы, и программы, и каркасы
      renderer.csgDirty = true;
      renderer.csgVersion = (renderer.csgVersion | 0) + 1;
      renderer.primAll = true;
      renderer.nodeAll = true;
      renderer.wiresDirty = true;
      renderer.rastDirty = true;
      if (renderer.v2) renderer.v2.matDirty = true;
      // экранные данные (js/scene/screen.js): коробки объектов уже посчитаны деревом,
      // здесь только запоминаем их и флаги; сам тест по камере идёт каждый кадр
      if (GE.Screen) GE.Screen.prepare(slice, renderer, tree);
      // цена кадра в условных единицах (js/scene/cost.js): пол тоже всегда трассируется
      renderer.frameCost = (tree.stats.cost || 0) + (GE.Cost ? GE.Cost.of(FLOOR) : 0);
      GE.treeFill = treeFillOf(tree.stats);   // последняя сборка — для отладки
      if (GE.onTreeBuild) { try { GE.onTreeBuild(tree.stats); } catch (e) {} }

      // 2) примитивы: полная раскладка от новых начал узлов
      packPrims(objects, renderer, count, true, true);
    } else {
      var geoCh = keys.geoChanged, lookCh = keys.lookChanged;
      if (geoCh.length || lookCh.length) {
        GE.packActive(renderer, objects, geoCh, lookCh);
        // каркасы и список экземпляров моделей: пересобираем, только если они есть
        var needWires = renderer.wireCount > 0;
        if (!needWires) {
          for (var ci = 0; ci < geoCh.length; ci++) {
            var co = objects[geoCh[ci]];
            if (co && co.kind === 'model') { needWires = true; break; }
          }
        }
        if (needWires) GE.packWires(objects, renderer, count);
      }
    }

    return { primCount: count, csg: renderer.csgCount,
      nodes: renderer.nodeCount, total: count, cost: renderer.frameCost || 0,
      view: renderer.screenStats || null };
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
    // Переключатели отладки в интерфейсе: грани (бит 0), каркас примитивов (бит 1),
    // коробки дерева (бит 2), рёбра сетки (бит 3), 5 — без отсева
    // по размеру, 6 — без теста глубины, 7 — компонент закруглённых линий,
    // 8 — компонент полигонов, 9 — компонент коробок (shaders/wire_*.wgsl). Число листьев НЕ обнуляется: тела прячутся флагом
    // в шейдере (facesOn), поэтому иначе в режиме «только линии» не осталось бы
    // даже каркаса сфер.
    var showFaces = (gfx.faces === undefined || gfx.faces > 0.5) ? 1 : 0;
    // «рёбра» — общий рубильник, под ним три группы линий со своими галочками
    // (js/ui/panels.js): каркас примитивов, рёбра сетки, коробки дерева.
    var edges = (gfx.edges === undefined || gfx.edges > 0.5) ? 1 : 0;
    var wPrims = (edges && (gfx.wirePrims === undefined || gfx.wirePrims > 0.5)) ? 1 : 0;
    // старые рёбра моделей (рейкаст по BVH) — только если их не рисует растеризатор;
    // пара галочек в интерфейсе взаимно исключающая (js/ui/textures.js)
    var wMesh = (edges && gfx.wireMesh > 0.5) ? 1 : 0;
    // растеризатор моделей (шаг 2): грани и рёбра моделей рисует он, биты 10 и 11
    var wRasterFaces = (showFaces &&
      (gfx.facesRaster === undefined || gfx.facesRaster > 0.5) &&
      !(gfx.facesRay > 0.5)) ? 1 : 0;
    var wRasterEdges = (edges &&
      (gfx.edgesRaster === undefined || gfx.edgesRaster > 0.5)) ? 1 : 0;
    // boxes — старое имя того же рубильника (осталось в памяти у тех, кто уже открывал)
    var wBoxes = (edges && (gfx.wireBoxes > 0.5 || gfx.boxes > 0.5)) ? 1 : 0;
    // компоненты прохода рёбер (shaders/wire_round.wgsl, wire_poly.wgsl, wire_box.wgsl):
    // биты 7–9 counts.w разрешают запуск самого компонента (js/gfx/renderer.js →
    // wireCompWanted). Виды тел внутри — прежние биты 1–3.
    var wRound = (edges && (gfx.wireRound === undefined || gfx.wireRound > 0.5)) ? 1 : 0;
    var wPoly = (edges && (gfx.wirePoly === undefined || gfx.wirePoly > 0.5)) ? 1 : 0;
    var wBoxPart = (edges && (gfx.wireBox === undefined || gfx.wireBox > 0.5)) ? 1 : 0;
    var dbg = 0;
    if (gfx.wireCull === 0) dbg |= 32;       // отсев линий по экранному размеру снят
    if (gfx.wireNoDepth === 1) dbg |= 64;    // тест глубины снят: линии сквозь тела
    // сколько записей линий читать: предел — регулятор в отладочном разделе
    var wireN = renderer.wireCount | 0;
    var wireCap = (gfx.wireMax > 0) ? Math.min(Math.round(gfx.wireMax), wireN)
      : Math.min(512, wireN);
    cu[32] = counts.primCount;
    cu[33] = counts.csg;
    // модели читаются для рёбер (треугольники моделей)
    cu[34] = (wPrims || wMesh) ? wireCap : 0;
    cu[35] = (showFaces ? 1 : 0) | (wPrims ? 2 : 0) | (wBoxes ? 4 : 0) |
      (wMesh ? 8 : 0) | (wRound ? 128 : 0) | (wPoly ? 256 : 0) |
      (wBoxPart ? 512 : 0) | (wRasterFaces ? 1024 : 0) | (wRasterEdges ? 2048 : 0) | dbg;

    out[36] = env.exposure;
    out[37] = gfx.shadows > 0.5 ? 1 : 0;
    // [38] — сколько узлов дерева: по нему упираются рёбра коробок (линий)
    out[38] = counts.nodes;
    out[39] = 0;

    // Рубильники проходов: небо, грани и рёбра. Это настройки рендера, не сцены.
    // Грани (бит 0) и рёбра (биты 1–3) — независимые проходы со своими текстурами;
    // objectsOn = есть ли вообще тела (хотя бы один из двух слоёв) — для app.js и отладки.
    renderer.skyOn = gfx.sky === undefined ? true : gfx.sky > 0.5;
    renderer.facesOn = showFaces !== 0;
    // есть ли что рисовать рёбрами: хоть один вид тел И хоть один запущенный компонент
    var wireShapes = (wPrims || wMesh || wBoxes) !== 0;
    var wireComps = (wRound !== 0 && wPrims !== 0) ||
      (wPoly !== 0 && (wPrims !== 0 || wMesh !== 0)) ||
      (wBoxPart !== 0 && wBoxes !== 0);
    renderer.wireOn = (wireShapes && wireComps) || wRasterEdges !== 0;
    renderer.objectsOn = renderer.facesOn || renderer.wireOn;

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
    // .z и .w заняты отладкой линий: порог по экранному размеру (пиксели)
    // и предел числа коробок дерева на пиксель.
    out[52] = gfx.lodCam > 0 ? gfx.lodCam : 1;
    out[53] = gfx.lodShadow > 0 ? gfx.lodShadow : 1;
    out[54] = gfx.edgePx > 0 ? gfx.edgePx : 2;
    out[55] = gfx.boxMax > 0 ? gfx.boxMax : 128;

    // [56..59] — начало координат сцены: шейдер возвращает себе мир там, где он нужен
    // (земля, звёзды, отладочные каркасы), а всё остальное живёт в системе сцены.
    out[56] = org[0];
    out[57] = org[1];
    out[58] = org[2];
    out[59] = 0;

    // Экранные данные объектов: видимость, расстояние до ближайшей грани коробки,
    // экранные прямоугольник и площади коробки/сферы (js/scene/screen.js).
    // Считаются по камере каждый кадр; дерево и коробки уже лежат в renderer.
    if (GE.Screen) counts.view = GE.Screen.update(scene.objects, renderer, camera);

    return counts;
  };
})(window.GE = window.GE || {});
