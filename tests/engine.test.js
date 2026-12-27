import test from 'node:test';
import assert from 'node:assert/strict';
import { angleDiff, distance, toLatLon, toLocal } from '../js/geo.js';
import { focal, horizonY, NEAR, project, projectPolygon } from '../js/projection.js';
import { approachDistance, formatDistance, lanePhrase, parseOsrm, speakDistance, speakLanes } from '../js/route.js';
import { Tracker } from '../js/tracker.js';

const O = { lat: 48.85, lon: 2.35 };
const DEG = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} ≠ ${b} (± ${tol})`);

function random(seed) {
  let a = seed;
  const u = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}

/** Réponse OSRM dont chaque sommet [x, y] intérieur est une manœuvre. */
function osrm(points, { origin = O, speed = 10, patch = {} } = {}) {
  const at = (p) => {
    const g = toLatLon(origin, { x: p[0], y: p[1] });
    return [g.lon, g.lat];
  };
  const bearing = (a, b) => (Math.round(Math.atan2(b[0] - a[0], b[1] - a[1]) / DEG) + 360) % 360;
  const last = points.length - 1;
  let total = 0;
  const steps = points.map((p, i) => {
    const d = i < last ? Math.hypot(points[i + 1][0] - p[0], points[i + 1][1] - p[1]) : 0;
    total += d;
    const before = i ? bearing(points[i - 1], p) : 0;
    const after = i < last ? bearing(p, points[i + 1]) : 0;
    const right = angleDiff(after * DEG, before * DEG) > 0;
    const { maneuver, ...rest } = patch[i] || {};
    return {
      distance: d,
      duration: d / speed,
      name: `rue ${i}`,
      ...rest,
      maneuver: {
        type: i === 0 ? 'depart' : i === last ? 'arrive' : 'turn',
        modifier: i === 0 || i === last ? undefined : right ? 'right' : 'left',
        bearing_before: before,
        bearing_after: after,
        location: at(p),
        ...maneuver,
      },
    };
  });
  return {
    code: 'Ok',
    routes: [{ distance: total, duration: total / speed, geometry: { coordinates: points.map(at) }, legs: [{ steps }] }],
  };
}

const CITY = [[0, 0], [0, 250], [200, 250], [200, 500], [-100, 500], [-100, 750]];

/** Conduit le long de la route ; `each` reçoit la vérité à chaque image. */
function drive(route, { seed = 1, sigma = 3, gyro = true, speedless = false, stops = [], cruise = 12, blackout, bias = 0.003, each, end } = {}) {
  const noise = random(seed);
  const tracker = new Tracker(route);
  const dt = 1 / 30;
  let s = 0;
  let v = 0;
  let ex = 0;
  let ey = 0;
  let wait = 0;
  let nextFix = 0;
  let yaw = route.pointAt(0).heading;
  const pending = [...stops];
  for (let t = 0; t < 900 && s < (end ?? route.length - 1); t += dt) {
    const bend = Math.abs(angleDiff(route.pointAt(s + 18).heading, route.pointAt(s).heading));
    let goal = Math.min(cruise, cruise / (1 + 1.5 * bend));
    if (pending.length && s > pending[0] - (v * v) / 4) goal = 0;
    if (route.length - s < (v * v) / 4) goal = Math.max(1, v - 2 * dt);
    if (pending.length && v < 0.05 && s > pending[0] - 5) {
      wait += dt;
      if (wait > 20) { pending.shift(); wait = 0; }
    }
    v = Math.max(0, v + Math.max(-2.5 * dt, Math.min(2 * dt, goal - v)));
    s += v * dt;
    const p = route.pointAt(s);
    if (gyro) tracker.rotate(angleDiff(p.heading, yaw) + bias * dt + 0.0005 * noise());
    yaw = p.heading;
    tracker.predict(dt);
    if (t >= nextFix) {
      nextFix += 1;
      ex = 0.8 * ex + 0.6 * sigma * noise(); // erreur GPS corrélée dans le temps
      ey = 0.8 * ey + 0.6 * sigma * noise();
      if (!(blackout && t > blackout[0] && t < blackout[1])) {
        const x = 1.9 * Math.cos(p.heading) + ex;
        const y = -1.9 * Math.sin(p.heading) + ey;
        tracker.fix({
          ...toLatLon(p, { x, y }),
          accuracy: 5,
          speed: speedless ? null : Math.max(0, v + 0.2 * noise()),
          heading: speedless || v < 1 ? null : p.heading + 0.05 * noise(),
        });
      }
    }
    each?.({ t, s, v, heading: p.heading, tracker });
  }
  return tracker;
}

const worst = (route, options) => {
  const e = { s: 0, yaw: 0, sum: 0, n: 0 };
  const tracker = drive(route, {
    ...options,
    each: (i) => {
      assert.equal(i.tracker.offRoute, false);
      if (i.t < 5) return;
      e.s = Math.max(e.s, Math.abs(i.tracker.s - i.s));
      e.yaw = Math.max(e.yaw, Math.abs(angleDiff(i.tracker.heading, i.heading)) / DEG);
      e.sum += (i.tracker.s - i.s) ** 2;
      e.n++;
    },
  });
  return { tracker, s: e.s, yaw: e.yaw, rms: Math.sqrt(e.sum / e.n) };
};

test('geo : signes, aller-retour et écart angulaire', () => {
  const p = toLatLon(O, { x: 300, y: -400 });
  assert.ok(p.lon > O.lon && p.lat < O.lat);
  near(distance(O, p), 500, 0.05);
  const back = toLocal(O, p);
  near(back.x, 300, 1e-6);
  near(back.y, -400, 1e-6);
  near(angleDiff(0.1, 2 * Math.PI - 0.1), 0.2, 1e-9);
  near(angleDiff(-3, 3), 2 * Math.PI - 6, 1e-9);
});

const CAM = { x: 5, y: 7, h: 1.3, yaw: 0, pitch: 0, f: 800, cx: 400, cy: 300 };

test('projection : droite, haut et profondeur, quel que soit le cap', () => {
  for (const yaw of [0, 1, Math.PI / 2, -2.5]) {
    const cam = { ...CAM, yaw };
    const at = (forward, right, z) =>
      project(cam, cam.x + forward * Math.sin(yaw) + right * Math.cos(yaw), cam.y + forward * Math.cos(yaw) - right * Math.sin(yaw), z);
    const p = at(20, 2, 0);
    near(p.x, 400 + 80, 1e-6);
    near(p.y, 300 + 52, 1e-6);
    near(p.depth, 20, 1e-9);
    assert.ok(at(20, 0, 3).y < 300);
    assert.equal(at(-5, 0, 0), null);
  }
});

test("projection : l'horizon descend quand la caméra se lève", () => {
  near(horizonY(CAM), 300, 1e-9);
  for (const pitch of [0.2, -0.2]) {
    const cam = { ...CAM, pitch };
    assert.equal(horizonY(cam) > 300, pitch > 0);
    near(project(cam, 5, 1e7, 0).y, horizonY(cam), 0.01);
  }
  near(focal(1000, 90), 500, 1e-9);
});

test('projection : découpe au plan proche', () => {
  const road = [[-2, -10], [2, -10], [2, 30], [-2, 30]].map(([x, y]) => ({ x: CAM.x + x, y: CAM.y + y, z: 0 }));
  const pts = projectPolygon(CAM, road);
  assert.equal(pts.length, 4);
  for (const p of pts) assert.ok(Number.isFinite(p.x + p.y) && p.depth >= NEAR - 1e-9);
  assert.deepEqual(projectPolygon(CAM, road.map((p) => ({ ...p, y: p.y - 100 }))), []);
});

test('route : virages, abscisses et repère local', () => {
  const route = parseOsrm(osrm(CITY));
  assert.deepEqual(route.steps.map((s) => s.kind), ['turn', 'turn', 'turn', 'turn', 'arrive']);
  const [right, left] = route.steps;
  near(right.angle, Math.PI / 2, 0.03);
  near(left.angle, -Math.PI / 2, 0.03);
  assert.equal(right.text, 'À droite');
  assert.equal(right.voice, 'Tournez à droite, rue 1');
  // La manœuvre tombe au sommet de la courbe lissée, à mi-rotation.
  near(route.pointAt(right.s).heading, Math.PI / 4, 0.08);
  assert.ok(distance(route.pointAt(right.s), toLatLon(O, { x: 0, y: 250 })) < 4);
  assert.equal(route.steps.at(-1).s, route.length);
  assert.ok(route.length < 1250 && route.length > 1220);

  const pts = route.ahead(right.s - 40, 80, 1.9);
  near(Math.hypot(pts[0].x, pts[0].y), 0, 1e-9);
  near(pts[5].x, 0, 0.05); // la voie passe sous le véhicule
  assert.ok(pts[5].y > 0 && pts.at(-1).x > 25);
  near(pts.at(-1).s, right.s + 40, 1e-6);
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i].s > pts[i - 1].s);

  const p = toLatLon(O, { x: 6, y: 100 });
  near(route.snap(p).lateral, 6, 0.02);
  near(route.snap(p, 90).s, 100, 0.05);
  near(route.snap(toLatLon(O, { x: -4, y: 100 })).lateral, -4, 0.02);
});

test('route : 500 km, volume borné et distances locales justes', () => {
  const pts = [];
  for (let i = 0; i <= 5000; i++) pts.push([3000 * Math.sin(i / 60), -i * 95]);
  const json = osrm(pts, { speed: 30 });
  const steps = json.routes[0].legs[0].steps;
  steps.forEach((s, i) => { if (i && i < steps.length - 1 && i % 100) s.maneuver.type = 'new name'; s.maneuver.modifier = 'right'; });
  const t0 = performance.now();
  const route = parseOsrm(json);
  assert.ok(performance.now() - t0 < 2000);
  assert.ok(route.s.length < 52000, `${route.s.length} points`);
  for (const step of route.steps.slice(0, -1)) {
    const v = pts[Number(step.name.slice(4))];
    assert.ok(distance(route.pointAt(step.s), toLatLon(O, { x: v[0], y: v[1] })) < 2);
  }
  const s = route.length - 5000;
  const b = route.ahead(s, 100, 0).at(-1);
  near(Math.hypot(b.x, b.y), distance(route.pointAt(s), route.pointAt(s + 100)), 0.05);
  near(route.snap(route.pointAt(s), s + 60).s, s, 0.5);
});

test('route : croisement et tronçon parallèle', () => {
  // Boucle qui recoupe son début en (0, 100), puis longe à 15 m l'aller.
  const route = parseOsrm(osrm([[0, 0], [0, 300], [200, 300], [200, 100], [-100, 100], [-100, 0]]));
  const cross = toLatLon(O, { x: 1, y: 101 });
  near(route.snap(cross, 95).s, 101, 1);
  assert.ok(route.snap(cross, 870).s > 850);
  const hairpin = parseOsrm(osrm([[0, 0], [0, 200], [15, 200], [15, 0]]));
  for (let y = 0; y < 170; y += 5) near(hairpin.snap(toLatLon(O, { x: 9, y }), y + 6).s, y, 3);
  drive(route, { each: ({ s, t, tracker }) => t > 3 && near(tracker.s, s, 15) });
});

test('textes : tous les types OSRM', () => {
  const one = (maneuver, rest = {}) => {
    const route = parseOsrm(osrm([[0, 0], [0, 200], [200, 200]], { patch: { 1: { ...rest, maneuver } } }));
    return route.steps.length > 1 ? route.steps[0] : null;
  };
  const cases = [
    [{ type: 'turn' }, {}, 'turn', 'Tournez à droite, rue 1'],
    [{ type: 'turn' }, { name: '' }, 'turn', 'Tournez à droite'],
    [{ type: 'turn' }, { name: '', ref: 'D 7;E 5' }, 'turn', 'Tournez à droite, D 7'],
    [{ type: 'turn', modifier: 'uturn' }, { name: '' }, 'turn', 'Faites demi-tour'],
    [{ type: 'continue', modifier: 'right' }, {}, 'turn', 'Tournez à droite, rue 1'],
    [{ type: 'end of road', modifier: 'right' }, {}, 'turn', 'Au bout de la route, tournez à droite, rue 1'],
    [{ type: 'fork', modifier: 'slight left' }, { name: 'A 6', destinations: 'A 6: Lyon, Évry' }, 'fork', 'Restez à gauche, direction Lyon, A 6'],
    [{ type: 'merge', modifier: 'slight left' }, { name: 'A 6' }, 'merge', 'Insérez-vous à gauche, A 6'],
    [{ type: 'on ramp', modifier: 'slight right' }, { name: '' }, 'fork', 'Prenez la bretelle à droite'],
    [{ type: 'off ramp', modifier: 'slight right' }, { name: '', exits: '12' }, 'fork', 'Prenez la sortie 12 à droite'],
    [{ type: 'roundabout', exit: 2 }, {}, 'roundabout', 'Au rond-point, prenez la deuxième sortie, rue 1'],
    [{ type: 'rotary', exit: 1 }, { name: '' }, 'roundabout', 'Au rond-point, prenez la première sortie'],
    [{ type: 'roundabout turn', modifier: 'right' }, { name: '' }, 'roundabout', 'Au rond-point, tournez à droite'],
    [{ type: 'exit roundabout', modifier: 'right' }, { name: '' }, 'roundabout', 'Sortez du rond-point'],
  ];
  for (const [maneuver, rest, kind, voice] of cases) {
    const step = one(maneuver, rest);
    assert.equal(step.voice, voice);
    assert.equal(step.kind, kind);
  }
  assert.equal(one({ type: 'roundabout', exit: 2 }).text, 'Au rond-point, 2e sortie');
  assert.equal(one({ type: 'roundabout', exit: 2 }).exit, 2);
  assert.ok(one({ type: 'fork', modifier: 'slight left' }).angle < 0);
  assert.equal(one({ type: 'notification' }), null);
  assert.equal(one({ type: 'new name', modifier: 'straight', bearing_after: 3 }), null);
  assert.equal(one({ type: 'continue', modifier: 'straight', bearing_after: 3 }), null);
  assert.throws(() => parseOsrm({ code: 'NoRoute' }), /itinéraire/);
});

test('textes : distances', () => {
  assert.deepEqual([0, 7, 118, 994, 998, 1420, 1990, 12400].map(formatDistance),
    ['0 m', '7 m', '120 m', '990 m', '1 km', '1,4 km', '2 km', '12 km']);
  assert.deepEqual([4, 62, 210, 990, 1420, 2000].map(speakDistance),
    ['10 mètres', '60 mètres', '200 mètres', '1 kilomètre', '1,4 kilomètre', '2 kilomètres']);
});

const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
for (const [label, options, maxS, maxYaw] of [
  ['complet', {}, 9, 12],
  ['sans gyroscope', { gyro: false }, 11, 80],
  ['sans vitesse ni cap GPS', { speedless: true }, 25, 20],
  ['sans vitesse ni gyroscope', { speedless: true, gyro: false }, 25, 95],
]) {
  test(`parcours bruité : ${label}`, (t) => {
    const route = parseOsrm(osrm(CITY));
    const runs = seeds.map((seed) => worst(route, { ...options, seed, stops: [240, 600] }));
    const s = Math.max(...runs.map((r) => r.s));
    const yaw = Math.max(...runs.map((r) => r.yaw));
    t.diagnostic(`s : max ${s.toFixed(1)} m, eqm ${Math.max(...runs.map((r) => r.rms)).toFixed(1)} m ; cap : max ${yaw.toFixed(1)}°`);
    for (const r of runs) {
      assert.ok(r.tracker.arrived);
      assert.equal(r.tracker.next().step.kind, 'arrive');
    }
    assert.ok(s < maxS, `s ${s}`);
    assert.ok(yaw < maxYaw, `cap ${yaw}`);
  });
}

test("à l'arrêt, rien ne dérive", () => {
  const route = parseOsrm(osrm(CITY));
  for (const speed of [0.3, null]) {
    const noise = random(4);
    const tracker = new Tracker(route);
    const heading = tracker.heading;
    let s0 = null;
    for (let i = 0; i < 120; i++) {
      const p = toLatLon(O, { x: 3 * noise(), y: 100 + 3 * noise() });
      tracker.fix({ ...p, accuracy: 8, speed, heading: noise() });
      s0 ??= tracker.s;
      for (let k = 0; k < 30; k++) {
        tracker.rotate(0.005 / 30);
        tracker.predict(1 / 30);
      }
    }
    near(tracker.s, s0, 8, `vitesse ${speed}`);
    near(tracker.heading, heading, 0.02);
    assert.equal(tracker.speed, 0);
  }
});

test('tunnel : estime puis ralentissement, reprise au retour du GPS', () => {
  const route = parseOsrm(osrm([[0, 0], [0, 3000]]));
  const tracker = new Tracker(route);
  tracker.fix({ ...route.pointAt(100), accuracy: 5, speed: 20, heading: 0 });
  tracker.predict(10);
  near(tracker.s, 300, 1);
  assert.equal(tracker.speed, 20);
  tracker.predict(60);
  assert.equal(tracker.speed, 0);
  assert.ok(tracker.s < 520, `${tracker.s}`);
  tracker.fix({ ...route.pointAt(1300), accuracy: 5, speed: 20, heading: 0 });
  near(tracker.s, 1300, 1);
  assert.equal(tracker.offRoute, false);
});

test('hors itinéraire : trois points, jamais un point aberrant', () => {
  const route = parseOsrm(osrm(CITY));
  const tracker = new Tracker(route);
  const send = (x, y, accuracy = 5) => {
    tracker.fix({ ...toLatLon(O, { x, y }), accuracy, speed: 10, heading: 0 });
    tracker.predict(1);
  };
  for (let y = 0; y <= 100; y += 10) send(2, y);
  send(120, 110);
  assert.equal(tracker.offRoute, false);
  near(tracker.s, 120, 4);
  send(2, 120);
  send(80, 130, 50); // loin, mais dans l'imprécision annoncée
  send(-90, 140);
  send(-90, 150);
  assert.equal(tracker.offRoute, false);
  send(-90, 160);
  assert.equal(tracker.offRoute, true);
  send(2, 170);
  assert.equal(tracker.offRoute, false);
  near(tracker.s, 180, 4);
});

test("arrivée et boucle : le départ n'est pas pris pour l'arrivée", () => {
  const route = parseOsrm(osrm([[0, 0], [0, 200], [200, 200], [200, 0], [0, 0]]));
  const tracker = new Tracker(route);
  tracker.fix({ ...toLatLon(O, { x: 2, y: -1 }), accuracy: 5, speed: 0, heading: null });
  assert.equal(tracker.arrived, false);
  assert.ok(tracker.s < 5);
  near(tracker.remaining().duration, 80, 1);
  let when = null;
  drive(route, { each: ({ s, tracker: k }) => { if (k.arrived) when ??= s; } });
  near(route.length - when, 20, 20);
});

test('prochaine manœuvre : distance décroissante, puis la suivante', () => {
  const route = parseOsrm(osrm(CITY));
  const seen = [];
  drive(route, {
    each: ({ tracker }) => {
      const { step, distance: d } = tracker.next();
      assert.ok(d >= 0);
      if (seen.at(-1) !== step) seen.push(step);
    },
  });
  assert.deepEqual(seen, route.steps);
});

const MODES = [['cap GPS', false], ['déplacement seul', true]];

test('contresens : hors itinéraire, puis retour dans le bon sens', () => {
  const route = parseOsrm(osrm([[0, 0], [0, 600], [300, 600]]));
  for (const [label, blind] of MODES) {
    // Dès le départ (la voiture s'éloigne derrière le premier point), puis en plein parcours.
    for (const from of [0, 300]) {
      for (const seed of seeds) {
        const noise = random(seed);
        const tracker = new Tracker(route);
        let y = from;
        let fixes = 0;
        const go = (v) => {
          y += v;
          tracker.predict(1);
          tracker.fix({
            ...toLatLon(O, { x: -2 + 2 * noise(), y: y + 2 * noise() }),
            accuracy: 5,
            speed: blind ? null : Math.abs(v),
            heading: blind ? null : v < 0 ? Math.PI : 0,
          });
        };
        tracker.fix({ ...toLatLon(O, { x: 0, y }), accuracy: 5, speed: blind ? null : 0, heading: null });
        // Le cap GPS doit d'abord être confirmé par un vrai recul : un point de plus à 5 m/s.
        while (!tracker.offRoute && fixes < 20) { go(-5); fixes++; }
        assert.ok(fixes >= 4 && fixes <= (blind ? 8 : 5), `${label}, départ ${from}, tirage ${seed} : ${fixes} points`);
        go(-5);
        assert.equal(tracker.offRoute, true, 'reste hors itinéraire tant que le sens est mauvais');
        for (let i = 0; i < 12; i++) go(8);
        assert.equal(tracker.offRoute, false, `${label}, retour`);
      }
    }
  }
});

test('contresens : ni virage, ni demi-tour demandé, ni lacet, ni tour de rond-point', () => {
  const quiet = { maneuver: { type: 'notification' } };
  const ring = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 12) * Math.PI; // entrée au sud, sens antihoraire, un tour complet
    return [18 * Math.sin(a), 218 - 18 * Math.cos(a)];
  });
  const circle = [[0, 0], ...ring, [2, 200], [2, 0]];
  const routes = {
    ville: osrm(CITY),
    'demi-tour': osrm([[0, 0], [0, 250], [0, 0], [200, 0]], { patch: { 1: { maneuver: { type: 'continue', modifier: 'uturn' } } } }),
    lacets: osrm([[0, 0], [0, 200], [14, 200], [14, 0], [28, 0], [28, 200]], { patch: { 1: quiet, 2: quiet, 3: quiet, 4: quiet } }),
    'rond-point': osrm(circle, {
      patch: Object.fromEntries(circle.slice(1, -1).map((_, i) => [i + 1, i ? quiet : { maneuver: { type: 'roundabout', exit: 4 } }])),
    }),
  };
  for (const [name, json] of Object.entries(routes)) {
    const route = parseOsrm(json);
    for (const [label, speedless] of MODES) {
      for (const gyro of [true, false]) {
        for (const seed of seeds) {
          drive(route, { seed, speedless, gyro, each: ({ tracker, s }) => assert.equal(tracker.offRoute, false, `${name}, ${label}, tirage ${seed}, s ${s}`) });
        }
      }
    }
  }
});

test('carrefour : voies, branches et carrefour voisin lus dans OSRM, repli propre sans eux', () => {
  const json = osrm(CITY);
  assert.deepEqual({ lanes: parseOsrm(json).steps[0].lanes, branches: parseOsrm(json).steps[0].branches }, { lanes: null, branches: [] });
  const steps = json.routes[0].legs[0].steps, loc = steps[1].maneuver.location;
  const lane = (valid, ...indications) => ({ valid, indications });
  // Arrivée vers le nord, cinq branches ; une rue en sens interdit ne compte pas.
  steps[1].intersections = [{ location: loc, bearings: [0, 40, 90, 180, 290, 330], entry: [true, true, true, false, false, true], in: 3, out: 2,
    lanes: [lane(false, 'left'), lane(true, 'straight', 'right'), lane(true, 'right')] },
  { location: [loc[0] + 0.0003, loc[1]], bearings: [0, 90, 270], entry: [true, true, false], in: 2, out: 1 }];
  const k = parseOsrm(json).steps[0];
  assert.deepEqual(k.branches.map((b) => Math.round(b / DEG)), [-30, 0, 40]);
  near(k.out, Math.PI / 2, 1e-6);
  assert.deepEqual(k.lanes.map((l) => l.valid), [false, true, true]);
  near(k.clearance, 22, 1);
  assert.equal(lanePhrase(k.lanes), '2 voies de droite');
  for (const bad of [{}, { bearings: 'x', in: 0, out: 9, lanes: [null] }, { bearings: [0], in: 0, out: 0, lanes: 3 }]) {
    steps[1].intersections = [bad];
    assert.deepEqual(parseOsrm(json).steps[0].lanes, null);
  }
  steps[1].intersections = null;
  assert.deepEqual(parseOsrm(json).steps[0].branches, []);
});

test('voies en français, et distance de préparation', () => {
  const l = (t) => [...t].map((c) => ({ valid: c === '1', indications: [] }));
  assert.equal(lanePhrase(l('0011')), '2 voies de droite');
  assert.equal(lanePhrase(l('100')), 'voie de gauche');
  assert.equal(lanePhrase(l('010')), 'voie du milieu');
  assert.equal(lanePhrase(l('0100')), '2e voie en partant de la gauche');
  for (const t of ['11', '101', '000']) assert.equal(lanePhrase(l(t)), '');
  assert.equal(speakLanes(l('001')), 'prenez la voie de droite');
  assert.equal(speakLanes(l('0100')), 'prenez la deuxième voie en partant de la gauche');
  assert.equal(approachDistance(10), 120); assert.equal(approachDistance(33), 800);
});
