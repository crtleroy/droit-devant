import test from 'node:test';
import assert from 'node:assert/strict';
import { Sim, GEOMETRY as G } from '../js/sim.js';
import { drawOverlay } from '../js/overlay.js';
import { parseOsrm } from '../js/route.js';
import { Tracker } from '../js/tracker.js';
import { angleDiff } from '../js/geo.js';
import { focal } from '../js/projection.js';

const DT = 1 / 30;
function drive(sim, each) {
  for (let i = 0; i < 30 * 400 && !sim.done; i++) { sim.step(DT); each(i); }
  assert.ok(sim.done, 'le trajet se termine');
}

test('le trajet OSRM tourne à gauche et à droite et arrive', () => {
  const route = parseOsrm(new Sim().osrm);
  assert.ok(route.length > 700 && route.length < 1300);
  assert.deepEqual(route.steps.map((s) => (s.kind === 'arrive' ? 'A' : s.angle > 0 ? 'D' : 'G')).join(''), 'DGGDDA');
});

test('la voiture reste sur la chaussée, hors trottoirs et voitures garées', () => {
  const sim = new Sim();
  const cars = G.buildCity(1).streets.flatMap((s) => s.objs.filter((o) => o.type === 'car'));
  const curb = (x, y) => { // distance au trottoir le plus proche, coin arrondi compris (négative dessus)
    const d = (axis, v) => Math.min(...axis.map((a) => Math.abs(v - a))) - G.CURB; // < 0 dans la rue
    const dx = d(G.SX, x), dy = d(G.SY, y);
    if (dx < G.CURB_R && dy < G.CURB_R && dx > 0 && dy > 0) return Math.hypot(G.CURB_R - dx, G.CURB_R - dy) - G.CURB_R;
    return -Math.min(dx, dy);
  };
  let vMin = 99, vMax = 0;
  drive(sim, () => {
    const { x, y, yaw, speed } = sim.pose, s = Math.sin(yaw), c = Math.cos(yaw);
    if (sim.s > 60 && sim.s < 160) { vMin = Math.min(vMin, speed); vMax = Math.max(vMax, speed); }
    for (const l of [-2, 0, 2]) for (const w of [-0.9, 0.9]) {
      const px = x + s * l + c * w, py = y + c * l - s * w;
      assert.ok(curb(px, py) > 0.3, `trottoir mordu à s=${sim.s.toFixed(0)}`);
      for (const k of cars) {
        const dx = px - k.x, dy = py - k.y;
        if (dx * dx + dy * dy > 16) continue;
        const along = Math.abs(dx * Math.sin(k.yaw) + dy * Math.cos(k.yaw)), side = Math.abs(dx * Math.cos(k.yaw) - dy * Math.sin(k.yaw));
        assert.ok(along > G.CARS[k.model].l || side > G.CARS[k.model].w + 0.2, `voiture touchée à s=${sim.s.toFixed(0)}`);
      }
    }
  });
  assert.ok(vMin < 6 && vMax > 9, 'ralentit en virage');
});

test('points GPS à 1 Hz, gyroscope proche du vrai cap', () => {
  const sim = new Sim(3);
  let fixes = 0, yaw = sim.pose.yaw, worst = 0;
  drive(sim, () => {
    if (sim.takeFix()) fixes++;
    yaw += sim.takeRotation();
    worst = Math.max(worst, Math.abs(angleDiff(yaw, sim.pose.yaw)));
  });
  assert.ok(Math.abs(fixes - sim.time) < 2);
  assert.ok(worst > 0.01 && worst < 0.5, `dérive ${worst}`);
  sim.reset();
  assert.equal(sim.s, 0); assert.equal(sim.done, false);
});

// Contexte factice : vérifie que tout ce qui est tracé est fini.
function fakeContext(log) {
  const grad = { addColorStop() {} };
  return new Proxy({}, {
    get: (o, k) => (k in o ? o[k] : k === 'createLinearGradient' ? (...a) => { a.forEach((v) => assert.ok(Number.isFinite(v))); return grad; }
      : (...a) => { log.calls++; for (const v of a) if (typeof v === 'number') assert.ok(Number.isFinite(v), `${String(k)}(${a})`); }),
    set: (o, k, v) => { o[k] = v; return true; },
  });
}
const camera = (yaw, pitch = 0) => ({ x: 0, y: 0, h: 1.35, yaw, pitch, f: focal(844, 66), cx: 422, cy: 195 });

test('surimpression valide sur tout le trajet, muette hors itinéraire', () => {
  const sim = new Sim(), tracker = new Tracker(parseOsrm(sim.osrm)), log = { calls: 0 }, ctx = fakeContext(log);
  const paint = (yaw = tracker.heading, pitch) => drawOverlay(ctx, { cam: camera(yaw, pitch), tracker, laneOffset: 1.9, width: 844, height: 390, time: sim.time });
  drive(sim, (i) => {
    tracker.rotate(sim.takeRotation()); tracker.predict(DT);
    const f = sim.takeFix(); if (f) tracker.fix(f);
    if (i % 5 === 0) paint();
    if (i % 97 === 0) { paint(tracker.heading + 2, 0.8); paint(tracker.heading + Math.PI, -0.8); }
  });
  assert.ok(log.calls > 1000);
  tracker.offRoute = true; log.calls = 0; paint();
  assert.equal(log.calls, 0);
});

test('surimpression : rond-point, fourche et demi-tour', () => {
  const route = parseOsrm(new Sim().osrm);
  for (const step of [{ kind: 'roundabout', angle: 0, exit: 2 }, { kind: 'roundabout', angle: -1.5 }, { kind: 'fork', angle: 0.5 }, { kind: 'merge', angle: -0.3 }, { kind: 'turn', angle: -Math.PI }]) {
    Object.assign(route.steps[0], { exit: undefined }, step);
    for (let s = 0; s < 110; s += 3) {
      const log = { calls: 0 };
      drawOverlay(fakeContext(log), { cam: camera(route.pointAt(s).heading), tracker: { route, s, speed: 10, offRoute: false }, laneOffset: 1.9, width: 390, height: 844, time: s });
      assert.ok(log.calls > 0);
    }
  }
});
