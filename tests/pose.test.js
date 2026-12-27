import test from 'node:test';
import assert from 'node:assert/strict';
import { devicePose, PoseFuser } from '../js/pose.js';
import { poseFromVanishing, project, vanishingPoint, horizonY, projectPolygon } from '../js/projection.js';
import { visibleCrop, VisionLoop } from '../js/vision-loop.js';
import { buildPath, branchCertainty } from '../js/overlay.js';
import { parseOsrm } from '../js/route.js';
import { Sim } from '../js/sim.js';

const RAD = Math.PI / 180;
const near = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) < eps, `${msg} ${a} ≈ ${b}`);
const LENS = { x: 0, y: 0, h: 1.3, f: 600, cx: 195, cy: 422 };

test('pose : téléphone vertical, vers le nord, l\'est, puis incliné', () => {
  let d = devicePose(0, 90, 0);
  near(d.heading, 0); near(d.pitch, 0); near(d.roll, 0);
  d = devicePose(270, 90, 0); // alpha croît dans le sens antihoraire
  near(d.heading, Math.PI / 2); near(d.pitch, 0);
  near(devicePose(0, 100, 0).pitch, 10 * RAD); // penché en arrière, la caméra vise le ciel
  near(devicePose(0, 0, 0).pitch, -Math.PI / 2);
});

test('pose : paysage, dans les deux sens, l\'écran étant tourné ou non', () => {
  let d = devicePose(0, 0, -90, 90); // haut de l'appareil à gauche, écran tourné
  near(d.pitch, 0); near(d.heading, Math.PI / 2); near(d.roll, 0);
  near(devicePose(0, 0, 90, 270).roll, 0);
  near(Math.abs(devicePose(0, 0, -90, 0).roll), Math.PI / 2); // rotation de l'écran verrouillée
});

test('pose : roulis positif quand le côté droit du téléphone monte', () => {
  // Portrait vertical tourné de r autour de l'axe de visée : Rz(0) Rx(90) Ry(gamma) avec gamma = -r.
  const d = devicePose(0, 90, -10);
  // à beta = 90, gamma fait tourner autour de la verticale : c'est du cap, pas du roulis
  near(d.roll, 0); near(d.heading, 10 * RAD, 1e-6);
  // vrai roulis : matrice composée à la main, relue en angles d'Euler
  const r = 12 * RAD, m31 = Math.sin(r), m32 = Math.cos(r), m33 = 0;
  const beta = Math.asin(m32) / RAD, gamma = Math.atan2(-m31, m33 || 1e-12) / RAD;
  near(devicePose(0, beta, gamma).roll, r, 1e-6);
});

test('projection : roulis, horizon, point de fuite et son inverse', () => {
  for (const roll of [-0.25, 0, 0.2]) for (const pitch of [-0.2, 0.1]) for (const yaw of [-0.2, 0.15]) {
    const cam = { ...LENS, pitch, roll, yaw };
    const far = project(cam, 0, 1e7, 0), v = vanishingPoint(cam);
    near(far.x, v.x, 0.01); near(far.y, v.y, 0.01);
    near(horizonY(cam, v.x), v.y, 0.01);
    if (roll > 0) assert.ok(horizonY(cam, 390) > horizonY(cam, 0), 'penche à droite');
    const back = poseFromVanishing(cam, v.x, v.y, roll);
    near(back.pitch, pitch, 1e-9); near(back.yaw, yaw, 1e-9);
  }
  const cam = { ...LENS, pitch: 0, yaw: 0, roll: 0.3 };
  assert.equal(projectPolygon(cam, [{ x: -1, y: -5, z: 0 }, { x: 1, y: -5, z: 0 }, { x: 0, y: 9, z: 0 }]).length, 3);
});

/**
 * Main qui bouge, route en pente, analyse en retard de 100 ms : renvoie le pire écart après 3 s.
 * truth(t) = pose réelle par rapport à la route.
 */
function run(truth, { slope = 0, drift = 0, vision = true, sensors = true, from = 3, to = 12, routeTurn = () => 0, delay = 0.1 } = {}) {
  const f = new PoseFuser(), queue = [];
  let worst = { pitch: 0, roll: 0, yaw: 0 }, i = 0;
  for (let t = 0; t < to; t += 1 / 60, i++) {
    const p = truth(t), road = routeTurn(t);
    if (sensors) f.sensors({ pitch: p.pitch + slope, roll: p.roll, heading: road + p.yaw + 1 + drift * t }, t);
    f.road({ heading: road, moving: true }, t);
    if (vision && i % 5 === 0) {
      const mark = f.mark(t, LENS), v = vanishingPoint({ ...LENS, ...p, yaw: p.yaw });
      queue.push({ at: t + delay, mark, view: { confidence: 0.8, horizonY: v.y, vanishX: v.x, roll: p.roll, lane: { left: -1.5, right: 2, confidence: 0.8 }, curvature: 0.001 } });
    }
    while (queue.length && queue[0].at <= t) { const q = queue.shift(); f.vision(q.view, q.mark, t); }
    if (t > from) {
      const c = f.current(t);
      worst = { pitch: Math.max(worst.pitch, Math.abs(c.pitch - p.pitch)), roll: Math.max(worst.roll, Math.abs(c.roll - p.roll)), yaw: Math.max(worst.yaw, Math.abs(c.yawToRoad - p.yaw)) };
    }
  }
  return { ...worst, end: f.current(to), f };
}
const hand = (t) => ({ pitch: 12 * RAD * Math.sin(2 * t), roll: 15 * RAD * Math.sin(1.3 * t + 1), yaw: 15 * RAD * Math.sin(1.7 * t + 2) });

test('fusion : la main est suivie sans retard, malgré pente, dérive et analyse en retard', () => {
  const w = run(hand, { slope: 4 * RAD, drift: 0.2 * RAD });
  for (const k of ['pitch', 'roll', 'yaw']) assert.ok(w[k] < 1 * RAD, `${k} ${w[k] / RAD}°`);
  assert.ok(w.end.quality > 0.8);
  near(w.end.laneCenter, 0.25, 0.05); near(w.end.curvature, 0.001, 1e-4);
});

test('fusion : la voiture tourne, la route aussi : le tracé ne part pas de travers', () => {
  const w = run(hand, { vision: false, routeTurn: (t) => 0.05 * t });
  assert.ok(w.pitch < 0.5 * RAD);
  assert.ok(w.yaw < 9 * RAD, `${w.yaw / RAD}°`); // sans image, le centre moyen reste supposé
});

test('fusion : sans image la confiance tombe, sans capteur l\'image suffit', () => {
  assert.equal(run(hand, { vision: false }).end.quality, 0);
  const slow = (t) => ({ pitch: 3 * RAD * Math.sin(t / 2), roll: 0, yaw: 4 * RAD * Math.sin(t / 2) });
  const w = run(slow, { sensors: false });
  assert.ok(w.pitch < 2 * RAD && w.yaw < 2 * RAD, `${w.pitch / RAD} ${w.yaw / RAD}`);
});

test('fusion : une image isolée aberrante est ignorée, un vrai changement est suivi', () => {
  const { f } = run(() => ({ pitch: 0, roll: 0, yaw: 0 }));
  const view = (y) => ({ confidence: 0.9, horizonY: 422 + y, vanishX: 195, roll: 0 });
  assert.equal(f.vision(view(70), f.mark(12, LENS), 12.1), false);
  f.vision(view(0), f.mark(12.1, LENS), 12.2);
  let ok = 0;
  for (let t = 12.3; t < 13; t += 0.1) ok += f.vision(view(70), f.mark(t - 0.1, LENS), t) ? 1 : 0;
  assert.ok(ok >= 2);
  assert.equal(f.vision({ ...view(0), confidence: 0.3 }, f.mark(13, LENS), 13.1), false, 'trop peu sûre');
});

test('fusion : mesures incohérentes ou absentes sans effet', () => {
  const f = new PoseFuser();
  f.sensors(null, 0); f.road({ heading: 1 }, 0);
  assert.equal(f.vision(null, f.mark(0, LENS), 0), false);
  assert.ok(Object.values(f.current(0)).every(Number.isFinite));
  near(f.current(0).yawToRoad, 0);
});

test('zone visible : même cadrage que « cover »', () => {
  const c = visibleCrop(390, 844, 1280, 720);
  near(c.sw / c.sh, 390 / 844, 1e-6); near(c.sh, 720); near(c.sx + c.sw / 2, 640); assert.ok(c.w <= 360);
  assert.equal(visibleCrop(844, 390, 1280, 720).w, 480);
});

test('boucle d\'analyse : worker impossible, on abandonne après trois essais', () => {
  globalThis.document = { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) };
  const loop = new VisionLoop({ onView() {}, makeWorker() { throw new Error('non'); } });
  for (let t = 0; t < 1e5; t += 1000) loop.tick(performance.now() + t, {}, () => ({}));
  delete globalThis.document;
  assert.equal(loop.off, true);
});

test('ligne : courbure de l\'image de près, itinéraire dans le carrefour', () => {
  const route = parseOsrm(new Sim().osrm), step = route.steps[0];
  const pose = { laneCenter: 0.5, curvature: 0.01, curveTrust: 1, quality: 1 };
  const s = step.s - 60, line = buildPath(route, s, 95, 1.9, pose, step);
  near(line[0].x, 0.5, 0.05);
  const p = line.find((q) => q.s >= s + 30);
  near(p.x, 0.5 + 0.01 * 30 * 30 / 2, 0.6);
  near(line.at(-1).a - line.find((q) => q.s >= step.s - 12).a, step.angle, 0.1, 'le virage est entier');
  const bare = buildPath(route, s, 95, 1.9, { ...pose, laneCenter: 0, curveTrust: 0 }, step), ref = route.ahead(s, 95, 1.9).at(-1);
  near(bare.at(-1).x, ref.x, 1.5); near(bare.at(-1).y, ref.y, 1.5);
});

test('branche désignée au sol seulement si le GPS permet de la distinguer', () => {
  const five = { angle: 0.6, out: 0.6, branches: [-1.5, -0.4, 1.6], clearance: Infinity };
  assert.equal(branchCertainty(five, 5), 1);
  assert.ok(branchCertainty(five, 60) < 0.1);
  assert.ok(branchCertainty({ ...five, clearance: 12 }, 15) < 0.1, 'rue voisine trop proche');
  const ramp = { angle: 0.105, out: 0.105, branches: [0], clearance: Infinity };
  assert.equal(branchCertainty(ramp, 5, 30), 1);
  assert.ok(branchCertainty(ramp, 12, 30) < 0.2);
  assert.equal(branchCertainty(null, 50), 1);
});
