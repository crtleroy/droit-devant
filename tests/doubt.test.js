// Virage raté, mauvaise rue, départ à l'envers : le doute doit venir vite, et jamais quand on suit la route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { angleDiff, toLatLon } from '../js/geo.js';
import { parseOsrm } from '../js/route.js';
import { Tracker } from '../js/tracker.js';
import { Sim } from '../js/sim.js';

const O = { lat: 48.85, lon: 2.35 };
function random(seed) {
  let a = seed * 7919 + 1;
  const u = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}
/** Itinéraire ; `turns` : indices des sommets qui sont des manœuvres. */
function route(points, turns = []) {
  const ll = ([x, y]) => { const p = toLatLon(O, { x, y }); return [p.lon, p.lat]; };
  const deg = (a, b) => ((Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI + 360) % 360;
  const len = (i, j) => { let d = 0; for (let k = i; k < j; k++) d += Math.hypot(points[k + 1][0] - points[k][0], points[k + 1][1] - points[k][1]); return d; };
  const last = points.length - 1, idx = [0, ...turns, last];
  const steps = idx.map((i, n) => {
    const b = i ? deg(points[i - 1], points[i]) : 0, a = i < last ? deg(points[i], points[i + 1]) : b;
    const diff = ((a - b + 540) % 360) - 180, soft = Math.abs(diff) < 20;
    return { distance: n < idx.length - 1 ? len(i, idx[n + 1]) : 0, duration: 1, name: `rue ${n}`, maneuver: { type: !i ? 'depart' : i === last ? 'arrive' : soft ? 'fork' : 'turn', modifier: `${soft ? 'slight ' : ''}${diff > 0 ? 'right' : 'left'}`, bearing_before: b, bearing_after: a, location: ll(points[i]) } };
  });
  return parseOsrm({ code: 'Ok', routes: [{ distance: len(0, last), duration: 100, geometry: { coordinates: points.map(ll) }, legs: [{ steps }] }] });
}

/** Roule le long de `truth` pendant que le tracker suit `plan`. Bruit GPS corrélé, cap GPS en retard. */
function follow(plan, truth, { seed, gyro, cruise = 11, sigma = 4, lag = 0.7, until, badCourse = () => 0 } = {}) {
  const noise = random(seed), tracker = new Tracker(plan), dt = 1 / 30, seen = [];
  let s = 0, v = 0, ex = noise() * sigma, ey = noise() * sigma, next = 0, yaw = truth.pointAt(0).heading;
  const past = [];
  for (let t = 0; t < 400 && s < (until ?? truth.length - 30); t += dt) {
    let limit = cruise;
    for (let d = 0; d < 40; d += 4) { const k = Math.abs(angleDiff(truth.pointAt(s + d + 3).heading, truth.pointAt(s + d - 3).heading)) / 6; if (k > 0.01) limit = Math.min(limit, Math.sqrt((2.5 / k) + 5 * d)); }
    v = Math.max(2, Math.min(limit, v + 2 * dt)); s += v * dt;
    const p = truth.pointAt(s), k = Math.exp(-dt / 8), q = Math.sqrt(1 - k * k) * sigma;
    ex = ex * k + noise() * q; ey = ey * k + noise() * q;
    past.push(p.heading);
    if (gyro) { tracker.rotate(angleDiff(p.heading, yaw)); yaw = p.heading; }
    tracker.predict(dt);
    if (t >= next) {
      next += 1;
      const late = past[Math.max(0, past.length - 1 - Math.round(lag / dt))];
      const right = [Math.cos(p.heading) * 1.9, -Math.sin(p.heading) * 1.9];
      const f = toLatLon(p, { x: ex + right[0], y: ey + right[1] });
      tracker.fix({ ...f, accuracy: sigma + 1.5 + Math.abs(noise()), speed: Math.max(0, v + noise() * 0.3), heading: late + noise() * 0.08 + badCourse(t) });
      seen.push({ t, s, doubt: tracker.doubt, suspect: tracker.suspect, wrongWay: tracker.wrongWay, off: tracker.offRoute, uturnless: !tracker.wrongWay });
    }
  }
  return { tracker, seen };
}

const arc = (cx, cy, r, from, to, n = 12) => Array.from({ length: n + 1 }, (_, i) => { const a = from + ((to - from) * i) / n; return [cx + r * Math.sin(a), cy + r * Math.cos(a)]; });
const PI = Math.PI;
const LEGIT = {
  'ville en angles droits': route([[0, 0], [0, 150], [90, 150], [90, 260], [30, 260], [30, 400], [200, 400]], [1, 2, 3, 4, 5]),
  'virage serré à 150°': route([[0, 0], [0, 200], [60, 95], [160, 95]], [1, 2]),
  'lacets de montagne': route([[0, 0], [0, 100], ...arc(12, 100, 12, -PI / 2, PI / 2), [24, 20], ...arc(36, 20, 12, -PI / 2, -3 * PI / 2), [48, 140], ...arc(60, 140, 12, -PI / 2, PI / 2), [72, 0]]),
  'rond-point, troisième sortie': route([[0, 0], [0, 100], ...arc(0, 118, 18, PI, -PI / 2, 14), [-200, 118]], [1]),
  'route sinueuse': route(Array.from({ length: 160 }, (_, i) => [35 * Math.sin(i / 7), i * 5])),
  'demi-tour prévu': route([[0, 0], [0, 200], [8, 200], [8, 20]], [1]),
};

for (const [name, r] of Object.entries(LEGIT)) {
  test(`doute : aucun faux positif, ${name}`, () => {
    let doubts = 0, suspects = 0, fixes = 0;
    for (let seed = 1; seed <= 30; seed++) for (const gyro of [true, false]) {
      const { seen } = follow(r, r, { seed, gyro, sigma: 3 + (seed % 3) });
      fixes += seen.length;
      doubts += seen.filter((x) => x.doubt || x.wrongWay).length;
      suspects += seen.filter((x) => x.suspect).length;
    }
    assert.equal(doubts, 0, `${doubts} doutes sur ${fixes} points`);
    assert.ok(suspects / fixes < 0.02, `${suspects} soupçons sur ${fixes}`);
  });
}

test('doute : aucun faux positif dans la démo', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const sim = new Sim(seed), tr = new Tracker(parseOsrm(sim.osrm));
    while (!sim.done) { sim.step(1 / 30); tr.rotate(sim.takeRotation()); tr.predict(1 / 30); const f = sim.takeFix(); if (f) tr.fix(f); assert.equal(tr.doubt, false, `tirage ${seed}, s=${sim.s}`); }
  }
});

const missed = (cruise) => {
  const plan = route([[0, 0], [0, 200], [300, 200]], [1]), truth = route([[0, 0], [0, 500]]);
  let worst = 0;
  for (let seed = 1; seed <= 30; seed++) for (const gyro of [true, false]) {
    const { seen } = follow(plan, truth, { seed, gyro, cruise, until: 330 });
    const cross = seen.find((x) => x.s >= 200), first = seen.find((x) => x.doubt);
    assert.ok(first, 'détecté'); assert.ok(first.s > 195, 'pas avant le carrefour');
    worst = Math.max(worst, first.t - cross.t);
  }
  return worst;
};
test('doute : virage raté reconnu en moins de 4 s, avec ou sans gyroscope', () => {
  for (const v of [8, 11, 14]) { const w = missed(v); assert.ok(w <= 4, `${v} m/s : ${w.toFixed(1)} s`); }
});

test('doute : mauvais côté au carrefour, puis plus de doute une fois revenu', () => {
  const plan = route([[0, 0], [0, 200], [300, 200]], [1]);
  for (let seed = 1; seed <= 20; seed++) {
    const wrong = follow(plan, route([[0, 0], [0, 200], [-200, 200]]), { seed, gyro: seed % 2 === 0, until: 260 });
    assert.ok(wrong.tracker.doubt || wrong.tracker.offRoute);
    const back = follow(plan, route([[0, 0], [0, 200], [-60, 200], [-60, 208], [250, 208]]), { seed, gyro: seed % 2 === 0, until: 450 });
    assert.equal(back.tracker.doubt, false);
  }
});

test('doute : départ à l\'envers reconnu comme contresens', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { seen } = follow(route([[0, 0], [0, 400]]), route([[0, 0], [0, -400]]), { seed, gyro: true, until: 60 });
    assert.ok(seen.some((x) => x.wrongWay), `tirage ${seed}`);
  }
});

test('gyroscope : une rotation nulle est une mesure, pas une absence de capteur', () => {
  const tr = new Tracker(route([[0, 0], [0, 100], [300, 100]], [1]));
  tr.fix({ ...O, accuracy: 5, speed: 10, heading: 0 });
  // On va tout droit au lieu de tourner : le gyroscope le dit, le cap ne doit pas suivre le tracé.
  for (let i = 0; i < 30 * 12; i++) { tr.rotate(0); tr.predict(1 / 30); }
  assert.ok(tr.s > 110 && Math.abs(tr.heading) < 0.5, `cap ${tr.heading}`);
  tr.rotate(null); tr.rotate(NaN);
  assert.ok(Number.isFinite(tr.heading));
});

test('caps GPS faux de 120° à 180° pendant 3 à 10 s : la position avance, on ne dit rien', () => {
  const plan = route([[0, 0], [0, 600], [300, 600]], [1]);
  for (let seed = 1; seed <= 30; seed++) for (const cruise of [6, 11, 25]) {
    const wrong = ((120 + (seed % 3) * 30) * Math.PI) / 180, long = 3 + (seed % 8);
    const { seen } = follow(plan, plan, { seed, gyro: seed % 2 === 0, cruise, until: 500, badCourse: (t) => (t > 12 && t < 12 + long ? wrong : 0) });
    assert.ok(seen.every((x) => !x.doubt && !x.wrongWay && !x.off), `tirage ${seed}, ${cruise} m/s`);
  }
});

// Autoroute : sortie à droite qui s'écarte doucement, puis tourne franchement.
const bend = (x0, y0, a0, a1, len, sign = 1) => { const out = []; let x = x0, y = y0; for (let d = 0; d < len; d += 20) { const a = sign * (a0 + ((a1 - a0) * d) / len); x += 20 * Math.sin(a); y += 20 * Math.cos(a); out.push([x, y]); } return out; };
const wave = (y) => 60 * Math.sin(y / 500);
const straight = route([[0, 0], [0, 800], [0, 3000]], [1]);
const exit = route([[0, 0], [0, 800], ...bend(0, 800, 0.12, 0.9, 500)], [1]);
const early = route([[0, 0], [0, 600], [3.5, 660], [3.5, 780], ...bend(5, 790, 0.12, 0.9, 500)], []);
const curvy = route(Array.from({ length: 150 }, (_, i) => [wave(i * 20), i * 20]), [40]);

test('sortie d\'autoroute ratée : reconnue en moins de 6 s à 80, 108 et 130 km/h', () => {
  let worst = 0, sum = 0, n = 0;
  for (const cruise of [22, 30, 36]) for (let seed = 1; seed <= 30; seed++) for (const [plan, truth] of [[exit, straight], [straight, exit]]) {
    const { seen } = follow(plan, truth, { seed, gyro: seed % 2 === 0, cruise, sigma: 3 + (seed % 3), until: 1250 });
    const cross = seen.find((x) => x.s >= 800), first = seen.find((x) => x.doubt || x.off);
    assert.ok(first && first.s > 780, `tirage ${seed} ${cruise}`);
    const late = first.t - cross.t; worst = Math.max(worst, late); sum += late; n++;
  }
  if (process.env.VERBOSE) console.log('PIRE', worst, sum / n);
  assert.ok(worst <= 6, `pire cas ${worst.toFixed(1)} s, moyenne ${(sum / n).toFixed(1)} s`);
});

test('fourche bien prise : aucun faux positif, même voie quittée tôt ou autoroute courbe', () => {
  let bad = 0, hush = 0, all = 0;
  for (const cruise of [14, 25, 36]) for (let seed = 1; seed <= 40; seed++) for (const [plan, truth] of [[exit, exit], [exit, early], [straight, straight], [curvy, curvy]]) {
    const { seen } = follow(plan, truth, { seed, gyro: seed % 2 === 0, cruise, sigma: 3 + (seed % 4) });
    bad += seen.filter((x) => x.doubt || x.off).length; hush += seen.filter((x) => x.suspect).length; all += seen.length;
  }
  assert.equal(bad, 0, `${bad} faux doutes sur ${all}`);
  assert.ok(hush / all < 0.02, `${hush} silences sur ${all}`);
});
