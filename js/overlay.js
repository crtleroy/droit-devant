// Surimpression : tapis bleu posé sur la voie, balise de virage type J4, repère de destination.
// La caméra est à l'origine du repère de Route.ahead (le véhicule) : seuls h, yaw, pitch, f, cx, cy comptent.
import { toLocal } from './geo.js';
import { project, projectPolygon } from './projection.js';

const BLUE = '18,84,196';       // tapis, un peu plus lumineux que les panneaux pour rester bleu en transparence
const SIGN = '#0a4396';         // bleu des panneaux, identique à l'interface
const START = 1.2;              // premier mètre dessiné devant la caméra
const REACH = 110;              // portée du tapis en ligne droite, m
const AFTER = 25;               // au-delà d'une manœuvre, m
const CHEVRON_GAP = 9;          // m, espacés : la chaussée et les piétons doivent rester visibles
const PASSED = 15;              // la balise reste le temps de finir de tourner, m

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ramp = (v, a, b) => clamp((v - a) / (b - a), 0, 1);

const states = new WeakMap(); // portée du tapis lissée dans le temps, par tracker

export function drawOverlay(ctx, { cam, tracker, laneOffset, width, height, time }) {
  const route = tracker.route;
  if (!route || tracker.offRoute) { states.delete(tracker); return; }
  const view = { ...cam, x: 0, y: 0 };
  const s = tracker.s;
  const next = nextStep(route, s);
  const end = reachFor(next, s);

  // Une manœuvre passée libère d'un coup la suite : le tapis s'y déroule progressivement.
  let st = states.get(tracker);
  if (!st || time < st.time || time - st.time > 1 || Math.abs(s - st.s) > 40) st = { end, time, s };
  const dt = time - st.time;
  st.end = end < st.end ? Math.max(end, st.end - 60 * dt) : Math.min(end, st.end + 45 * dt);
  st.time = time; st.s = s;
  states.set(tracker, st);

  ctx.save();
  ctx.lineJoin = 'round';
  const line = sampleLine(route.ahead(s, st.end - s, laneOffset));
  line.final = st.end >= route.length; // le tapis s'arrête net à destination
  if (line.length > 2) drawCarpet(ctx, view, line, s, st.end, next, time, width < height ? 0.78 : 1);
  drawMarkers(ctx, view, route, s, tracker.speed || 0, laneOffset, width, height);
  ctx.restore();
}

const nextStep = (route, s) => route.steps.find((k) => k.s >= s && k.kind !== 'arrive') || null;
const isGentle = (step) => step.kind !== 'roundabout' && Math.abs(step.angle) < 0.87; // fourche, insertion : rien ne masque la suite

function reachFor(step, s) {
  if (!step) return s + REACH;
  // De loin, la rue d'après est cachée par l'immeuble d'angle : on n'en montre que l'amorce.
  const after = isGentle(step) ? 60 : AFTER - 11 * ramp(step.s - s, 15, 45);
  return Math.min(s + REACH, step.s + after);
}

/** Ligne du véhicule, adoucie (les points de Route sont espacés de 2 m) et munie de ses normales. */
function sampleLine(pts) {
  const out = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[i], c = pts[i + 1], d = pts[Math.min(pts.length - 1, i + 2)];
    const n = Math.hypot(b.x, b.y) < 35 ? 3 : 1;
    for (let k = 0; k < n; k++) { // Catmull-Rom
      const t = k / n, t2 = t * t, t3 = t2 * t;
      const f = (p, q, r, u) => 0.5 * (2 * q + (r - p) * t + (2 * p - 5 * q + 4 * r - u) * t2 + (3 * q - p - 3 * r + u) * t3);
      out.push({ x: f(a.x, b.x, c.x, d.x), y: f(a.y, b.y, c.y, d.y), s: b.s + (c.s - b.s) * t });
    }
  }
  if (pts.length) out.push({ ...pts[pts.length - 1] });
  for (let i = 0; i < out.length; i++) {
    const p = out[Math.max(0, i - 1)], q = out[Math.min(out.length - 1, i + 1)], l = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    out[i].nx = (q.y - p.y) / l; out[i].ny = -(q.x - p.x) / l; // vers la droite
  }
  return out;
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

function drawCarpet(ctx, cam, line, s, end, step, time, HALF) {
  const from = s + START, last = line[line.length - 1].s;
  if (last - from < 1) return;
  const body = line.filter((p) => p.s > from && p.s < last);
  // Vu de loin, un virage à plat ne fait que quelques pixels. Dès ~70 m on relève donc le bord extérieur du
  // ruban après le carrefour, comme un virage relevé ; il se repose sur la chaussée quand on arrive dessus.
  const bend = step && !isGentle(step) && step.kind !== 'roundabout' && step.s < end ? step : null;
  const togo = bend ? bend.s - s : 0, side = bend ? Math.sign(bend.angle) : 0;
  const height = bend ? clamp((30 * Math.hypot(togo, 4)) / cam.f, 0.6, 3) * ramp(togo, 12, 40) * (1 - ramp(togo, 65, 80)) : 0;
  const lift = (v, w) => (height ? height * ramp(v, bend.s - 5, bend.s + 5) * clamp((HALF - side * w) / (2 * HALF), 0, 1.1) : 0);
  const at = (v, w) => ({ ...along(line, v, w), z: lift(v, w) });
  const strip = (s0, s1, w0, w1) => {
    const part = body.filter((p) => p.s > s0 && p.s < s1);
    const edge = (w) => [at(s0, w), ...part.map((p) => ({ x: p.x + p.nx * w, y: p.y + p.ny * w, z: lift(p.s, w) })), at(s1, w)];
    trace(ctx, projectPolygon(cam, edge(w0).concat(edge(w1).reverse())));
  };

  // Deux morceaux : l'un uni, l'autre estompé par un dégradé à l'écran le long du tracé.
  const cut = step && step.s < end && !isGentle(step);
  const fadeA = Math.max(from, Math.min(cut ? Math.max(step.s + 5, end - 13) : s + 38, end - 3)), fadeB = end;
  const a = project(cam, ...xyz(along(line, fadeA))), b = project(cam, ...xyz(along(line, fadeB)));
  const fades = !line.final && a && b && fadeA < last && Math.hypot(a.x - b.x, a.y - b.y) > 1;
  const layer = (rgb, alpha, bands) => {
    ctx.fillStyle = `rgba(${rgb},${alpha})`; ctx.beginPath();
    for (const [w0, w1] of bands) strip(from, fades ? fadeA : last, w0, w1);
    ctx.fill();
    if (!fades) return;
    const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
    g.addColorStop(0, `rgba(${rgb},${alpha})`); g.addColorStop(0.6, `rgba(${rgb},${alpha * 0.55})`); g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g; ctx.beginPath();
    for (const [w0, w1] of bands) strip(fadeA, last, w0, w1);
    ctx.fill();
  };
  // Tout tient dans les bords, blanc doublé de bleu : lisibles sur sol clair comme sombre. Le milieu reste
  // presque transparent, un piéton ou un vélo ne doit pas être teinté.
  layer(BLUE, 0.12, [[-HALF, HALF]]);
  layer(BLUE, 0.92, [[-HALF - 0.12, -HALF + 0.02], [-HALF + 0.13, -HALF + 0.25], [HALF - 0.02, HALF + 0.12], [HALF - 0.25, HALF - 0.13]]);
  layer('255,255,255', 0.97, [[-HALF, -HALF + 0.15], [HALF - 0.15, HALF]]);
  if (height > 0.05) { // l'amorce du virage, plus pleine au loin, s'éclaircit en approche : un piéton peut traverser là
    ctx.fillStyle = `rgba(${BLUE},${((0.1 + 0.35 * ramp(togo, 25, 45)) * Math.min(1, height)).toFixed(3)})`; ctx.beginPath();
    strip(Math.max(from, bend.s - 3), last - 0.5, -HALF + 0.15, HALF - 0.15); ctx.fill();
  }

  // Chevrons ancrés au sol : ils défilent avec la route. Une onde lente les parcourt vers l'avant.
  const D = 0.7, T = 0.55, W = HALF * 0.55;
  const chevron = (c, alpha, far) => {
    const p = [at(c, -W), at(c + D * far, 0), at(c, W), at(c + T * far, W), at(c + (D + T) * far, 0), at(c + T * far, -W)];
    const pts = projectPolygon(cam, p);
    ctx.beginPath(); trace(ctx, pts);
    ctx.lineWidth = 2; ctx.strokeStyle = `rgba(${BLUE},${(alpha * 0.8).toFixed(3)})`; ctx.stroke();
    ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`; ctx.fill();
  };
  const stop = bend && height > 0.05 ? bend.s - 4 : last - 2.4;
  for (let c = Math.ceil((from + 0.6) / CHEVRON_GAP) * CHEVRON_GAP; c < Math.min(stop, s + 75); c += CHEVRON_GAP) {
    const d = c - s;
    const wave = 0.5 + 0.5 * Math.cos(d / 9 - time * 3.2);
    const alpha = (0.42 + 0.22 * wave) * (1 - ramp(d, 40, 75)) * (cut ? 1 - ramp(c, fadeA, fadeB - 1) : 1);
    if (alpha >= 0.03) chevron(c, alpha, 1 + ramp(d, 12, 50) * 1.3); // étirés au loin, sinon la perspective les écrase
  }
  if (height > 0.05) for (let c = bend.s + 2.5; c < last - 3; c += 3) chevron(c, 0.95 * Math.min(1, height) * (1 - ramp(c, last - 6, last)), 1.3);
}
const xyz = (p) => [p.x, p.y, 0];

// ---------------------------------------------------------------- Objets dressés dans la scène

function drawMarkers(ctx, cam, route, s, speed, laneOffset, width, height) {
  const here = route.pointAt(s);
  const ox = laneOffset * Math.cos(here.heading), oy = -laneOffset * Math.sin(here.heading);
  // Point de l'itinéraire dans le repère du véhicule, décalé de w à droite.
  const at = (v, w = 0) => {
    const p = route.pointAt(v), q = toLocal(here, p);
    return { x: q.x - ox + w * Math.cos(p.heading), y: q.y - oy - w * Math.sin(p.heading), heading: p.heading };
  };
  const range = clamp(speed * 13, 160, 400);

  const left = route.length - s;
  if (left < 180) drawDestination(ctx, cam, at(route.length, laneOffset), 1 - ramp(left, 140, 180), width, height);

  const step = route.steps.find((k) => k.kind !== 'arrive' && k.s > s - PASSED);
  if (!step || step.s - s > range) return;
  const d = step.s - s;
  const alpha = Math.min(1 - ramp(d, range - 30, range), 1 - ramp(-d, PASSED - 9, PASSED));
  if (alpha < 0.02) return;
  // De près, le ruban et le bandeau suffisent : la balise s'efface pour laisser voir le carrefour.
  const soft = alpha * (0.15 + 0.85 * ramp(d, 12, 32));
  drawBeacon(ctx, cam, step, at, soft, laneOffset, width, height);
}

function drawBeacon(ctx, cam, step, at, alpha, laneOffset, width, height) {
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
  const half = (W * scale * real) / 2, room = p.y - (width < height ? 160 : 134);
  // Du côté où l'on tourne, sans jamais couvrir le bout de la route ni sortir de l'écran.
  const px = clamp(p.x + turnSide * (half + Math.max(16, 2.4 * real)), half + 8, width - half - 8);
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
  ctx.globalAlpha = alpha;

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
  disc(1.9, 'rgba(255,255,255,.9)'); disc(1.6, `rgba(${BLUE},.75)`); disc(0.7, 'rgba(255,255,255,.95)');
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
