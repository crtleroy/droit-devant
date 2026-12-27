import test from 'node:test';
import assert from 'node:assert/strict';
import { cameraDirection, OrientationFilter, toFix, cameraErrorKind, judgeFix, CourseFinder, WakeLock } from '../js/sensors.js';
import { shouldCapture, ImageStore } from '../js/collect.js';
import { parsePhoton, fetchRoute, searchPlaces, bearingsParam } from '../js/services.js';
import { VoicePlanner, arrowShape, cleanSettings, DEFAULTS, describeError, shownLongSide, RerouteGate, facingAway, guidanceState, UturnWatch } from '../js/app.js';
import { Tracker } from '../js/tracker.js';
import { parseOsrm } from '../js/route.js';
import { toLatLon } from '../js/geo.js';

const RAD = Math.PI / 180;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('orientation : téléphone vertical, caméra vers le nord, l\'est, puis inclinée', () => {
  let d = cameraDirection(0, 90, 0);
  near(d.heading, 0); near(d.pitch, 0);
  d = cameraDirection(270, 90, 0); // alpha croît dans le sens antihoraire
  near(d.heading, Math.PI / 2); near(d.pitch, 0);
  near(cameraDirection(0, 100, 0).pitch, 10 * RAD); // penché en arrière, la caméra vise le ciel
  near(cameraDirection(0, 0, 0).pitch, -Math.PI / 2); // à plat, elle vise le sol
});

test('orientation : même résultat téléphone en paysage', () => {
  const d = cameraDirection(0, 0, -90);
  near(d.pitch, 0); near(d.heading, Math.PI / 2);
});

test('orientation : incréments de cap positifs à droite, passage par le nord, saut de boussole ignoré', () => {
  const f = new OrientationFilter();
  let sum = 0, t = 0;
  for (let a = 20; a >= -20; a -= 1) sum += f.update((a + 360) % 360, 90, 0, (t += 0.05));
  near(sum, 40 * RAD, 1e-6);
  assert.equal(f.update(200, 90, 0, t + 0.05), 0);
});

const pitchRun = (f) => { let t = 0; return (deg, s, moving) => { for (let i = 0; i < s * 50; i++) f.update(0, 90 + deg, 0, (t += 0.02), moving); }; };

test('orientation : tangage suivi à l\'installation, quasi figé en roulant, recalé lentement à l\'arrêt', () => {
  const f = new OrientationFilter(), run = pitchRun(f);
  run(-5, 3, false); run(2, 20, false); // on pose le téléphone
  near(f.pitch, 2 * RAD, 0.05 * RAD);
  run(2, 60, true);
  run(2 - 4, 3, true); // freinage appuyé
  near(f.pitch, 2 * RAD, 0.15 * RAD);
  run(2 + 4.57, 20, true); // 20 s dans une côte à 8 %
  assert.ok(f.pitch < 2.6 * RAD, `côte : ${f.pitch / RAD}°`);
  run(2, 30, true);
  run(5, 10, false); // support affaissé : à l'arrêt on y vient, sans précipitation
  assert.ok(f.pitch > 2.4 * RAD && f.pitch < 3.6 * RAD, `${f.pitch / RAD}°`);
});

test('orientation : support franchement déplacé suivi même en roulant, tangage gardé après une pause', () => {
  const f = new OrientationFilter(), run = pitchRun(f);
  run(0, 30, true); run(20, 3, true);
  near(f.pitch, 20 * RAD, 0.5 * RAD);
  f.pause();
  near(f.pitch, 20 * RAD, 0.5 * RAD);
});

test('GPS : position approximative reconnue au bout de 20 s, jamais acceptée', () => {
  assert.equal(judgeFix(20, 0), 'ok');
  assert.equal(judgeFix(120, 5), 'wait');
  assert.equal(judgeFix(120, 12), 'ok');
  assert.equal(judgeFix(3000, 19), 'wait');
  assert.equal(judgeFix(3000, 20), 'coarse');
  for (const ios of [true, false]) assert.match(describeError('gps-coarse', { ios }).help, /position exacte/i);
});

test('GPS : cap déduit du déplacement quand le téléphone ne le donne pas', () => {
  const c = new CourseFinder(), o = { lat: 48, lon: 2 };
  const at = (x) => ({ ...toLatLon(o, { x, y: 0 }), accuracy: 5, speed: null, heading: null });
  assert.equal(c.complete(at(0), 0).heading, null);
  assert.equal(c.complete(at(3), 2).heading, null, 'trop court');
  near(c.complete(at(30), 3).heading, Math.PI / 2, 1e-3);
  assert.equal(c.complete({ ...at(60), heading: 1 }, 4).heading, 1);
});

// Voiture qui roule vers le nord, destination au sud. `obeys` : OSRM trouve une route dans le sens de la marche.
const south = (y0, obeys) => {
  const o = { lat: 48, lon: 2 }, pts = obeys
    ? [[0, y0], [0, y0 + 300], [200, y0 + 300], [200, -3000]] : [[0, y0], [0, -3000]];
  const g = pts.map(([x, y]) => { const p = toLatLon(o, { x, y }); return [p.lon, p.lat]; });
  return parseOsrm({ code: 'Ok', routes: [{ distance: 3000, duration: 300, geometry: { coordinates: g }, legs: [] }] });
};
function drive(obeys) {
  const o = { lat: 48, lon: 2 }, gate = new RerouteGate(0);
  const fix = (y) => ({ ...toLatLon(o, { x: 0, y }), accuracy: 5, speed: 14, heading: 0 });
  let y = 0, n = 0, uturn = false, tr = new Tracker(south(0, false)); tr.fix(fix(0));
  const seen = [];
  for (let t = 1; t <= 120; t++) {
    for (let i = 0; i < 30; i++) tr.predict(1 / 30);
    if (!(obeys && n)) y += 14; else break;
    tr.fix(fix(y));
    uturn = tr.wrongWay || (uturn && facingAway(tr, fix(y)) !== false);
    seen.push(uturn);
    if ((tr.offRoute || uturn) && gate.ready(t)) {
      gate.ask(t); n++; tr = new Tracker(south(y, obeys)); tr.fix(fix(y));
      uturn = facingAway(tr, fix(y)); gate.result(!uturn);
    }
  }
  return { n, uturn, seen };
}

test('contresens : demi-tour annoncé et recalculs espacés quand la route part derrière', () => {
  const { n, seen } = drive(false);
  assert.ok(n <= 5, `${n} recalculs en 120 s`);
  assert.ok(seen.slice(3).every(Boolean), 'le demi-tour reste affiché');
});

test('contresens : une route devant la voiture remet le guidage normal', () => {
  const { n, uturn } = drive(true);
  assert.equal(n, 1); assert.equal(uturn, false);
});

test('recalcul : délai doublé après un échec, plafonné, remis à 10 s après un succès', () => {
  const g = new RerouteGate(0);
  assert.equal(g.ready(9), false); assert.equal(g.ready(10), true);
  g.ask(10); g.result(false);
  assert.equal(g.ready(29), false); assert.equal(g.ready(30), true);
  for (let i = 0; i < 9; i++) g.result(false);
  assert.equal(g.delay, 60);
  g.result(true); assert.equal(g.delay, 10);
});

test('OSRM : cap envoyé en roulant, nouvel essai sans lui s\'il est refusé', async (t) => {
  assert.equal(bearingsParam({ heading: -Math.PI / 2, speed: 10 }), '&bearings=270,60;');
  assert.equal(bearingsParam({ heading: -0.001, speed: 10 }), '&bearings=0,60;');
  assert.equal(bearingsParam({ heading: 1, speed: 2 }), '');
  assert.equal(bearingsParam({ heading: null, speed: 10 }), '');
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(u); return urls.length === 1
    ? new Response('{"code":"NoSegment"}', { status: 400 }) : new Response('{"code":"Ok","routes":[{}]}'); };
  await fetchRoute({ lat: 48, lon: 2, heading: 0, speed: 10 }, { lat: 49, lon: 3 });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /&bearings=0,60;$/); assert.doesNotMatch(urls[1], /bearings/);
});

test('GPS : valeurs absentes ou -1 deviennent null, cap en radians', () => {
  const c = { latitude: 1, longitude: 2, accuracy: 5 };
  assert.deepEqual(toFix({ coords: { ...c, speed: null, heading: NaN } }), { lat: 1, lon: 2, accuracy: 5, speed: null, heading: null });
  assert.equal(toFix({ coords: { ...c, speed: -1, heading: -1 } }).speed, null);
  near(toFix({ coords: { ...c, speed: 3, heading: 90 } }).heading, Math.PI / 2);
});

test('collecte : seulement activée, en mouvement, tous les 25 m', () => {
  const s = { enabled: true, travelled: 100, lastAt: 80, speed: 10 };
  assert.equal(shouldCapture(s), false);
  assert.equal(shouldCapture({ ...s, lastAt: 75 }), true);
  assert.equal(shouldCapture({ ...s, lastAt: null }), true);
  assert.equal(shouldCapture({ ...s, lastAt: 0, speed: 0 }), false);
  assert.equal(shouldCapture({ ...s, lastAt: 0, enabled: false }), false);
});

test('collecte : repli mémoire plafonné, plus récentes d\'abord, tout effacer', async () => {
  const s = new ImageStore({ maxMemory: 3 });
  assert.equal(await s.persistent(), false);
  for (let i = 0; i < 5; i++) s.add(`b${i}`);
  assert.deepEqual((await s.list()).map((x) => x.blob), ['b4', 'b3', 'b2']);
  await s.clear();
  assert.equal(await s.count(), 0);
});

test('Photon : libellés, doublons et entrées cassées', () => {
  const f = (properties, coordinates = [2, 48]) => ({ geometry: { coordinates }, properties });
  const r = parsePhoton({ features: [
    f({ housenumber: '12', street: 'Rue de la Paix', postcode: '75002', city: 'Paris', country: 'France' }),
    f({ housenumber: '12', street: 'Rue de la Paix', postcode: '75002', city: 'Paris', country: 'France' }),
    f({ name: 'Lyon', city: 'Lyon', state: 'Auvergne-Rhône-Alpes', country: 'France' }),
    f({}, [1, 2]), f({ name: 'X' }, []), {},
  ] });
  assert.deepEqual(r.map((x) => [x.label, x.detail]), [['12 Rue de la Paix', '75002 Paris'], ['Lyon', '']]);
  assert.deepEqual(parsePhoton(null), []);
});

test('services : erreurs traduites en causes', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const A = { lat: 48, lon: 2 }, B = { lat: 49, lon: 3 };
  const reply = (status, body) => { globalThis.fetch = async (u) => { reply.url = String(u); return new Response(body, { status }); }; };
  reply(400, '{"code":"NoRoute"}');
  await assert.rejects(fetchRoute(A, B), { kind: 'noroute' });
  reply(503, 'oups');
  await assert.rejects(fetchRoute(A, B), { kind: 'busy' });
  globalThis.fetch = async () => { throw new TypeError('réseau'); };
  await assert.rejects(fetchRoute(A, B), { kind: 'network' });
  reply(200, '{"code":"Ok","routes":[{}]}');
  await fetchRoute(A, B);
  assert.match(reply.url, /driving\/2\.000000,48\.000000;3\.000000,49\.000000\?overview=full&geometries=geojson&steps=true$/);
  reply(200, '{"features":[]}');
  await searchPlaces(' gare ', A);
  assert.match(reply.url, /q=gare&limit=5&lang=fr&lat=48\.000&lon=2\.000$/);
  const ctl = new AbortController(); ctl.abort();
  globalThis.fetch = async (u, { signal }) => { signal.throwIfAborted(); };
  await assert.rejects(searchPlaces('gare', null, { signal: ctl.signal }), { name: 'AbortError' });
});

test('voix : deux annonces par manœuvre, sans répétition même après recalcul', () => {
  const v = new VoicePlanner();
  const pos = { lat: 48, lon: 2 };
  const step = { kind: 'turn', angle: 1.5, voice: 'Tournez à droite, rue X.' };
  const at = (distance, speed = 10, p = pos, s = step) => v.update({ step: s, distance, speed, pos: p });
  assert.equal(at(400), null);
  assert.match(at(199), /^Dans .*200.*, tournez à droite/);
  assert.equal(at(150), null);
  assert.equal(at(120, 10, { lat: 48.00005, lon: 2 }, { ...step }), null);
  assert.equal(at(39), step.voice);
  assert.equal(at(20), null);
  assert.match(at(180, 10, { lat: 48.01, lon: 2 }), /^Dans/);
  assert.match(new VoicePlanner().update({ step, distance: 450, speed: 36, pos }), /^Dans/, 'plus tôt quand on roule vite');
  assert.equal(new VoicePlanner().update({ step, distance: 55, speed: 10, pos }), null, 'pas deux annonces collées');
});

test('flèche : la pointe va du bon côté', () => {
  const tip = (k, a) => arrowShape(k, a).head.match(/-?[\d.]+/g).slice(0, 2).map(Number);
  assert.ok(tip('turn', Math.PI / 2)[0] > 75);
  assert.ok(tip('turn', -Math.PI / 2)[0] < 25);
  assert.ok(tip('turn', 0)[1] < 10);
  assert.ok(tip('turn', -Math.PI)[0] < 50 && tip('turn', -Math.PI)[1] > 80);
  assert.ok(arrowShape('roundabout', 1).ring);
});

test('réglages : valeurs aberrantes corrigées', () => {
  assert.deepEqual(cleanSettings(null), DEFAULTS);
  assert.deepEqual(cleanSettings({ fov: 900, horizon: 'x', voice: 0, collect: true }), { ...DEFAULTS, fov: 85, collect: true });
  assert.equal(DEFAULTS.collect, false);
});

test('erreurs : toujours un titre et quoi faire', () => {
  for (const k of ['insecure', 'camera-denied', 'camera-missing', 'camera-busy', 'gps-denied', 'gps-unavailable', 'network', 'busy', 'noroute', 'autre']) {
    const e = describeError(k);
    assert.ok(e.title && e.help, k);
  }
  assert.equal(describeError('camera-denied').noCamera, true);
  assert.equal(cameraErrorKind({ name: 'NotAllowedError' }), 'camera-denied');
});

test('vidéo recadrée : grand côté affiché, partie hors écran comprise', () => {
  near(shownLongSide(844, 390, 1280, 720), 844);
  near(shownLongSide(390, 844, 720, 1280), 844);
  near(shownLongSide(390, 844, 1280, 720), 844 * 1280 / 720);
});

test('consignes : rien d\'affirmé quand on ne sait pas', () => {
  const g = (o) => guidanceState({ arrived: false, uturn: false, lost: false, failed: null, silence: 0, ...o });
  assert.equal(g({}), 'ok');
  assert.equal(g({ silence: 5 }), 'estimated');
  assert.equal(g({ silence: 11 }), 'blind');
  assert.equal(g({ silence: 11, uturn: true, lost: true }), 'blind');
  assert.equal(g({ lost: true }), 'recalc');
  assert.equal(g({ lost: true, failed: 'network' }), 'offline');
  assert.equal(g({ lost: true, failed: 'service' }), 'down');
  assert.equal(g({ lost: true, uturn: true, failed: 'network' }), 'uturn');
  assert.equal(g({ arrived: true, silence: 60 }), 'arrived');
});

test('recalcul : sans réseau, on réessaie toutes les 10 s sans espacer', () => {
  const g = new RerouteGate(0);
  for (let i = 0; i < 5; i++) g.result(false, true);
  assert.equal(g.delay, 10);
});

test('demi-tour : la manœuvre en cours ne déclenche rien, la rue de côté si', () => {
  const w = new UturnWatch();
  for (const gap of [3.1, null, 2, 1.5, 1.3]) assert.equal(w.update(gap), 'keep');
  assert.equal(w.update(0.4), 'done');
  const side = new UturnWatch();
  assert.deepEqual([1.5, 1.5, 1.5, 1.5, 1.5].map((g) => side.update(g)).at(-1), 'left');
  const g = { arrived: false, uturn: false, lost: true, failed: null, silence: 0 };
  assert.equal(guidanceState({ ...g, back: true }), 'back');
  assert.equal(guidanceState({ ...g, back: false }), 'recalc');
});

test('verrou d\'écran : alerte seulement s\'il est absent ou refusé deux fois', async (t) => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => { Object.defineProperty(globalThis, 'navigator', nav); delete globalThis.document; });
  globalThis.document = { hidden: false };
  const use = (wakeLock) => Object.defineProperty(globalThis, 'navigator', { value: { wakeLock }, configurable: true });
  use(undefined); assert.equal(new WakeLock().refused, true);
  use({ request: async () => ({ released: false, addEventListener() {}, release: async () => {} }) });
  const good = new WakeLock(); const p = good.start();
  assert.equal(good.refused, false, 'une demande en cours n\'est pas un refus');
  await p; assert.equal(good.held, true); assert.equal(good.refused, false);
  use({ request: async () => { throw new Error('non'); } });
  const bad = new WakeLock();
  await bad.start(); assert.equal(bad.refused, false);
  await bad.start(); assert.equal(bad.refused, true);
  bad.stop();
});
