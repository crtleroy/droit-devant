// Voie à prendre avant une sortie, et confirmation de la branche après.
import test from 'node:test';
import assert from 'node:assert/strict';
import { laneNeed, readLane, LaneGuide } from '../js/lanes.js';
import { parseOsrm } from '../js/route.js';
import { Tracker } from '../js/tracker.js';
import { toLatLon } from '../js/geo.js';

const lanes = (s) => [...s].map((c) => ({ valid: c === '1', indications: [] }));
const exit = { kind: 'fork', angle: 0.1, s: 600, lanes: lanes('0001') };
const right = (n) => ({ edges: { fromLeft: null, fromRight: n, confidence: 0.7 } });

test('voies : ce que demande la manœuvre', () => {
  assert.equal(laneNeed(exit, 28).side, 1);
  assert.equal(laneNeed({ ...exit, lanes: lanes('1000') }, 28).side, -1);
  assert.equal(laneNeed({ ...exit, lanes: lanes('0110') }, 28).side, 0);
  assert.equal(laneNeed({ ...exit, lanes: lanes('1111') }, 28), null);
  assert.equal(laneNeed({ ...exit, lanes: null }, 28).side, 1, 'bretelle sans donnée de voies');
  assert.equal(laneNeed({ ...exit, lanes: null }, 9), null, 'fourche de ville');
});

test('voies : lecture depuis le bord où se trouve la sortie', () => {
  const need = laneNeed(exit, 28);
  assert.equal(readLane(need, right(1)), 'good');
  assert.deepEqual(readLane(need, right(3)), { change: 2 });
  assert.equal(readLane(need, { edges: null, lanes: null }), null);
  assert.equal(readLane(need, { edges: { fromLeft: 2, fromRight: null } }), null, 'le mauvais bord ne dit rien');
  assert.equal(readLane(laneNeed({ ...exit, lanes: lanes('0011') }, 28), right(2)), 'good');
  assert.deepEqual(readLane(need, { edges: { fromLeft: 2, fromRight: null } }, true), { change: 2 }, 'sauf sur voie rapide');
  assert.equal(readLane(need, { edges: { fromLeft: 4, fromRight: null } }, true), 'good');
  assert.deepEqual(readLane(laneNeed({ ...exit, lanes: lanes('1000') }, 28), { edges: { fromLeft: 2, fromRight: 1 } }), { change: -1 });
});

/** Approche à vitesse constante ; read(distance) = analyse reçue à ce moment. */
function approach(step, read, speed = 28, from = 600) {
  const g = new LaneGuide(), log = [];
  for (let t = 0; from - speed * t > 0; t += 0.1) {
    const distance = from - speed * t;
    g.update({ step, distance, speed }, t);
    const v = read(distance); if (v) g.view(v, t);
    log.push({ distance, ...g.update({ step, distance, speed }, t) });
  }
  return { at: (d) => log.find((l) => l.distance <= d), log };
}

test('voies : doute, bonne voie, mauvaise voie, trop tard', () => {
  const blind = approach(exit, () => null);
  assert.ok(blind.log.every((l) => l.state === 'doubt' && l.side === 0 && l.fast), 'sans lecture : jamais affirmé, jamais poussé d\'un côté, jamais « trop tard »');
  assert.equal(approach(exit, () => right(1)).at(300).state, 'good');
  const wrong = approach(exit, () => right(3));
  assert.deepEqual([wrong.at(300).state, wrong.at(300).side], ['bad', 1]);
  assert.deepEqual([wrong.at(100).state, wrong.at(100).side], ['late', 0]);
  const moved = approach(exit, (d) => right(d > 300 ? 2 : 1));
  assert.equal(moved.at(290).state, 'bad', 'une seule image ne suffit pas à rassurer');
  assert.equal(moved.at(200).state, 'good');
  const late = approach(exit, (d) => right(d > 70 ? 2 : 1));
  assert.equal(late.at(75).state, 'late'); assert.equal(late.at(20).state, 'good', 'rabattu à temps malgré tout');
  assert.equal(approach(exit, (d) => (d > 400 ? right(1) : null)).at(200).state, 'doubt', 'une vieille lecture ne vaut plus');
});

test('voies : bonne voie acquise, une lecture contraire près de la sortie ne fait pas renoncer', () => {
  const flicker = approach(exit, (d) => right(d < 45 && d > 5 ? 2 : 1));
  assert.ok(flicker.log.filter((l) => l.distance < 400).every((l) => l.state === 'good'));
  const left = approach(exit, (d) => right(d > 300 ? 1 : 2));
  assert.deepEqual([left.at(200).state, left.at(200).side], ['bad', 1], 'vraiment sorti de la bonne voie');
  assert.ok(left.log.every((l) => l.state !== 'late'));
});

test('voies : rien à dire tant que la sortie est loin', () => {
  const g = new LaneGuide();
  assert.equal(g.update({ step: exit, distance: 1900, speed: 28 }, 0).state, 'free');
  assert.equal(g.update({ step: exit, distance: 700, speed: 28 }, 1).state, 'doubt');
});

test('voies : en ville, jamais poussé vers la gauche ni déclaré trop tard', () => {
  const left = { kind: 'turn', angle: -1.5, s: 600, lanes: lanes('100') };
  const a = approach(left, () => ({ edges: { fromLeft: 3, fromRight: 1 } }), 10, 110);
  assert.ok(a.log.every((l) => l.side === 0 && l.state === 'doubt'));
  const r = approach({ kind: 'turn', angle: 1.5, s: 600, lanes: lanes('001') }, () => right(2), 10, 200);
  assert.ok(r.log.every((l) => l.state !== 'late'));
});

// ---- Après la fourche : bretelle à 6° à 600 m, autre branche tout droit
const O = { lat: 45.7, lon: 5 }, A = 0.105;
function road() {
  const P = [[0, 0], [0, 600], [Math.sin(A) * 900, 600 + Math.cos(A) * 900]].map(([x, y]) => { const q = toLatLon(O, { x, y }); return [q.lon, q.lat]; });
  const deg = A * 180 / Math.PI;
  const step = (type, at, distance, b0, b1, more) => ({ distance, duration: distance / 28, name: 'A', maneuver: { type, modifier: type === 'off ramp' ? 'slight right' : undefined, location: P[at], bearing_before: b0, bearing_after: b1 }, intersections: [{ location: P[at], ...more }] });
  return parseOsrm({ code: 'Ok', routes: [{ distance: 1500, duration: 54, geometry: { type: 'LineString', coordinates: P }, legs: [{ steps: [
    step('depart', 0, 600, 0, 0, {}), step('off ramp', 1, 900, 0, deg, { bearings: [0, 6, 180], entry: [true, true, false], in: 2, out: 1 }), step('arrive', 2, 0, deg, 0, {})] }] }] });
}
function drive(taken, seed, { noise = 2, speed = 28 } = {}) {
  let r = seed; const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  const t = new Tracker(road()); let ex = 0, ey = 0, sure = null, caught = null;
  for (let s = 200; s < 1300; s += speed) {
    ex = ex * 0.9 + rnd() * noise; ey = ey * 0.9 + rnd() * noise;
    const d = Math.max(0, s - 600), on = taken && d > 0;
    const p = toLatLon(O, { x: 1.75 + ex + (on ? Math.sin(A) * d : 0), y: Math.min(s, 600) + ey + (on ? Math.cos(A) * d : d) });
    t.fix({ ...p, accuracy: 5, speed, heading: (on && d > 25 ? A : 0) + rnd() * 0.02 });
    for (let i = 0; i < 30; i++) t.predict(1 / 30);
    if (d > 0 && !t.pending) sure ??= d;
    if (d > 0 && (t.doubt || t.offRoute)) caught ??= d;
  }
  return { sure: sure ?? Infinity, caught: caught ?? Infinity };
}

test('bretelle : la consigne suivante attend que la bonne branche soit confirmée', () => {
  const good = [], missed = [];
  for (let seed = 1; seed <= 60; seed++) { good.push(drive(true, seed).sure); missed.push(drive(false, seed)); }
  good.sort((a, b) => a - b);
  assert.ok(good[30] < 170, `confirmée à ${good[30].toFixed(0)} m (médiane)`);
  assert.ok(good.every((d) => d < 380), 'jamais bloquée');
  assert.ok(good.every((d, i) => drive(true, i + 1).caught === Infinity), 'bonne branche jamais prise pour une erreur');
  const caught = missed.map((m) => m.caught).sort((a, b) => a - b);
  assert.ok(caught[30] < 160 && caught[59] < 260, `sortie ratée vue à ${caught[30]} m, au pire ${caught[59]} m`);
  const early = missed.filter((m) => m.sure < m.caught).length;
  assert.ok(early <= 1, `${early} sorties ratées déclarées bonnes sur 60`);
});
