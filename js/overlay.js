// Surimpression : ligne lumineuse posée sur la voie, comme dans un jeu vidéo, balise de virage type J4, repère de destination.
// Repère de dessin : origine sous la caméra, axes est et nord. La forme proche vient de l'image (voie, courbure),
// la forme lointaine de l'itinéraire. Seuls h, yaw, pitch, roll, f, cx, cy de la caméra comptent.
import { angleDiff, toLocal } from './geo.js?v=5';
import { project, projectPolygon } from './projection.js?v=5';

const BLUE = '0,104,255';       // corps de la ligne
const DEEP = '6,40,140';        // liseré sombre : garde la ligne lisible sur un sol clair
const LIGHT = '226,250,255';    // filet clair : la fait briller la nuit
const GLOW = '40,190,255';
const SIGN = '#0a4396';         // bleu des panneaux, identique à l'interface
const START = 7;                // premier mètre dessiné : devant le capot
const NEAR_START = 4.5;         // m, le temps d'un virage serré
const REACH = 230;              // m ; au-delà la ligne se confond avec l'horizon
const HALF = 0.62;              // demi-largeur, m
const CHEVRON_GAP = 7;          // m, espacés : la chaussée et les piétons doivent rester visibles
const PASSED = 15;              // la balise reste le temps de finir de tourner, m

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ramp = (v, a, b) => clamp((v - a) / (b - a), 0, 1);
const mix = (a, b, t) => a + (b - a) * t;

/** Pose supposée parfaite : démonstration, ou téléphone fixé dans l'axe. */
const STEADY = { laneCenter: 0, laneTrust: 0, curvature: 0, curveTrust: 0, quality: 1 };

const FREE = { state: 'free', side: 0, fast: false };

const states = new WeakMap(); // portée de la ligne lissée dans le temps, par tracker

/**
 * pose : résultat de PoseFuser.current ; accuracy : précision du GPS en m ;
 * top : bas du bandeau de guidage en px, pour ne pas glisser la balise dessous ;
 * tools : {left, bottom} coin des boutons, à ne pas recouvrir non plus ; guide : LaneGuide.out ; pending : fourche franchie,
 * branche pas encore confirmée ; ahead : distance du véhicule qui précède, en m ; heading : direction de route retenue par la caméra ;
 * mask : {canvas, matrix} chaussée visible (alpha) et sa place à l'écran, facultatif.
 */
export function drawOverlay(ctx, { cam, tracker, laneOffset, width, height, time, pose = STEADY, accuracy = 0, mask = null, top = null, tools = null, guide = FREE, pending = false, ahead = null, heading }) {
  const route = tracker.route;
  if (!route || tracker.offRoute) { states.delete(tracker); return; }
  const view = { ...cam, x: 0, y: 0 };
  const s = tracker.s, speed = tracker.speed || 0;
  const next = nextStep(route, s);
  // Depuis une voie qui n'est pas confirmée, montrer la bretelle ferait couper des voies : la ligne reste dans la nôtre
  // et s'arrête avant la séparation. Le panneau, les voies et les flèches de rabattement disent le reste.
  const cut = guide.fast && ['doubt', 'bad', 'late'].includes(guide.state);
  const block = ahead !== null && !(next && !isGentle(next) && next.s - s < ahead + 2) ? s + ahead - 1 : Infinity;
  const end = Math.min(cut ? Math.max(next ? next.s - 15 : 0, s + 45) : pending ? s + 60 : reachFor(next, s), block);

  // Une manœuvre passée libère d'un coup la suite : la ligne s'y déroule progressivement.
  let st = states.get(tracker);
  if (!st || time < st.time || time - st.time > 1 || Math.abs(s - st.s) > 40) st = { end, time, s };
  const dt = time - st.time;
  st.end = end < st.end ? (block < st.end ? end : Math.max(end, st.end - 90 * dt)) : Math.min(end, st.end + 90 * dt);
  st.time = time; st.s = s;
  states.set(tracker, st);

  const range = clamp(speed * 13, 160, 400);
  const line = buildPath(route, s, Math.max(range + 30, st.end - s), laneOffset, pose, next, { base: heading, stay: cut ? (next?.s ?? s) - 15 : pending && guide.unsure ? s : Infinity, speed });
  const sure = branchCertainty(next, accuracy, speed);
  const togo = next ? next.s - s : Infinity;
  const merge = guide.side !== 0 && togo < 420;
  // Déjà amincie faute de marquage, elle s'estompe moins : il faut encore la voir.
  const low = mix(0.78, 0.55, pose.quality);
  const pale = pending || ['late', 'bad'].includes(guide.state) ? low : cut ? mix(low, 1, ramp(togo, 220, 380)) : 1;
  st.pale = clamp(pale, (st.pale ?? pale) - 1.5 * dt, (st.pale ?? pale) + 1.5 * dt);

  ctx.save();
  ctx.lineJoin = 'round';
  // En plein virage serré, la suite sort vite du cadre : la ligne commence un peu plus près.
  const tight = route.steps.some((k) => k.kind !== 'arrive' && !isGentle(k) && s > k.s - 14 && s < k.s + 12);
  st.start = clamp(tight ? NEAR_START : START, (st.start ?? START) - 4 * dt, (st.start ?? START) + 4 * dt);
  const start = block < Infinity ? clamp(block - s - 5, 5.5, st.start) : st.start;
  const marks = { ctx, cam: view, route, line, s, range, laneOffset, sure, width, height, top: top ?? (width < height ? 150 : 124), tools, quiet: cut, pending, late: guide.state === 'late' };
  drawMarkers({ ...marks, under: true });
  const paint = (g) => drawLine(g, view, line, { s, start, end: st.end, final: st.end >= route.length, step: next, time, quality: pose.quality, sure, pale: st.pale, blocked: block < Infinity, plain: cut || pending, merge });
  if (!pose.lost && st.end - s > start + 1) { if (mask) throughMask(ctx, mask, paint); else paint(ctx); }
  if (!pose.lost && merge && togo > 25) drawMerge(ctx, view, line, s, guide, pose, time, Math.min(st.end, block));
  drawMarkers(marks);
  ctx.restore();
}

const nextStep = (route, s) => route.steps.find((k) => k.s >= s && k.kind !== 'arrive') || null;
/** Fourche, bretelle, insertion : rien ne masque la suite. */
const isGentle = (step) => step.kind !== 'roundabout' && Math.abs(step.angle) < 0.87;

function reachFor(step, s) {
  if (!step) return s + REACH;
  // La branche à prendre est montrée en entier ; de loin, l'immeuble d'angle la cache en partie.
  const after = isGentle(step) ? 110 : 34 - 12 * ramp(step.s - s, 30, 70);
  return Math.min(s + REACH, step.s + after);
}

/**
 * A-t-on le droit de désigner une branche au sol ? Non si la branche voisine, ou le carrefour voisin, est plus près
 * que l'erreur du GPS. Renvoie 0 (non) à 1 (oui) ; le panneau et les voies, eux, restent affichés. Pur.
 */
export function branchCertainty(step, accuracy, speed = 0) {
  if (!step || !(accuracy > 0)) return 1;
  let sure = 1;
  if (step.branches?.length) {
    const out = step.out ?? step.angle;
    const nearest = Math.min(...step.branches.map((b) => Math.abs(angleDiff(b, out))));
    const apart = 2 * Math.sin(nearest / 2) * (speed > 18 ? 70 : 25); // écart entre les deux branches, un peu après la séparation
    sure = ramp(apart / accuracy, 0.6, 1.1);
  }
  if (Number.isFinite(step.clearance)) sure = Math.min(sure, ramp(step.clearance / accuracy, 0.8, 1.6));
  return sure;
}

/**
 * Ligne à suivre, par intégration de la courbure : celle de l'image de près, celle de l'itinéraire au loin et dans
 * les carrefours. stay : abscisse à partir de laquelle on ignore l'itinéraire (on reste dans sa voie). Intégrer évite tout raccord anguleux entre les deux. Exporté pour les tests.
 */
export function buildPath(route, s, reach, laneOffset, pose, step, { base = roadHeading(route, s), stay = Infinity, speed = 0 } = {}) {
  const end = Math.min(route.length, s + reach);
  let v = s, a = base, before = base;
  // Point de départ : le milieu de la voie vue dans l'image, à droite ou à gauche de la caméra.
  let x = Math.cos(a) * pose.laneCenter, y = -Math.sin(a) * pose.laneCenter;
  // Une glissière ou un bas-côté pris pour une ligne donne une fausse courbure. La carte connaît celle de la route à peu
  // près, et une voiture ne tourne pas plus que l'adhérence ne le permet : on borne la courbure vue autour de la sienne.
  const bend = angleDiff(route.pointAt(s + 25).heading, route.pointAt(s - 5).heading) / 30;
  const slack = clamp(0.9 / Math.max(1, speed) ** 2, 0.0012, 0.006) + 0.35 * Math.abs(bend);
  const out = [];
  const push = () => out.push({ x, y, s: v, nx: Math.cos(a), ny: -Math.sin(a), a });
  push();
  while (v < end - 0.01) {
    const d = v - s;
    const h = Math.min(end - v, d < 45 || (step && Math.abs(step.s - v) < 45) ? 1 : 3);
    const after = route.pointAt(v + h).heading;
    const turn = angleDiff(after, before);
    const own = v >= stay ? 0 : turn;
    // L'image ne sait pas où l'on tourne : elle cède la place avant la manœuvre.
    const seen = (pose.curveTrust || 0) * (1 - ramp(d, 35, 75)) * (step && stay === Infinity ? ramp(step.s - 10 - v, 0, 20) : 1);
    const da = mix(own, clamp(pose.curvature, bend - slack, bend + slack) * h, seen);
    // La voiture roule à droite de l'axe de la carte : dehors ou dedans, le virage n'a pas la même longueur.
    const len = Math.max(0.15 * h, h - laneOffset * own * (1 - seen));
    x += Math.sin(a + da / 2) * len; y += Math.cos(a + da / 2) * len;
    a += da; v += h; before = after;
    push();
  }
  return out;
}

/** Direction de la route en s, moyennée sur 20 m quand elle est droite : la carte est faite de segments un peu cassés. */
export function roadHeading(route, s) {
  const here = route.pointAt(s).heading;
  const around = [-10, -5, 5, 10].map((o) => angleDiff(route.pointAt(s + o).heading, here));
  return Math.max(...around.map(Math.abs)) > 0.15 ? here : here + around.reduce((t, v) => t + v, 0) / 5;
}

/** Point de la ligne à l'abscisse v, décalé de w à droite. */
function along(line, v, w = 0) {
  let lo = 0, hi = line.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (line[m].s <= v) lo = m; else hi = m; }
  const a = line[lo], b = line[hi], t = b.s > a.s ? clamp((v - a.s) / (b.s - a.s), 0, 1) : 0;
  const nx = a.nx + (b.nx - a.nx) * t, ny = a.ny + (b.ny - a.ny) * t;
  return { x: a.x + (b.x - a.x) * t + nx * w, y: a.y + (b.y - a.y) * t + ny * w, z: 0 };
}

function trace(ctx, pts) {
  if (pts.length < 3) return;
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

let sheet = null; // calque réutilisé d'une image à l'autre
/** Dessine sur un calque, n'en garde que la chaussée visible, puis le pose : la ligne passe derrière les véhicules. */
function throughMask(ctx, { canvas, matrix }, paint) {
  const { width, height } = ctx.canvas;
  sheet ??= document.createElement('canvas');
  if (sheet.width !== width || sheet.height !== height) { sheet.width = width; sheet.height = height; }
  const g = sheet.getContext('2d'), m = ctx.getTransform();
  g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, width, height);
  g.setTransform(m); g.lineJoin = 'round';
  paint(g);
  g.globalCompositeOperation = 'destination-in'; g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.transform(...matrix);
  g.drawImage(canvas, 0, 0);
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(sheet, 0, 0); ctx.restore();
}

function drawLine(ctx, cam, line, { s, start, end, final, step, time, quality, sure, pale = 1, blocked = false, plain = false, merge = false }) {
  const from = s + start, last = Math.min(end, line[line.length - 1].s);
  if (last - from < 1) return;
  const body = line.filter((p) => p.s > from && p.s < last);
  // Image illisible : la ligne s'affine et s'estompe. Dans un carrefour elle garde du corps, car là c'est la branche
  // à prendre qui compte ; si le GPS ne permet pas de la désigner, c'est elle qui s'estompe.
  // Elle garde pourtant du contraste : sans marquage au sol, elle est souvent le seul repère.
  const cross = step && !plain && step.s - 12 < last ? step.s - 12 : Infinity;
  const strong = Math.max(0.66 + 0.34 * quality, cross < Infinity ? 0.9 * (1 - ramp(cross - s, 25, 60)) : 0) * pale;
  const half = (v) => {
    const j = cross < Infinity ? ramp(v, cross, cross + 8) : 0, here = mix(0.36, HALF, quality);
    return mix(here, Math.max(here, 0.55) * mix(0.5, 1, sure), j);
  };

  // Vu de loin, un virage à plat ne fait que quelques pixels. Dès ~70 m on relève donc le bord extérieur du
  // ruban après le carrefour, comme un virage relevé ; il se repose sur la chaussée quand on arrive dessus.
  const bend = step && !blocked && !isGentle(step) && step.kind !== 'roundabout' && step.s < end ? step : null;
  const togo = bend ? bend.s - s : 0, side = bend ? Math.sign(bend.angle) : 0;
  const height = bend ? clamp((30 * Math.hypot(togo, 4)) / cam.f, 0.6, 3) * ramp(togo, 12, 40) * (1 - ramp(togo, 65, 80)) * sure : 0;
  const lift = (v, w) => (height ? height * ramp(v, bend.s - 5, bend.s + 5) * clamp((half(v) - side * w) / (2 * half(v)), 0, 1.1) : 0);
  const at = (v, w) => ({ ...along(line, v, w), z: lift(v, w) });
  /** Bande entre deux bords ; un bord = [fraction de la demi-largeur, supplément en m]. */
  const strip = (s0, s1, [k0, e0], [k1, e1]) => {
    if (s1 - s0 < 0.05) return;
    const part = body.filter((p) => p.s > s0 && p.s < s1);
    const edge = (k, e) => [
      at(s0, k * half(s0) + e),
      ...part.map((p) => { const w = k * half(p.s) + e; return { x: p.x + p.nx * w, y: p.y + p.ny * w, z: lift(p.s, w) }; }),
      at(s1, k * half(s1) + e)];
    trace(ctx, projectPolygon(cam, edge(k0, e0).concat(edge(k1, e1).reverse())));
  };

  // Trois morceaux : la voie actuelle, la branche à prendre, puis la fin en fondu.
  const sharp = step && step.s < end && !isGentle(step);
  const fadeA = blocked || plain ? Math.max(from + 0.5, last - (blocked ? 3 : 25)) : final ? last : clamp(sharp ? step.s + 16 : step && step.s < end ? step.s + 45 : s + 60, from + 1, last - 1);
  const mid = sure < 0.95 && cross < fadeA ? Math.max(from, cross) : fadeA;
  const soften = Math.min(mid + 9, fadeA);
  const P = (v) => { const p = along(line, v); return project(cam, p.x, p.y, 0); };
  const p0 = P(from), p1 = P(from + 2.5), a = P(fadeA), b = P(last), m = P(Math.min(mid, s + 60));
  const long = (p, q) => p && q && Math.hypot(p.x - q.x, p.y - q.y) > 1;
  const gradient = (p, q, stops, rgb) => {
    const g = ctx.createLinearGradient(p.x, p.y, q.x, q.y);
    for (const [t, al] of stops) g.addColorStop(t, `rgba(${rgb},${(al * strong).toFixed(3)})`);
    return g;
  };
  const fill = (style, s0, s1, bands) => {
    ctx.fillStyle = style; ctx.beginPath();
    for (const [e0, e1] of bands) strip(s0, s1, e0, e1);
    ctx.fill();
  };
  const soft = long(p0, m) && p1 ? clamp(Math.hypot(p1.x - p0.x, p1.y - p0.y) / Math.hypot(m.x - p0.x, m.y - p0.y), 0.02, 0.9) : 0;
  const layer = (rgb, near, far, bands) => {
    fill(soft ? gradient(p0, m, [[0, 0], [soft, near], [1, far]], rgb) : `rgba(${rgb},${near * strong})`, from, mid, bands);
    const dim = far * mix(0.3, 1, sure);
    if (mid < fadeA) { // passage progressif de la voie, sûre, à la branche, supposée
      const p = P(mid), q = P(soften);
      fill(long(p, q) ? gradient(p, q, [[0, far], [1, dim]], rgb) : `rgba(${rgb},${(dim * strong).toFixed(3)})`, mid, soften, bands);
      fill(`rgba(${rgb},${(dim * strong).toFixed(3)})`, soften, fadeA, bands);
    }
    if (last - fadeA > 0.5 && long(a, b)) fill(gradient(a, b, [[0, dim], [0.55, dim * 0.6], [1, 0]], rgb), fadeA, last, bands);
  };
  layer(GLOW, 0.1, 0.2, [[[-1, -0.55], [1, 0.55]]]);
  layer(GLOW, 0.16, 0.3, [[[-1, -0.24], [1, 0.24]]]);
  layer(BLUE, 0.42, 0.78, [[[-1, 0], [1, 0]]]); // plus légère de près : un piéton doit rester visible
  const rim = mix(0.11, 0.07, quality); // liseré plus épais quand la ligne est mince
  layer(DEEP, 0.85, 0.75, [[[-1, -rim], [-1, 0.02]], [[1, -0.02], [1, rim]]]);
  layer(LIGHT, 0.95, 0.95, [[[-1, 0], [-1, 0.11]], [[1, -0.11], [1, 0]]]);

  // Chevrons ancrés au sol : ils défilent sous la voiture à sa vitesse réelle. Une onde les parcourt vers l'avant.
  const chevron = (c, alpha, far) => {
    const H = half(c), W = H * 0.62, D = 0.75 * H / HALF * far, T = 0.6 * H / HALF * far;
    const pts = projectPolygon(cam, [at(c, -W), at(c + D, 0), at(c, W), at(c + T, W), at(c + D + T, 0), at(c + T, -W)]);
    ctx.beginPath(); trace(ctx, pts);
    ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`; ctx.fill();
  };
  const raised = height > 0.05;
  const stop = raised ? bend.s - 4 : last - 3;
  if (!merge) for (let c = Math.ceil((from + 1.5) / CHEVRON_GAP) * CHEVRON_GAP; c < Math.min(stop, s + 90); c += CHEVRON_GAP) {
    const d = c - s, wave = 0.5 + 0.5 * Math.cos(d / 8 - time * 4);
    const alpha = (0.55 + 0.4 * wave) * (1 - ramp(d, 45, 90)) * strong * (c > cross ? mix(0.3, 1, sure) : 1) * (sharp ? 1 - ramp(c, fadeA, last) : 1);
    if (alpha >= 0.03) chevron(c, alpha, 1 + ramp(d, 12, 60) * 2.2); // étirés au loin, sinon la perspective les écrase
  }
  if (raised) for (let c = bend.s + 2.5; c < last - 3; c += 3.2) chevron(c, 0.95 * Math.min(1, height) * strong * (1 - ramp(c, last - 8, last)), 1.3);
}

/** Flèches de rabattement, comme celles peintes sur autoroute : elles partent de notre voie et penchent vers le bon côté. */
function drawMerge(ctx, cam, line, s, guide, pose, time, end) {
  const side = guide.side, edge = pose.laneTrust > 0.5 ? pose.laneWidth / 2 : 1.75;
  const base = guide.state === 'bad' ? 1 : 0.8;
  for (let i = 0; i < 3; i++) {
    const k = 1 + 0.55 * i, v0 = s + [9.5, 19, 36][i], long = 7 * k;
    if (v0 + long > end + 12) break;
    const at = (w, v) => ({ ...along(line, v0 + v * long, side * w), z: 0 });
    // Tige courbe puis pointe : ne dépasse jamais le bord de la voie.
    const shaft = 0.2, head = 0.62, tipW = edge - 0.1, neckW = tipW - 0.75;
    const mid = (t) => -0.7 + (neckW + 0.7) * t * t;
    const left = [], right = [];
    for (let t = 0; t <= 1.001; t += 0.125) { left.push(at(mid(t) - shaft, 0.72 * t)); right.unshift(at(mid(t) + shaft, 0.72 * t - 0.02)); }
    const shape = [...left, at(neckW - head * 0.75, 0.86), at(tipW, 1), at(neckW + head * 0.8, 0.5), ...right];
    const pts = projectPolygon(cam, shape), wave = 0.72 + 0.28 * Math.cos(i * 1.6 - time * 5);
    ctx.globalAlpha = base * wave;
    ctx.beginPath(); trace(ctx, pts);
    ctx.lineWidth = 5; ctx.strokeStyle = `rgb(${DEEP})`; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.fill();
  }
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------- Objets dressés dans la scène

/** under : seulement ce qui passe sous la ligne (les branches à ne pas prendre). */
function drawMarkers({ ctx, cam, route, line, s, range, laneOffset, sure, width, height, top, tools, quiet, pending, late, under = false }) {
  const here = route.pointAt(s), start = line[0];
  // Point de l'axe de la carte à l'abscisse v, décalé de w à droite, calé sur la ligne dessinée.
  const at = (v, w = 0) => {
    if (v >= s) {
      const p = along(line, v, w - laneOffset);
      let i = line.findIndex((q) => q.s >= v); if (i < 0) i = line.length - 1;
      return { x: p.x, y: p.y, heading: line[i].a };
    }
    const p = route.pointAt(v), q = toLocal(here, p); // déjà dépassé
    return {
      x: q.x + start.x - laneOffset * Math.cos(here.heading) + w * Math.cos(p.heading),
      y: q.y + start.y + laneOffset * Math.sin(here.heading) - w * Math.sin(p.heading), heading: p.heading,
    };
  };

  const left = route.length - s;
  if (left < 180 && !under) drawDestination(ctx, cam, at(route.length, laneOffset), 1 - ramp(left, 140, 180), width, height);

  const step = route.steps.find((k) => k.kind !== 'arrive' && k.s > s - PASSED);
  if (!step || step.s - s > range) return;
  if (late || (pending && step.s < s)) return;
  if (under && quiet) return; // place des autres branches inconnue depuis une voie incertaine
  if (under) { drawOthers(ctx, cam, step, at, step.s - s, sure); return; }
  const d = step.s - s;
  const alpha = Math.min(1 - ramp(d, range - 30, range), isGentle(step) ? 1 - ramp(-d, 0, 4) : 1 - ramp(-d, PASSED - 9, PASSED)); // une bretelle passée ne se rappelle plus
  if (alpha < 0.02) return;
  // De près, la ligne et le bandeau suffisent : la balise s'efface pour laisser voir le carrefour. Sauf si la branche
  // sort du cadre, ce qui arrive vite en portrait : il faut alors un rappel du côté où tourner.
  const turnAt = at(step.s + 6, laneOffset), seen = project(cam, turnAt.x, turnAt.y, 0);
  const visible = d > -2 && seen && seen.x > 0 && seen.x < width;
  const soft = alpha * (visible ? 0.15 + 0.85 * ramp(d, 12, 32) : Math.max(0.8, ramp(d, 12, 32)));
  drawBeacon(ctx, cam, step, at, soft, laneOffset, width, top, tools);
}

/** Les autres sorties du carrefour : un trait gris court et barré, pour qu'on voie d'un coup laquelle n'est pas la bonne. */
function drawOthers(ctx, cam, step, at, d, sure) {
  if (!step.branches?.length || sure < 0.6) return;
  const alpha = sure * ramp(d, 3, 10) * (1 - ramp(d, 60, 85));
  if (alpha < 0.05) return;
  // Centre du carrefour : prolongement de la rue d'arrivée, avant l'arrondi du tracé.
  const back = Math.min(14, step.s), a = at(step.s - back);
  const cx = a.x + Math.sin(a.heading) * back, cy = a.y + Math.cos(a.heading) * back;
  const out = step.out ?? step.angle;
  ctx.lineCap = 'butt';
  for (const b of step.branches) {
    const away = Math.abs(angleDiff(b, out));
    // On ne marque la branche que là où elle est vraiment séparée de la nôtre.
    const r0 = Math.max(9, 3.2 / Math.max(0.02, Math.sin(Math.min(away, 1.57))));
    if (r0 > 60) continue;
    const dir = a.heading + b, pt = (r) => project(cam, cx + Math.sin(dir) * r, cy + Math.cos(dir) * r, 0);
    const p = pt(r0), q = pt(r0 + (r0 > 12 ? 14 : 7));
    if (!p || !q || p.depth < 3 || q.depth < 3) continue;
    // Tracé à l'écran, d'épaisseur bornée : à plat, une rue de côté ne ferait qu'un pixel.
    let ux = q.x - p.x, uy = q.y - p.y; const l = Math.hypot(ux, uy) || 1; ux /= l; uy /= l;
    const size = clamp((0.4 * cam.f) / p.depth, 3.5, 9), len = clamp(l, 16, 60);
    const ex = p.x + ux * len, ey = p.y + uy * len, mx = p.x + ux * len * 0.6, my = p.y + uy * len * 0.6, bar = size * 1.4;
    const k = 0.75, bx = (-uy + ux * k) * bar, by = (ux + uy * k) * bar; // barre en biais
    for (const [color, extra] of [['rgba(13,23,38,.6)', 3], ['rgb(190,197,206)', 0]]) {
      ctx.globalAlpha = alpha * 0.9; ctx.strokeStyle = color;
      ctx.lineWidth = size + extra; ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(ex, ey); ctx.stroke();
    }
    for (const [color, w] of [['rgba(13,23,38,.6)', size * 0.6 + 3], ['rgb(190,197,206)', size * 0.6]]) {
      ctx.strokeStyle = color; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(mx - bx, my - by); ctx.lineTo(mx + bx, my + by); ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

function drawBeacon(ctx, cam, step, at, alpha, laneOffset, width, top, tools) {
  // Angle du carrefour : prolongement de la rue d'arrivée depuis un point situé avant l'arrondi.
  const back = Math.min(14, step.s);
  const a = at(step.s - back), yaw = a.heading, dx = Math.sin(yaw), dy = Math.cos(yaw), rx = dy, ry = -dx;
  const gentle = isGentle(step), round = step.kind === 'roundabout';
  const beyond = back + (gentle ? 14 : 10.5);        // de l'autre côté du carrefour
  const turnSide = Math.sign(step.angle) || 1;
  const ax = a.x + dx * beyond, ay = a.y + dy * beyond;
  const p = project(cam, ax + rx * laneOffset, ay + ry * laneOffset, cam.h); // bout de la route, vu de notre voie
  if (!p || p.depth < 1.5) return;
  const W = round || gentle ? 1.5 : 4.4, H = round || gentle ? 1.5 : 1.3; // m, taille réelle
  const real = cam.f / p.depth;
  const near = 1 - ramp(p.depth, 40, 150); // discrète de loin, franche à l'approche
  const min = (round || gentle ? 46 + 20 * near : 78 + 50 * near) / W; // px/m pour rester lisible
  const max = Math.min(width * (round || gentle ? 0.26 : 0.31), 230) / W;
  let scale = clamp(real, min, max) / real;
  // Au-dessus des toits de voitures, pour ne pas cacher celle qui nous précède. Sous le bandeau de
  // guidage (haut gauche), on descend d'abord la balise, puis on la réduit.
  const half = (W * scale * real) / 2, room = p.y - top - 10;
  // Du côté où l'on tourne, sans jamais couvrir le bout de la route ni sortir de l'écran.
  const under = tools && p.y - Math.min(room, 0.065 * cam.f + (H * scale * real)) < tools.bottom + 12; // à hauteur des boutons
  const px = clamp(p.x + turnSide * (half + Math.max(16, 2.4 * real)), half + 8, Math.max(half + 8, (under ? tools.left : width) - half - 8));
  const aside = laneOffset + (px - p.x) / real;
  const x = ax + rx * aside, y = ay + ry * aside;
  // Bas de la balise au-dessus de la tête d'un piéton situé à 10 m ou plus (13 m si le bandeau manque de place).
  const crowded = px - half < 330 && room > 30;
  const clear = Math.min(0.065 * cam.f, crowded ? room * 0.45 : Infinity);
  const base = cam.h + clear / real;
  if (crowded) scale = Math.min(scale, Math.max(20, room - clear) / (H * real));

  const w = W * scale, h = H * scale;
  const S = (u, v) => ({ x: x + rx * (u - 0.5) * w, y: y + ry * (u - 0.5) * w, z: base + v * h }); // u à droite, v en haut
  const poly = (pts, color) => { ctx.fillStyle = color; ctx.beginPath(); trace(ctx, projectPolygon(cam, pts)); ctx.fill(); };
  ctx.globalAlpha = alpha * (px - half < 330 ? ramp(room, 34, 60) : 1); // pas de place sous le bandeau : on s'en passe

  const m = 0.055, mu = (m * h) / w; // filet blanc
  poly([S(-mu, -m), S(1 + mu, -m), S(1 + mu, 1 + m), S(-mu, 1 + m)], 'rgba(10,20,40,.35)');
  poly([S(0, 0), S(1, 0), S(1, 1), S(0, 1)], '#fff');
  poly([S(mu, m), S(1 - mu, m), S(1 - mu, 1 - m), S(mu, 1 - m)], SIGN);

  if (round) roundabout(ctx, cam, step, S, poly);
  else if (gentle) slantedArrow(step.angle, S, poly);
  else {
    const dir = step.angle < 0 ? -1 : 1, k = h / w, n = 4;
    const pitchU = (1 - 2 * mu) / n, arm = 0.36 * k, thick = 0.33 * k;
    for (let i = 0; i < n; i++) {
      const c = mu + pitchU * (i + 0.5), U = (o) => 0.5 + dir * (c + o - 0.5), lo = 0.13, hi = 0.87;
      const o0 = -(arm + thick) / 2;
      poly([S(U(o0), lo), S(U(o0 + thick), lo), S(U(o0 + thick + arm), 0.5), S(U(o0 + thick), hi), S(U(o0), hi), S(U(o0 + arm), 0.5)], '#fff');
    }
  }
  ctx.globalAlpha = 1;
}

/** Flèche unique, inclinée dans le sens de la fourche ou de l'insertion. */
function slantedArrow(angle, S, poly) {
  const t = clamp(angle, -0.8, 0.8) || 0, c = Math.cos(t), s = Math.sin(t);
  const P = (x, y) => S(0.5 + x * c + y * s, 0.5 - x * s + y * c);
  poly([P(-0.075, -0.34), P(0.075, -0.34), P(0.075, 0.08), P(0.24, 0.08), P(0, 0.37), P(-0.24, 0.08), P(-0.075, 0.08)], '#fff');
}

/** Giratoire vu du dessus : anneau, entrée en bas, flèche vers la sortie, numéro au centre. */
function roundabout(ctx, cam, step, S, poly) {
  const cx = 0.5, cy = 0.53, r = 0.2, t = 0.085, exit = clamp(step.angle, -2.7, 2.7);
  const pt = (a, q) => S(cx + Math.sin(a) * q, cy + Math.cos(a) * q); // a = 0 en haut, sens horaire
  const ring = (a0, a1, color) => {
    const o = [], i = [];
    for (let k = 0; k <= 28; k++) { const a = a0 + ((a1 - a0) * k) / 28; o.push(pt(a, r + t / 2)); i.unshift(pt(a, r - t / 2)); }
    poly(o.concat(i), color);
  };
  ring(0, 2 * Math.PI, 'rgba(255,255,255,.38)');
  ring(Math.PI, exit, '#fff'); // on tourne à droite en entrant, donc dans le sens antihoraire
  poly([S(cx - t / 2, 0.09), S(cx + t / 2, 0.09), S(cx + t / 2, cy - r + 0.03), S(cx - t / 2, cy - r + 0.03)], '#fff');
  const E = (q, w) => S(cx + Math.sin(exit) * q + Math.cos(exit) * w, cy + Math.cos(exit) * q - Math.sin(exit) * w);
  poly([E(r, -t / 2), E(0.29, -t / 2), E(0.29, -0.11), E(0.41, 0), E(0.29, 0.11), E(0.29, t / 2), E(r, t / 2)], '#fff');
  if (!step.exit) return;
  const c = S(cx, cy), p = project(cam, c.x, c.y, c.z), top = S(cx, cy + 0.26), q = project(cam, top.x, top.y, top.z);
  if (!p || !q) return;
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `800 ${Math.max(8, p.y - q.y).toFixed(1)}px system-ui, sans-serif`;
  ctx.fillText(String(step.exit), p.x, p.y);
}

function drawDestination(ctx, cam, d, alpha, width, height) {
  const base = project(cam, d.x, d.y, 0);
  if (!base || alpha < 0.02) return;
  ctx.globalAlpha = alpha;
  // Cible au sol
  const disc = (r, color) => {
    const pts = [];
    for (let i = 0; i < 32; i++) pts.push({ x: d.x + Math.cos(i * Math.PI / 16) * r, y: d.y + Math.sin(i * Math.PI / 16) * r, z: 0 });
    ctx.fillStyle = color; ctx.beginPath(); trace(ctx, projectPolygon(cam, pts)); ctx.fill();
  };
  disc(1.9, 'rgba(255,255,255,.9)'); disc(1.6, `rgba(18,84,196,.75)`); disc(0.7, 'rgba(255,255,255,.95)');
  // Épingle : 3 m de haut, jamais moins de 74 px ni plus d'un tiers de l'écran.
  const h = clamp((3 * cam.f) / base.depth, 74, Math.max(74, height * 0.34)), r = h * 0.3, X = base.x, Y = base.y - h + r;
  const drop = (q) => {
    const a = Math.asin(q / (h - r)) , c = Math.cos(a) * q, s = Math.sin(a) * q;
    ctx.beginPath(); ctx.moveTo(X, base.y - (r - q) * 1.6); ctx.lineTo(X - c, Y + s); ctx.arc(X, Y, q, Math.PI - a, a); ctx.closePath();
  };
  ctx.fillStyle = 'rgba(10,20,40,.25)'; drop(r * 1.06); ctx.fill();
  ctx.fillStyle = '#fff'; drop(r); ctx.fill();
  ctx.fillStyle = SIGN; drop(r * 0.86); ctx.fill();
  // Drapeau à damier : arrivée
  const u = r * 0.2, gx = X - 2 * u, gy = Y - 1.5 * u;
  ctx.fillStyle = '#fff'; ctx.fillRect(gx - u * 0.45, gy - u * 0.4, u * 0.4, u * 4.6);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) if ((i + j) % 2 === 0) ctx.fillRect(gx + i * u, gy + j * u, u + 0.2, u + 0.2);
  ctx.globalAlpha = 1;
}
