// Lecture de la route : scènes synthétiques à vérité connue. Lancer avec VISION_BILAN=1 pour le tableau des erreurs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoadVision } from '../js/vision.js';

const DEG = Math.PI / 180;
export const W = 360, HT = 656;
export const F = HT / 2 / Math.tan(33 * DEG);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LIGHT = {
  jour: { sky: [175, 200, 230], ground: [105, 104, 102], side: [88, 112, 60], paint: [232, 232, 226], far: 1, beam: 0 },
  crepuscule: { sky: [80, 105, 150], ground: [34, 33, 36], side: [26, 28, 26], paint: [120, 115, 108], far: 0.75, beam: 1 },
  nuit: { sky: [9, 11, 20], ground: [9, 9, 10], side: [6, 7, 6], paint: [24, 24, 22], far: 0.15, beam: 1 },
};
export const HIGHWAY = [ // autoroute, voie de droite : rive gauche, axe discontinu, rive droite
  { x: -5.25, w: 0.2 }, { x: -1.75, w: 0.15, on: 3, off: 10 }, { x: 1.75, w: 0.22 },
];

/**
 * Lance un rayon par pixel. Vérité : cam {pitch, roll, yaw (cap de la caméra par rapport à la route)}, bend (courbure).
 * lines : {x, w, on, off, phase, from, to, bend, start} ; une ligne à courbure propre `bend` se détache à partir de `start`.
 */
export function render(o) {
  const s = { light: 'jour', pitch: 0, roll: 0, yaw: 0, h: 1.3, bend: 0, lines: HIGHWAY, shift: 0, half: [-7, 3.6], car: null, hood: true, blur: 0, noise: 2.5, seed: 1, clutter: true, rain: 0, travel: 0, ...o };
  const L = LIGHT[s.light];
  const rnd = rng(s.seed);
  const out = new Float32Array(W * HT * 3);
  const cp = Math.cos(s.pitch), sp = Math.sin(s.pitch), cr = Math.cos(s.roll), sr = Math.sin(s.roll), cy = Math.cos(s.yaw), sy = Math.sin(s.yaw);
  const hills = Array.from({ length: 5 }, () => [rnd() * 6, 3 + rnd() * 9]);
  const lamps = s.clutter ? Array.from({ length: s.light === 'jour' ? 0 : 14 }, () => [(rnd() - 0.5) * 0.7, (rnd() - 0.3) * 0.04, 0.003 + rnd() * 0.005, rnd() < 0.5 ? [255, 60, 40] : [255, 240, 190]]) : [];
  const tone = (X, Z) => { // éclairage des phares
    const g = L.beam * Math.exp(-((Z - 9) ** 2) / 260) * Math.exp(-(X * X) / 30);
    return [L.far + 5 * g * (s.light === 'nuit' ? 1.6 : 0.55), L.far + 4.2 * g * (s.light === 'nuit' ? 1.6 : 0.5), L.far + 2.4 * g * 0.6];
  };
  const shade = (px, py) => {
    const a = (px - W / 2) / F, b = (py - HT / 2) / F;
    const x = cr * a + sr * b, y = -sr * a + cr * b; // redressé
    const fwd = cp + y * sp, dn = y * cp - sp;
    const X0 = x * cy + fwd * sy, Z0 = fwd * cy - x * sy; // axes de la route : cap de la caméra positif à droite
    const n = Math.hypot(X0, Z0);
    const el = -dn / n, az = X0 / n;
    for (const [u, v, r, c] of lamps) if ((az - u) ** 2 + (el - v) ** 2 < r * r) return c;
    if (s.car) {
      const t = s.car.z / Z0;
      const cx = s.car.x + (s.bend * s.car.z ** 2) / 2;
      if (Z0 > 0 && Math.abs(X0 * t - cx) < 0.92) {
        const up = s.h - dn * t;
        if (up > 0.12 && up < 1.45) {
          if (up > 0.75 && up < 0.92 && Math.abs(X0 * t - cx) > 0.62) return [230, 40, 30];
          if (up > 0.95) return [L.sky[0] * 0.4, L.sky[1] * 0.4, L.sky[2] * 0.4];
          return up < 0.35 ? [12, 12, 12] : s.light === 'jour' ? [190, 190, 195] : [40, 40, 44];
        }
      }
    }
    if (dn <= 0.0008) {
      let top = 0.012;
      if (s.clutter) for (const [p, k] of hills) top += 0.006 * Math.sin(az * k + p);
      if (el < top) return L.side.map((v) => v * 0.7);
      return L.sky;
    }
    const X = (X0 * s.h) / dn, Z = (Z0 * s.h) / dn;
    if (Z < 0) return L.sky;
    const Xr = X - (s.bend * Z * Z) / 2 - s.shift; // écart à l'axe de notre voie
    const k = tone(X, Z);
    const speck = Math.sin(Math.floor(X * 9) * 127.1 + Math.floor(Z * 4) * 311.7) * 43758.5; // gravillons de 11 x 25 cm
    const grain = 1 + (0.02 * Math.sin(X * 37.7 + Math.sin(Z * 9.1) * 3) + 0.08 * (speck - Math.floor(speck) - 0.5)) * Math.min(1, 12 / Z);
    let c = Xr > s.half[0] && Xr < s.half[1] ? L.ground : L.side;
    if (s.half2 && Z > s.half2.start) { // seconde branche
      const d = Xr - (s.half2.bend * (Z - s.half2.start) ** 2) / 2;
      if (d > s.half2.from && d < s.half2.to) c = L.ground;
    }
    for (const l of s.lines) {
      if ((l.from && Z < l.from) || (l.to && Z > l.to)) continue;
      if (l.on && (((Z + s.travel + (l.phase || 0)) % (l.on + l.off)) + l.on + l.off) % (l.on + l.off) > l.on) continue;
      const own = l.bend && Z > (l.start || 0) ? (l.bend * (Z - (l.start || 0)) ** 2) / 2 : 0;
      if (Math.abs(Xr - l.x - own) < l.w / 2) { c = L.paint; break; }
    }
    const fog = 1 - Math.exp(-Z / 400);
    return c.map((v, i) => (v * k[i] * grain) * (1 - fog) + L.sky[i] * 0.5 * fog);
  };
  const sub = s.fast ? [0.5] : [0.25, 0.75];
  for (let y = 0; y < HT; y++) for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0;
    for (const j of sub) for (const i of sub) { const c = shade(x + i, y + j); r += c[0]; g += c[1]; b += c[2]; }
    const p = (y * W + x) * 3;
    const q = sub.length ** 2;
    out[p] = r / q; out[p + 1] = g / q; out[p + 2] = b / q;
  }
  if (s.hood) { // planche de bord fixe dans l'image, avec un reflet clair presque horizontal
    for (let x = 0; x < W; x++) {
      const y0 = Math.floor(HT * 0.86 + 6 * Math.sin(x / 110));
      for (let y = y0; y < HT; y++) for (let c = 0; c < 3; c++) out[(y * W + x) * 3 + c] = y - y0 > 14 && y - y0 < 17 && x > W * 0.6 ? 120 : 14 + 3 * c;
    }
  }
  for (let n = 0; n < s.rain; n++) { // gouttes : taches claires et traînées
    const x0 = rnd() * W, y0 = rnd() * HT, r = 2 + rnd() * 5, a = 12 + rnd() * 35;
    for (let y = Math.max(0, y0 - r * 2) | 0; y < Math.min(HT, y0 + r * 2); y++) for (let x = Math.max(0, x0 - r) | 0; x < Math.min(W, x0 + r); x++) {
      const e = 1 - ((x - x0) / r) ** 2 - ((y - y0) / (2 * r)) ** 2;
      if (e > 0) for (let c = 0; c < 3; c++) out[(y * W + x) * 3 + c] += a * e;
    }
  }
  let img = out;
  for (let pass = 0; pass < s.blur; pass++) { // flou en croix répété
    const t = new Float32Array(img);
    for (let y = 1; y < HT - 1; y++) for (let x = 1; x < W - 1; x++) for (let c = 0; c < 3; c++) {
      const p = (y * W + x) * 3 + c;
      t[p] = (img[p] * 2 + img[p - 3] + img[p + 3] + img[p - W * 3] + img[p + W * 3]) / 6;
    }
    img = t;
  }
  const data = new Uint8ClampedArray(W * HT * 4);
  for (let i = 0; i < W * HT; i++) {
    const e = (rnd() + rnd() + rnd() - 1.5) * 2 * s.noise;
    for (let c = 0; c < 3; c++) data[i * 4 + c] = img[i * 3 + c] + e;
    data[i * 4 + 3] = 255;
  }
  return { data, width: W, height: HT, truth: truth(s) };
}

/** Point de fuite (tangente à la route au niveau de la voiture) et voie, dans l'image. */
function truth(s) {
  const cp = Math.cos(s.pitch), sp = Math.sin(s.pitch), cr = Math.cos(s.roll), sr = Math.sin(s.roll);
  // direction de la route dans la caméra redressée : cap -yaw, au niveau de l'horizon
  const x = -Math.sin(s.yaw), z = Math.cos(s.yaw);
  const u = (F * x) / (z * cp), v = (F * sp) / cp;
  return { vanishX: W / 2 + cr * u - sr * v, horizonY: HT / 2 + sr * u + cr * v, roll: s.roll, bend: s.bend, center: s.shift * 1.3 / s.h, width: 3.5 * 1.3 / s.h };
}

/** A priori des capteurs : vérité décalée de quelques degrés. */
export const priorOf = (t, dPitch = 0, dYaw = 0, dRoll = 0) => ({
  horizonY: t.horizonY + dPitch * DEG * F, vanishX: t.vanishX + dYaw * DEG * F, roll: t.roll + dRoll * DEG, f: F,
});
export function errors(v, t) {
  if (v.horizonY == null) return null;
  const c = v.lane && v.lane.left != null && v.lane.right != null ? (v.lane.left + v.lane.right) / 2 : null;
  // écart latéral du tracé, en mètres au sol, à 10, 20 et 35 m devant : c'est ce que l'œil voit
  const psi = (v.vanishX - t.vanishX) / F;
  const path = c == null || v.curvature == null ? null : Math.max(...[10, 20, 35].map((z) => Math.abs(c - t.center + psi * z + ((v.curvature - t.bend) * z * z) / 2)));
  return { path, h: Math.abs(v.horizonY - t.horizonY) / F / DEG, x: Math.abs(v.vanishX - t.vanishX) / F / DEG, lane: c == null ? null : Math.abs(c - t.center) };
}

const d = (v) => v * DEG;
const CITY = { lines: [], half: [-3, 3] };
const fork = (z) => ({ lines: [...HIGHWAY.slice(0, 2), { x: 1.75, w: 0.22, to: z }, { x: 1.75, w: 0.3, on: 3, off: 3.5, from: z, to: z + 45 }, { x: 1.75, w: 0.22, from: z + 45 }, { x: 1.75, w: 0.22, from: z, bend: 0.006, start: z }, { x: 5.25, w: 0.22, from: z + 45, bend: 0.006, start: z + 45 }], half2: { start: z, bend: 0.006, from: -2, to: 2.4 } });
export const SCENES = {
  jour: {}, crepuscule: { light: 'crepuscule' }, nuit: { light: 'nuit' },
  'virage droite R300': { bend: 1 / 300 }, 'virage gauche R300': { bend: -1 / 300, light: 'crepuscule' }, 'virage R100': { bend: 1 / 100, lines: [{ x: -1.75, w: 0.12, on: 3, off: 3.5 }, { x: 1.75, w: 0.2 }], half: [-6, 3] },
  'penché +15': { roll: d(15) }, 'penché -15': { roll: d(-15), light: 'crepuscule' },
  'tangage +12': { pitch: d(12) }, 'tangage -12': { pitch: d(-12) }, 'lacet 8': { yaw: d(8) }, 'bas 1 m, décalé': { h: 1, shift: 0.5 },
  'tout discontinu': { lines: [-1.75, 1.75].map((x) => ({ x, w: 0.15, on: 3, off: 10 })) },
  'un seul bord': { lines: [{ x: 1.75, w: 0.2 }], half: [-3, 3] },
  'voiture devant': { car: { x: 0, z: 14 } }, 'voiture proche nuit': { car: { x: 0, z: 8 }, light: 'nuit' },
  pluie: { rain: 60, blur: 2, light: 'crepuscule' }, 'flou fort': { blur: 8 },
  'bifurcation 15 m': fork(15), 'bifurcation 5 m': { ...fork(5), light: 'crepuscule' },
  'sans marquage': CITY, 'sans marquage nuit': { ...CITY, light: 'nuit' },
  carrefour: { half: [-60, 60], lines: Array.from({ length: 8 }, (_, i) => ({ x: -3.8 + i * 1.1, w: 0.5, from: 9, to: 12 })) },
};

/** Approche d'une sortie à droite, ligne de rive arrachée vers la bretelle ; on reste sur l'autoroute. */
export function exitFrame(i, light, bend) {
  const z = 50 - i * 2.6;
  const lines = [...HIGHWAY.slice(0, 2), { x: 1.75, w: 0.22, to: z }, { x: 1.75, w: 0.3, on: 3, off: 3.5, phase: 650 - z, from: z, to: z + 45 },
    { x: 1.75, w: 0.22, from: z + 45 }, { x: 1.75, w: 0.22, from: Math.max(z, 0), bend, start: z }, { x: 5.25, w: 0.22, from: z + 45, bend, start: z + 45 }];
  return render({ fast: true, light, seed: i + 9, travel: i * 2.6, lines, half2: { start: z, bend, from: -2, to: 2.4 }, pitch: d(1.5 * Math.sin(i * 0.9)), yaw: d(Math.sin(i * 0.6)), roll: d(2 * Math.sin(i * 0.4)), shift: 0.2 * Math.sin(i * 0.2) });
}

if (process.env.NODE_TEST_CONTEXT || process.argv[1]?.endsWith('vision.test.js')) {
  const PRIORS = [[0, 0, 0], [8, 0, 0], [-8, 0, 0], [3, -4, 2]];
  const UNREADABLE = ['un seul bord', 'sans marquage', 'sans marquage nuit']; // une image seule n'y suffit pas : le dire
  const HARD = ['pluie', 'flou fort', 'tout discontinu', 'carrefour', 'bifurcation 5 m']; // lecture facultative, mais jamais fausse avec aplomb
  const bilan = process.env.VISION_BILAN;

  for (const [name, o] of Object.entries(SCENES)) {
    test(`scène : ${name}`, () => {
      const im = render(o);
      for (const p of PRIORS) {
        const v = new RoadVision().analyze(im, priorOf(im.truth, ...p), 0);
        const e = errors(v, im.truth);
        const why = `${name}, a priori ${p}, confiance ${v.confidence.toFixed(2)}, erreurs ${JSON.stringify(e)}`;
        if (bilan) console.log(why);
        if (UNREADABLE.includes(name)) assert.ok(v.confidence < 0.4, why);
        else if (!HARD.includes(name)) assert.ok(v.confidence >= 0.4, why);
        if (v.confidence < 0.4) continue;
        assert.ok(e.h < 0.6, `horizon faux : ${why}`);
        if (e.path != null) assert.ok(e.path < 0.6, `tracé faux : ${why}`);
      }
    });
  }

  test('image noire, blanche ou minuscule : aucune affirmation', () => {
    for (const [w, h, c] of [[W, HT, 0], [W, HT, 255], [12, 9, 80], [1, 1, 0]]) {
      const data = new Uint8ClampedArray(w * h * 4).fill(c);
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
      const v = new RoadVision().analyze({ data, width: w, height: h }, { horizonY: h / 2, vanishX: w / 2, roll: 0, f: F });
      assert.equal(v.confidence, 0);
      assert.equal(v.horizonY, null);
      assert.equal(v.lane, null);
    }
  });

  test('zone masquée (alpha nul) : ignorée', () => {
    const im = render({});
    for (let y = 400; y < 520; y++) for (let x = 100; x < 200; x++) im.data.set([255, 255, 255, 0], (y * W + x) * 4);
    const v = new RoadVision().analyze(im, priorOf(im.truth), 0);
    assert.ok(v.confidence > 0.4 && errors(v, im.truth).h < 0.6);
  });

  test('la confiance monte quand les images concordent, et le nombre de voies apparaît', () => {
    const rv = new RoadVision();
    const seen = [];
    for (let i = 0; i < 8; i++) {
      const im = render({ travel: i * 2.6, seed: i });
      seen.push(rv.analyze(im, priorOf(im.truth, 3, 2), i * 100));
    }
    assert.ok(seen[7].confidence > seen[0].confidence);
    assert.equal(seen[0].lanes, null);
    assert.equal(seen[7].lanes?.count, 2);
    assert.equal(seen[7].lanes?.current, 2);
  });

  for (const [light, bend] of [['jour', 0.006], ['crepuscule', 0.003]]) {
    test(`sortie d'autoroute, ${light} : la voie ne bascule pas vers la bretelle`, () => {
      const rv = new RoadVision();
      let read = 0, wrong = 0, tilted = 0;
      for (let i = 0; i < 34; i++) {
        const im = exitFrame(i, light, bend);
        const v = rv.analyze(im, priorOf(im.truth, 1.2, -1), i * 100);
        const e = errors(v, im.truth);
        if (v.confidence < 0.4) continue;
        read++;
        if (e.h > 1.2) tilted++;
        if (e.path > 1 && v.lane.confidence >= 0.4) wrong++;
      }
      if (bilan) console.log('sortie', light, { read, wrong, tilted });
      assert.ok(read >= 24, `horizon gardé sur ${read} images`);
      assert.ok(wrong <= 1 && tilted <= 1, `${wrong} tracés faux, ${tilted} horizons faux`);
    });
  }

  test('changement de voie : la voie suivie change une seule fois', () => {
    const rv = new RoadVision();
    let last = null;
    for (let i = 0; i < 40; i++) {
      const shift = 3.5 * Math.min(1, Math.max(0, (i - 5) / 28)); // la route glisse vers la droite : on passe à gauche
      const im = render({ fast: true, travel: i * 2.6, seed: i, shift, lines: HIGHWAY });
      const v = rv.analyze(im, priorOf(im.truth, 1), i * 100);
      const c = v.lane?.left != null && v.lane.right != null && v.lane.confidence >= 0.4 ? (v.lane.left + v.lane.right) / 2 : null;
      if (bilan) console.log(i, shift.toFixed(2), c?.toFixed(2), v.lane?.confidence.toFixed(2));
      if (c == null) continue;
      assert.ok(Math.min(Math.abs(c - shift), Math.abs(c - shift + 3.5)) < 0.5, `image ${i} : centre ${c.toFixed(2)} pour ${shift.toFixed(2)}`);
      last = c;
    }
    assert.ok(Math.abs(last) < 0.5, `centre final ${last}`);
  });

  test('temps de calcul par image', () => {
    const im = render({ light: 'crepuscule' });
    const rv = new RoadVision();
    const ms = [];
    for (let i = 0; i < 25; i++) { const t = performance.now(); rv.analyze(im, priorOf(im.truth, 2), i * 100); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b);
    if (bilan) console.log('ms médian', ms[12].toFixed(1));
    assert.ok(ms[12] < 150, `${ms[12].toFixed(0)} ms`);
  });

  // Ville du simulateur et worker : demandent un vrai navigateur. PLAYWRIGHT = dossier du module, CHROME = exécutable.
  test('ville du simulateur et worker, dans Chrome', { skip: !process.env.PLAYWRIGHT && 'variable PLAYWRIGHT absente' }, async () => {
    const { createRequire } = await import('node:module');
    const { createServer } = await import('node:http');
    const { readFile } = await import('node:fs/promises');
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    const server = createServer(async (q, r) => {
      if (q.url === '/') { r.setHeader('content-type', 'text/html'); r.end('<canvas></canvas>'); return; }
      try { const b = await readFile(new URL(`..${q.url}`, import.meta.url)); r.setHeader('content-type', 'text/javascript'); r.end(b); } catch { r.statusCode = 404; r.end(); }
    });
    await new Promise((ok) => { server.listen(0, ok); });
    const browser = await chromium.launch({ executablePath: process.env.CHROME });
    try {
      const page = await browser.newPage();
      await page.goto(`http://localhost:${server.address().port}/`);
      const views = await page.evaluate(async ({ w, h, f }) => {
        const { Sim } = await import('/js/sim.js');
        const worker = new Worker('/js/vision-worker.js', { type: 'module' });
        const ask = (m, list) => new Promise((ok) => { worker.onmessage = (e) => ok(e.data); worker.postMessage(m, list); });
        const c = document.querySelector('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        const sim = new Sim(1);
        const out = [];
        for (let n = 0; n < 120 && !sim.done; n++) {
          for (let i = 0; i < 30; i++) sim.step(1 / 30);
          sim.draw(ctx, { x: sim.pose.x, y: sim.pose.y, h: 1.3, yaw: sim.pose.yaw, pitch: 0, f, cx: w / 2, cy: h / 2 }, w, h);
          const bitmap = await createImageBitmap(c);
          await ask({ id: -1, reset: true, image: { data: new Uint8ClampedArray(4), width: 1, height: 1 }, prior: {} });
          out.push(await ask({ id: n, bitmap, prior: { horizonY: h / 2 + f * 0.05, vanishX: w / 2, roll: 0, f } }, [bitmap]));
        }
        return out;
      }, { w: W, h: HT, f: F });
      const read = views.filter((v) => v.view.confidence >= 0.4);
      const wrong = read.filter((v) => Math.abs(v.view.horizonY - HT / 2) / F / DEG > 1.5);
      if (bilan) console.log('ville', { images: views.length, lues: read.length, fausses: wrong.length });
      assert.ok(views.length > 50 && views.every((v, i) => v.id === i && !v.error));
      assert.ok(wrong.length <= views.length * 0.03, `${wrong.length} horizons faux sur ${read.length}`);
    } finally { await browser.close(); server.close(); }
  });
}

test('véhicule de devant : trouvé de près, distance juste, aucun inventé sur route libre ou sous un pont', () => {
  const drive = (o, change = () => {}) => {
    const V = new RoadVision(); let last = null, hits = 0;
    for (let i = 0; i < 8; i++) {
      const im = render({ light: 'jour', fast: true, pitch: (-2 + i * 0.5) * DEG, roll: 3 * DEG, yaw: 2 * DEG, travel: i * 2.2, seed: i + 1, ...o });
      change(im); last = V.analyze(im, priorOf(im.truth, 1, 1), i * 80); if (last.ahead) hits++;
    }
    return { ahead: last.ahead, hits };
  };
  for (const z of [6, 8, 12]) {
    const { ahead } = drive({ car: { x: 0.2, z } });
    assert.ok(ahead && Math.abs(ahead.distance / z - 1) < 0.15, `${z} m : ${ahead?.distance}`);
  }
  assert.ok(drive({ car: { x: 0.2, z: 8 }, light: 'nuit' }).ahead, 'de nuit');
  assert.equal(drive({}).hits, 0);
  assert.equal(drive({ car: { x: 3.5, z: 9 } }).hits, 0, 'véhicule de la voie voisine');
  // ombre d'un pont : large bande sombre couchée sur la chaussée
  const shade = (im) => { for (let y = Math.round(im.truth.horizonY + F * 1.3 / 24); y < im.truth.horizonY + F * 1.3 / 12; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) im.data[(y * W + x) * 4 + c] *= 0.35; };
  assert.equal(drive({}, shade).hits, 0, 'ombre de pont');
});

test('bords continus : rang de la voie depuis la droite, rien quand le bord n\'est pas vu', () => {
  const see = (lines) => {
    const V = new RoadVision(); let v;
    for (let i = 0; i < 16; i++) { const im = render({ light: 'jour', fast: true, lines, travel: i * 2.2, seed: i + 1, half: [-9, 9] }); v = V.analyze(im, priorOf(im.truth, 0.5, 0.5), i * 80); }
    return v.edges;
  };
  const dash = (x) => ({ x, w: 0.15, on: 3, off: 10 });
  assert.equal(see([{ x: -5.25, w: 0.2 }, dash(-1.75), { x: 1.75, w: 0.22 }])?.fromRight, 1);
  const middle = see([{ x: -5.25, w: 0.2 }, dash(-1.75), dash(1.75), { x: 5.25, w: 0.22 }]);
  assert.equal(middle?.fromRight, 2); assert.equal(middle?.fromLeft, 2);
  assert.equal(see([dash(-5.25), dash(-1.75), dash(1.75), dash(5.25)]), null);
});
