// Lecture de la route dans l'image : horizon, point de fuite, bords de la voie, courbure.
// Pur calcul, sans DOM : tourne dans un Web Worker comme sous Node.
//
// Principe
//  1. Ligne par ligne, on cherche des bandes claires étroites entre deux zones plus sombres (la peinture).
//  2. Les bandes de lignes voisines sont chaînées en segments.
//  3. Les segments votent pour l'horizon, la direction et la courbure qui les rendent tous parallèles au sol.
//  4. Les meilleures hypothèses sont ajustées par moindres carrés robustes sur les points eux-mêmes.
//  5. La confiance vient de l'incertitude de cet ajustement et de ce qu'il n'explique pas.
//
// Modèle, dans l'image redressée du roulis : une ligne parallèle à la route, à X mètres de la caméra, suit
//   u = vx + m·(v - vy) + K/(v - vy),   m proportionnel à X, K proportionnel à la courbure.
//
// Conventions de la vue renvoyée
//  - (vanishX, horizonY) est un point de l'image d'entrée : la direction de la route AU NIVEAU DE LA VOITURE.
//    L'horizon passe par ce point avec la pente tan(roll). En courbe, la route semble fuir à côté de ce point :
//    c'est `curvature` qui porte l'écart.
//  - La position au sol à la distance z est X + curvature·z²/2.
//  - Les mètres supposent une caméra à 1,3 m : téléphone plus bas, voie lue plus large que nature.
//  - `roll` est repris des capteurs (des lignes parallèles ne le révèlent pas), null s'ils ne le donnent pas.
//  - `lanes` = {count, current, confidence}, current compté à partir de 1 depuis la gauche ; null dès que c'est douteux.
//  - `edges` = {fromLeft, fromRight, confidence} : rang de notre voie depuis chaque bord CONTINU de la chaussée (1 = voie
//    extrême), null du côté où ce bord n'est pas vu. Suffit pour savoir s'il reste des voies à traverser vers une sortie.
//    Sur une rue à double sens, fromLeft peut compter les voies d'en face.
//  - `ahead` = {distance, confidence} : arrière du véhicule qui nous précède dans la voie, en m (moins de 35), ou null.
//  - `divergence` 0..1 : peinture qui part ailleurs que notre route (bretelle, carrefour).
//  - `prior` doit venir des capteurs seuls : l'écart capteurs-image est suivi ici, le corriger en amont le compterait deux fois.
//  - Largeur d'image conseillée : 360 px ; à 240, les tirets lointains se perdent.
//  - Un pixel d'alpha < 128 est ignoré (zone masquée).
//  - L'axe optique est supposé au centre de l'image.

const H = 1.3; // hauteur de caméra du contrat, en mètres
const DEG = Math.PI / 180;
const MAX_WIDTH = 500; // au-delà, l'image est réduite de moitié avant l'analyse
const PITCH_RANGE = 13 * DEG; // écart maximal cherché entre le capteur et l'image
const YAW_RANGE = 17 * DEG;
const CURVES = [0, 0.0007, -0.0007, 0.0016, -0.0016, 0.0035, -0.0035, 0.007, -0.007, 0.013, -0.013];
const SCALES = [2, 3, 5, 8, 12, 18, 27];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ramp = (v, a, b) => clamp((v - a) / (b - a), 0, 1);

const EMPTY = (t) => ({
  t, confidence: 0, horizonY: null, vanishX: null, roll: null, lane: null, lanes: null, edges: null, ahead: null, curvature: null, divergence: 0,
});

/** RGBA -> clarté (moyenne rouge-vert : la peinture jaunie par les phares y reste claire) et pixels valides. */
function luminance({ data, width, height }) {
  const k = width > MAX_WIDTH ? Math.ceil(width / MAX_WIDTH) : 1;
  const w = Math.floor(width / k);
  const h = Math.floor(height / k);
  const lum = new Float32Array(w * h);
  const bad = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < k; i++) {
          const p = ((y * k + j) * width + x * k + i) * 4;
          s += data[p] + data[p + 1];
          if (data[p + 3] < 128) bad[y * w + x] = 1;
        }
      }
      lum[y * w + x] = s / (2 * k * k);
    }
  }
  return { lum, bad, w, h, k };
}

/** Redresse l'image du roulis : une ligne parallèle à l'horizon de travers échapperait à la lecture ligne par ligne. */
function upright(im, cr, sr) {
  const { lum, bad, w, h } = im;
  const W = Math.ceil(w * cr + h * Math.abs(sr)) & ~1;
  const out = new Float32Array(W * h);
  const no = new Uint8Array(W * h);
  for (let y = 0; y < h; y++) {
    const v = y - h / 2;
    for (let x = 0; x < W; x++) {
      const u = x - W / 2;
      const X = cr * u - sr * v + w / 2;
      const Y = sr * u + cr * v + h / 2;
      const i = Math.floor(X), j = Math.floor(Y);
      const o = y * W + x;
      if (i < 0 || j < 0 || i >= w - 1 || j >= h - 1) { no[o] = 1; continue; }
      const p = j * w + i, a = X - i, b = Y - j;
      out[o] = (lum[p] * (1 - a) + lum[p + 1] * a) * (1 - b) + (lum[p + w] * (1 - a) + lum[p + w + 1] * a) * b;
      no[o] = bad[p] | bad[p + 1] | bad[p + w] | bad[p + w + 1];
    }
  }
  return { lum: out, bad: no, w: W, h, k: im.k };
}

/** Bandes claires d'une ligne d'image : [{x, y, w, r}] centre, largeur et contraste. */
function rowRidges(im, y, maxW, work, out) {
  const { lum, bad, w } = im;
  const { sum, inv, best, scale, diff } = work;
  const o = y * w;
  let noise = 0;
  sum[0] = 0; inv[0] = 0;
  for (let x = 0; x < w; x++) {
    sum[x + 1] = sum[x] + lum[o + x];
    inv[x + 1] = inv[x] + bad[o + x];
    best[x] = 0;
    if (x) { diff[x] = Math.min(20, Math.abs(lum[o + x] - lum[o + x - 1])); noise += diff[x]; }
  }
  noise /= w;
  for (const s of SCALES) {
    if (s > maxW) break;
    const gap = (s >> 1) + 1;
    const half = s >> 1;
    const side = Math.max(2, s);
    for (let x = half + gap + side; x < w - half - gap - side - 1; x++) {
      const a = x - half;
      const b = a + s;
      const l0 = a - gap - side;
      const r1 = b + gap + side;
      if (inv[r1] !== inv[l0]) continue;
      const c = (sum[b] - sum[a]) / s;
      const l = (sum[a - gap] - sum[l0]) / side;
      const r = (sum[r1] - sum[b + gap]) / side;
      const v = c - Math.max(l, r);
      if (v > best[x]) { best[x] = v; scale[x] = s; }
    }
  }
  for (let x = 4; x < w - 4; x++) {
    const v = best[x];
    if (v < 4 || v < 1.6 * noise) continue;
    const s = scale[x];
    let top = true;
    for (let i = Math.max(0, x - s); top && i <= Math.min(w - 1, x + s); i++) if (best[i] > v || (best[i] === v && i < x)) top = false;
    if (!top) continue;
    // bords à mi-hauteur, au sous-pixel
    const a = x - (s >> 1);
    let peak = 0;
    for (let i = a; i < a + s; i++) peak = Math.max(peak, lum[o + i]);
    if (v < 0.05 * peak) continue;
    const mid = peak - Math.max(v, peak * 0.05) * 0.5;
    let l = x, r = x;
    while (l > 0 && (lum[o + l] >= mid || l > x) && x - l < 2 * s) l--;
    while (r < w - 1 && lum[o + r] >= mid && r - x < 2 * s) r++;
    if (l === x || r === x) continue;
    const xl = l + (mid - lum[o + l]) / (lum[o + l + 1] - lum[o + l] || 1);
    const xr = r - (mid - lum[o + r]) / (lum[o + r - 1] - lum[o + r] || 1);
    const width = xr - xl;
    if (!(width > 0.6) || width > 2 * s + 3) continue;
    out.push({ x: (xl + xr) / 2, y, w: width, r: v });
  }
}

/** Toutes les bandes claires sous y0, puis chaînage de bas en haut (le proche est large et net). */
function findChains(im, y0, horizonMin) {
  const { w, h } = im;
  const work = {
    sum: new Float64Array(w + 1), inv: new Int32Array(w + 1), best: new Float32Array(w), scale: new Uint8Array(w), diff: new Float32Array(w),
  };
  const done = [];
  let live = [];
  for (let y = h - 1; y >= y0; y--) {
    const row = [];
    rowRidges(im, y, Math.max(3, (0.5 * (y - horizonMin)) / H + 2), work, row);
    const taken = new Set();
    const next = [];
    live.sort((a, b) => b.pts.length - a.pts.length);
    for (const c of live) {
      const last = c.pts[c.pts.length - 1];
      const n = c.pts.length;
      const from = c.pts[Math.max(0, n - 7)];
      const dy = last.y - y;
      const slope = n > 2 ? (last.x - from.x) / (from.y - last.y || 1) : 0;
      const tol = n > 3 ? 1.2 + 0.25 * last.w : 2 + last.w;
      let hit = null, dist = tol;
      for (const p of row) {
        if (taken.has(p)) continue;
        const d = Math.abs(p.x - last.x - slope * dy);
        if (d < dist && p.w < 1.7 * last.w + 1.5 && last.w < 1.7 * p.w + 1.5) { hit = p; dist = d; }
      }
      if (hit) { taken.add(hit); c.pts.push(hit); next.push(c); } else if (dy < 3) next.push(c); else done.push(c);
    }
    for (const p of row) if (!taken.has(p)) next.push({ pts: [p] });
    live = next;
  }
  return done.concat(live).filter((c) => c.pts.length >= 4).map((c) => c.pts);
}

/** Coupe une chaîne en segments presque droits : {u, v, slope, sigma, half, w, r, n, pts}. */
function split(pts, out) {
  const n = pts.length;
  if (n < 4) return;
  let sv = 0, su = 0, sw = 0, sr = 0;
  for (const p of pts) { sv += p.v; su += p.u; sw += p.w; sr += p.r; }
  const v = sv / n, u = su / n, w = sw / n;
  let vv = 0, uv = 0;
  for (const p of pts) { vv += (p.v - v) ** 2; uv += (p.v - v) * (p.u - u); }
  const slope = uv / (vv || 1);
  let e = 0;
  for (const p of pts) e += (p.u - u - slope * (p.v - v)) ** 2;
  const rms = Math.sqrt(e / n);
  if (n >= 10 && rms > 0.45 + 0.03 * w + 0.12 * Math.abs(slope)) {
    split(pts.slice(0, n >> 1), out);
    split(pts.slice(n >> 1), out);
    return;
  }
  if (rms > 1.2 + 0.1 * w + 0.25 * Math.abs(slope)) return;
  const sigma = Math.max(rms, 0.25 + 0.05 * Math.abs(slope)) / Math.sqrt(vv || 1) * 1.6 + 0.01
    + (0.5 * w / n) * Math.min(1, (10 / n) ** 2); // les bouts arrondis d'un tiret court faussent sa pente
  out.push({ u, v, slope, sigma, half: Math.abs(pts[0].v - pts[n - 1].v) / 2, w, r: sr / n, n, pts });
}

/** Résout A·x = b (symétrique définie positive) et rend aussi l'inverse ; null si singulier. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => Float64Array.from([...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)), b[i]]));
  const W = 2 * n + 1;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
    if (Math.abs(M[p][i]) < 1e-12) return null;
    [M[i], M[p]] = [M[p], M[i]];
    const d = M[i][i];
    for (let k = i; k < W; k++) M[i][k] /= d;
    for (let j = 0; j < n; j++) {
      const f = M[j][i];
      if (j === i || !f) continue;
      for (let k = i; k < W; k++) M[j][k] -= f * M[i][k];
    }
  }
  return { x: M.map((r) => r[W - 1]), inv: M.map((r) => r.subarray(n, 2 * n)) };
}

/** Largeur de peinture plausible à cette hauteur sous l'horizon (6 à 50 cm, plus le flou, étalé par la pente). */
const paintWidth = (s, d) => s.w - s.blur <= (0.5 * d) / H && s.w + s.blur >= (0.06 * d) / H;

/** Votes des segments : hypothèses {vy, vx, K, score} triées. */
function vote(segs, center, sy, sx, kOf) {
  const { f } = center;
  const stepY = Math.max(1.5, f * 0.006);
  const bin = Math.max(2, f * 0.009);
  const x0 = center.vx - f * Math.tan(YAW_RANGE);
  const nb = Math.ceil((2 * f * Math.tan(YAW_RANGE)) / bin) + 1;
  const ny = Math.ceil((f * Math.tan(PITCH_RANGE)) / stepY);
  const acc = new Float32Array(nb);
  const found = [];
  for (let j = -ny; j <= ny; j++) {
    const vy = center.vy + j * stepY;
    const py = Math.exp(-0.5 * ((vy - center.vy) / sy) ** 2);
    for (const k of CURVES) {
      const K = kOf(k);
      acc.fill(0);
      for (const s of segs) {
        const d = s.v - vy;
        if (d < 0.012 * f || !paintWidth(s, d)) continue;
        const vx = s.u - s.slope * d - (2 * K) / d;
        if (Math.abs(s.u - vx) * H > 11 * d) continue;
        const sig = Math.max(bin, Math.hypot(s.sigma * d, 1));
        if (sig > 12 * bin) continue;
        const c = (vx - x0) / bin;
        const g = s.weight * Math.sqrt(bin / sig);
        const reach = (1.7 * sig) / bin;
        for (let i = Math.max(0, Math.ceil(c - reach)); i <= Math.min(nb - 1, c + reach); i++) acc[i] += g * (1 - Math.abs(i - c) / reach);
      }
      let bi = 0, bv = 0;
      for (let i = 0; i < nb; i++) {
        const x = x0 + i * bin;
        const v = acc[i] * Math.exp(-0.5 * ((x - center.vx) / sx) ** 2);
        if (v > bv) { bv = v; bi = i; }
      }
      if (bv > 0) found.push({ vy, vx: x0 + bi * bin, K, k, score: bv * py * (1 - 12 * Math.abs(k)) });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const c of found) {
    if (keep.length >= 24) break;
    if (keep.every((q) => Math.abs(q.vy - c.vy) > 0.03 * f || Math.abs(q.vx - c.vx) > 0.05 * f)) keep.push(c);
  }
  // croisements directs des segments les plus nets : une ligne très longue ne doit pas monopoliser les votes
  const main = segs.slice(0, 11);
  main.forEach((a, i) => {
    for (const b of main.slice(0, i)) {
      if (Math.abs(a.slope - b.slope) < 0.4) continue;
      const vy = (b.u - a.u + a.slope * a.v - b.slope * b.v) / (a.slope - b.slope);
      const vx = a.u + a.slope * (vy - a.v);
      if (Math.abs(vy - center.vy) < f * Math.tan(PITCH_RANGE) && Math.abs(vx - center.vx) < f * Math.tan(YAW_RANGE)) keep.push({ vy, vx, K: 0, k: 0 });
    }
  });
  return keep;
}

/** Regroupe les segments compatibles en lignes au sol. */
function groupLines(segs, q, slack = 1) {
  const lines = [];
  for (const s of segs) { // déjà triés par poids
    const d = s.v - q.vy;
    if (d < 0.012 * q.f || !paintWidth(s, d)) continue;
    const m = (s.u - q.vx - q.K / d) / d;
    if (Math.abs(m) * H > 11) continue;
    const bend = m - q.K / (d * d) - s.slope; // écart de pente au modèle
    const cosA = 1 / Math.hypot(1, s.slope);
    if (Math.abs(bend) * Math.min(s.half, 40) * cosA > slack * (1 + 0.12 * s.w * cosA) && Math.abs(bend) > 2.5 * slack * s.sigma) continue;
    if (Math.abs(bend) > slack * (0.35 + 0.25 * Math.abs(m)) + s.sigma) continue;
    const tol = 0.22 + (1.5 * Math.hypot(1, m)) / d;
    let line = null, dist = tol;
    for (const l of lines) if (Math.abs(l.m - m) < dist) { line = l; dist = Math.abs(l.m - m); }
    if (line) {
      line.m = (line.m * line.weight + m * s.weight) / (line.weight + s.weight);
      line.weight += s.weight;
      line.segs.push(s);
    } else lines.push({ m, weight: s.weight, segs: [s] });
  }
  return lines;
}

/** Ajustement robuste (vy, vx, K, m_i) sur les points ; rend l'hypothèse affinée et son incertitude. */
function refine(segs, start, prior) {
  let q = { ...start, f: prior.f };
  let lines = null, cov = null, chi = 1;
  const slack = [3, 3, 2.2, 1.6, 1.2, 1]; // tolérance décroissante : une longue ligne rasante ne doit pas être écartée d'emblée
  for (let it = 0; it < 8; it++) {
    if (it < slack.length) lines = groupLines(segs, q, slack[it]).slice(0, 9);
    if (!lines.length) return null;
    const n = 3 + lines.length;
    const A = Array.from({ length: n }, () => new Float64Array(n));
    const b = new Float64Array(n);
    // rappels vers les capteurs, vers l'image précédente, et vers la ligne droite
    A[0][0] += 1 / prior.sy ** 2; b[0] += (prior.vy - q.vy) / prior.sy ** 2;
    A[1][1] += 1 / prior.sx ** 2; b[1] += (prior.vx - q.vx) / prior.sx ** 2;
    A[2][2] += 1 / prior.sk ** 2; b[2] += (prior.K - q.K) / prior.sk ** 2;
    let e2 = 0, ew = 0;
    lines.forEach((l, i) => {
      A[3 + i][3 + i] += 1e-6;
      for (const s of l.segs) {
        const step = Math.max(1, Math.floor(s.pts.length / 14));
        for (let j = 0; j < s.pts.length; j += step) {
          const p = s.pts[j];
          const d = p.v - q.vy;
          if (d < 0.008 * q.f) continue;
          const jy = -l.m + q.K / (d * d);
          const res = p.u - (q.vx + l.m * d + q.K / d);
          // bruit : flou du bord, puis défauts du modèle (chaussée bombée, objectif) qui grandissent avec d
          const sig = (0.6 + 0.08 * p.w + 0.012 * d) * Math.hypot(1, l.m);
          const z = res / (sig * (it < 3 ? 2.5 : 1));
          const t = z / 4;
          if (Math.abs(t) >= 1) continue;
          const rob = (1 - t * t) ** 2;
          const wt = (rob * step) / (sig * sig);
          // des points voisins partagent la même erreur : on en compte un sur cinq
          const g = wt / 5;
          const J = [jy, 1, 1 / d];
          for (let a = 0; a < 3; a++) {
            for (let c = 0; c < 3; c++) A[a][c] += g * J[a] * J[c];
            A[a][3 + i] += g * J[a] * d; A[3 + i][a] += g * J[a] * d;
            b[a] += g * J[a] * res;
          }
          A[3 + i][3 + i] += g * d * d;
          b[3 + i] += g * d * res;
          e2 += rob * z * z; ew += rob;
        }
      }
    });
    const sol = solve(A, b);
    if (!sol) return null;
    const lim = 0.05 * q.f;
    q.vy += clamp(sol.x[0], -lim, lim);
    q.vx += clamp(sol.x[1], -lim, lim);
    q.K += sol.x[2];
    lines.forEach((l, i) => { l.m += sol.x[3 + i]; });
    cov = sol.inv; chi = ew ? e2 / ew : 9;
  }
  return { ...q, lines, sdY: Math.sqrt(cov[0][0]), sdX: Math.sqrt(cov[1][1]), sdK: Math.sqrt(cov[2][2]), sdM: lines.map((_, i) => Math.sqrt(cov[3 + i][3 + i])), chi };
}

export class RoadVision {
  constructor() { this.reset(); }

  /** Oublie le suivi (nouvelle caméra, long arrêt de l'analyse). */
  reset() { this.track = null; this.pending = null; this.laneCount = null; this.sides = [null, null]; this.lead = null; this.debug = null; }

  analyze(image, prior = {}, t = prior.t ?? globalThis.performance?.now() ?? Date.now()) {
    const im = luminance(image);
    const { w, h, k } = im;
    const f = (prior.f > 0 ? prior.f : Math.max(image.width, image.height) / 2 / Math.tan(33 * DEG)) / k;
    const roll = Number.isFinite(prior.roll) ? prior.roll : 0;
    const cx = w / 2, cy = h / 2;
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const up = (x, y) => ({ u: cr * (x - cx) + sr * (y - cy), v: -sr * (x - cx) + cr * (y - cy) });
    const down = (u, v) => ({ x: (cr * u - sr * v + cx) * k, y: (sr * u + cr * v + cy) * k });
    const p0 = up((prior.vanishX ?? image.width / 2) / k, (prior.horizonY ?? image.height / 2) / k);
    const sensor = { vy: p0.v, vx: p0.u, f };

    const flat = Math.abs(roll) > 0.02 ? upright(im, cr, sr) : im;
    const top = clamp(Math.floor(p0.v + cy - f * Math.tan(PITCH_RANGE)), 0, h);
    const chains = findChains(flat, top, top);
    const segs = [];
    for (const pts of chains) {
      for (const p of pts) { p.u = p.x - flat.w / 2; p.v = p.y - cy; }
      split(pts, segs);
    }
    // contraste de la vraie peinture de cette image : le grain de la chaussée doit peser peu à côté
    const strong = segs.filter((s) => s.n >= 5 && s.n * (1 + s.slope * s.slope) > 2 * s.w).map((s) => s.r).sort((a, b) => b - a);
    const ref = clamp(strong[Math.floor(strong.length * 0.05)] ?? 25, 12, 90) * 0.5;
    for (const s of segs) {
      const lean = Math.hypot(1, s.slope);
      s.blur = 1.6 * Math.min(4, lean);
      const slim = (s.n * lean * lean) / s.w; // un feu ou un phare est rond, la peinture est allongée
      s.weight = Math.sqrt(s.n * Math.min(6, lean)) * clamp(s.r / ref, 0.08, 1) * (0.15 + 0.85 * ramp(slim, 1, 3));
    }
    segs.sort((a, b) => b.weight - a.weight);
    segs.length = Math.min(segs.length, 90);
    this.debug = { segs, sensor };
    const view = this.decide(segs, sensor, { t, f, roll: Number.isFinite(prior.roll) ? prior.roll : null, down });
    // Image trop peu sûre : on ne sait pas où regarder, ce qui ne prouve pas que le véhicule soit parti.
    if (view.confidence >= 0.35 && this.debug.road) view.ahead = this.#follow(findVehicle(flat, this.debug.road, f));
    return view;
  }

  /** Un véhicule n'est annoncé qu'après trois images d'accord sur quatre, et oublié après trois images sans lui. */
  #follow(z) {
    const p = this.lead;
    if (z === null) { if (p && --p.n < 1) this.lead = null; } else if (p && Math.abs(z / p.z - 1) < 0.25) { p.z += (z - p.z) * 0.4; p.n = Math.min(5, p.n + 1); p.ok ||= p.n >= 3; } else if (!p || --p.n < 1) this.lead = { z, n: 1, ok: false };
    const q = this.lead;
    return q?.ok ? { distance: q.z, confidence: Math.min(0.9, 0.3 + 0.12 * q.n) } : null;
  }

  decide(segs, sensor, env) {
    const { f, t } = env;
    const kOf = (c) => (c * H * f * f) / 2;
    const free = { ...sensor, sy: 6 * DEG * f, sx: 8 * DEG * f, sk: kOf(0.004), K: 0 };
    const track = this.track && t - this.track.t < 3000 && t >= this.track.t && Math.abs(this.track.f / f - 1) < 0.02 ? this.track : null;
    if (!track) this.track = null;
    // le suivi porte sur l'écart capteurs-image, qui varie lentement même quand le téléphone bouge
    const age = track ? (t - track.t) / 1000 : 0;
    const held = track && {
      vy: sensor.vy + track.dy, vx: sensor.vx + track.dx, K: track.K, f,
      sy: (0.35 + 1.5 * age) * DEG * f, sx: (1 + 4 * age) * DEG * f, sk: kOf(0.0005 + 0.003 * age),
    };

    const fits = [];
    if (segs.length > 1) {
      const cands = vote(segs, sensor, free.sy, free.sx, kOf);
      for (const c of cands) { c.f = f; c.lines = groupLines(segs, c); c.score = this.score(c, segs, free); }
      cands.sort((a, b) => b.score - a.score);
      const tried = [];
      for (const c of cands) {
        if (tried.length >= 9) break;
        if (tried.some((q) => Math.abs(q.vy - c.vy) < 0.012 * f && Math.abs(q.vx - c.vx) < 0.02 * f && Math.abs(q.K - c.K) < free.sk * 0.6)) continue;
        tried.push(c);
        const q = refine(segs, c, free);
        if (q) { q.score = this.score(q, segs, free); fits.push(q); }
      }
    }
    if (held) {
      const q = refine(segs, held, held);
      if (q) { // la continuité prime : à une bifurcation, la branche déjà suivie garde l'avantage
        q.score = this.score(q, segs, free) * (track.n > 3 ? 1.25 : 1.1) + 2; q.held = true; fits.push(q); }
    }
    fits.sort((a, b) => b.score - a.score);
    this.debug.fits = fits;
    const best = fits[0];
    if (!best) return EMPTY(t);

    // --- confiance : précision de l'ajustement, quantité de peinture, part inexpliquée, hypothèse rivale ---
    const strength = best.lines.map((l) => l.weight).sort((a, b) => b - a);
    const sure = track ? track.confidence * clamp(1 - age / 3, 0, 1) : 0;
    const precise = 1 - ramp(best.sdY / f / DEG, 0.5, 1.8);
    const support = ramp(best.explained, 4, 13);
    const second = Math.max(ramp(strength[1] ?? 0, 1.5, 5), best.held ? 0.8 * sure : 0);
    const purity = ramp(best.explained / (best.explained + best.unexplained + 1e-6), 0.38, 0.72);
    const rival = fits.find((q) => Math.abs(q.vy - best.vy) > 1.5 * DEG * f);
    const clear = rival && !best.held ? ramp((best.score - rival.score) / (best.explained + 1), 0.05, 0.35) : 1;
    // deux tracés possibles qui s'écartent de plus d'un mètre à 25 m (bifurcation) : la voie devient douteuse, pas l'horizon
    const reach = (q, z = 25) => (z / f) * (q.vx + (z * q.K) / (H * f));
    const other = fits.filter((q) => q !== best && Math.abs(reach(q) - reach(best)) > 1).reduce((m, q) => Math.max(m, q.score), -Infinity);
    const single = ramp((best.score - other) / (best.explained + 1), 0.02, 0.25);
    const depth = ramp(depthOf(best, f), 5, 12); // tout sur quelques mètres (passage piéton) : horizon mal contraint
    const near = 1 - 0.6 * ramp(Math.abs(best.vy - sensor.vy) / f / DEG, 9, 13);
    const apart = discord(best, f);
    this.debug.apart = apart;
    const divergence = Math.max(this.diverging(best, segs, f), ramp(apart, 0.35, 1.2));
    // une image seule ne mérite jamais une confiance pleine : elle monte quand les suivantes sont d'accord
    const streak = 0.75 + 0.05 * Math.min(4, track?.n ?? 0);
    let confidence = precise * support * second * purity * (0.3 + 0.7 * clear) * near * streak * (0.4 + 0.6 * depth) * (1 - 0.35 * divergence);

    // --- lignes au sol, en mètres ---
    const pitch = Math.atan(best.vy / f);
    const yaw = Math.atan((best.vx * Math.cos(pitch)) / f);
    const toX = (H * Math.cos(yaw)) / Math.cos(pitch);
    const lines = best.lines.map((l, i) => ({ X: l.m * toX, sd: best.sdM[i] * toX, weight: l.weight, solid: solidity(l, best.vy, f) })).sort((a, b) => a.X - b.X);
    const curvature = (2 * best.K * Math.cos(pitch) ** 3) / (H * f * f);
    const sdCurve = (2 * best.sdK) / (H * f * f);

    // --- continuité : jamais de saut d'une branche à l'autre sans plusieurs images d'accord ---
    let lane = pickLane(lines, track);
    let jump = false;
    if (track && confidence >= 0.3) {
      const turned = Math.abs(best.vx - held.vx) > (3 + 3 * age) * DEG * f;
      const moved = lane && track.lane && !sameLane(lane, track.lane, age);
      const tipped = Math.abs(best.vy - held.vy) > (1.5 + 2 * age) * DEG * f;
      const swung = Math.abs(reach(best, 20) - reach(held, 20)) > 1.1 + 2 * age; // la courbure a sauté : autre branche
      // l'horizon lu s'écarte des capteurs autrement que d'habitude : l'ajustement mélange sans doute deux branches
      const slipped = track.n > 3 && Math.abs(best.vy - held.vy) > (0.6 + age) * DEG * f;
      jump = turned || moved || tipped || swung || slipped;
      if (jump) {
        const key = lane ? (lane.left ?? lane.right) : null;
        const p = this.pending;
        const same = p && Math.abs(p.dy - (best.vy - sensor.vy)) < 1.5 * DEG * f && Math.abs(p.dx - (best.vx - sensor.vx)) < 3 * DEG * f
          && (p.key == null) === (key == null) && Math.abs((p.key ?? 0) - (key ?? 0)) < 0.7;
        this.pending = { dy: best.vy - sensor.vy, dx: best.vx - sensor.vx, key, n: same ? p.n + 1 : 1 };
        if (this.pending.n >= 10) { jump = false; this.track = null; this.pending = null; }
      } else this.pending = null;
    }

    const laneTrust = lane ? lane.quality * confidence * (1 - 0.7 * divergence) * (0.3 + 0.7 * single) * (jump ? 0.3 : 1)
      * (0.5 + 0.125 * Math.min(4, track?.n ?? 0)) : 0; // la voie n'est affirmée qu'après quelques images concordantes
    if (lane && laneTrust < 0.1) lane = null;
    const lanes = !jump && lane && divergence < 0.3 ? this.countLanes(lines, lane, confidence) : this.countLanes([], null, 0);
    const edges = this.findEdges(!jump && lane && divergence < 0.3 && confidence > 0.45 ? lines : [], lane, confidence);
    // milieu de voie en pente dans l'image, pour chercher le véhicule de devant
    const road = jump ? held : best;
    const mid = lane ? (lane.left != null && lane.right != null ? (lane.left + lane.right) / 2 : lane.left != null ? lane.left + 1.75 : lane.right - 1.75) : 0;
    this.debug.road = { vx: road.vx, vy: road.vy, K: road.K, m: clamp(mid, -1.5, 1.5) / toX };
    // pendant le doute, on garde l'horizon et la direction suivis jusque-là, bien plus stables que la lecture qui saute
    if (jump) confidence = Math.min(confidence, 0.65 * track.confidence);
    const out = jump ? env.down(held.vx, held.vy) : env.down(best.vx, best.vy);
    const view = {
      t, confidence, horizonY: out.y, vanishX: out.x, roll: env.roll, divergence, lanes, edges, ahead: null,
      lane: lane && { left: lane.left, right: lane.right, confidence: laneTrust },
      curvature: jump || divergence > 0.6 || sdCurve > 0.003 ? null : curvature,
    };
    if (confidence >= 0.35 && !jump) {
      this.track = {
        t, f, n: (track?.n ?? 0) + 1, confidence: Math.max(confidence, sure * 0.9), dy: ease(track?.dy, best.vy - sensor.vy, 0.2), dx: ease(track?.dx, best.vx - sensor.vx, 0.6), K: ease(track?.K, best.K),
        lane: lane && laneTrust > 0.15 ? { left: lane.left ?? track?.lane?.left ?? null, right: lane.right ?? track?.lane?.right ?? null } : track?.lane ?? null,
      };
    } else if (confidence < 0.1 && !track) return { ...EMPTY(t), confidence };
    return view;
  }

  /** Peinture expliquée moins peinture ignorée, avec un léger rappel vers les capteurs. */
  score(q, segs, prior) {
    let s = 0, all = 0;
    for (const l of q.lines) for (const g of l.segs) s += g.weight;
    for (const g of segs) if (g.v - q.vy > 0.03 * q.f && Math.abs(g.u - q.vx) * H < 11 * (g.v - q.vy)) all += g.weight;
    q.explained = s; q.unexplained = Math.max(0, all - s);
    const lines = q.lines.filter((l) => l.weight > 2).length;
    return s - 0.4 * q.unexplained + Math.min(lines, 3) - 0.5 * ((q.vy - prior.vy) / prior.sy) ** 2 - 0.5 * ((q.vx - prior.vx) / prior.sx) ** 2 - (Math.abs(q.K) / prior.sk) * 0.5;
  }

  /** 0..1 : part de belle peinture au sol qui part dans une autre direction (bretelle, carrefour, zébras). */
  diverging(q, segs, f) {
    const used = new Set(q.lines.flatMap((l) => l.segs));
    let out = 0;
    for (const s of segs) {
      const d = s.v - q.vy;
      if (used.has(s) || d < 0.03 * f || s.n < 5 || s.w > (0.6 * d) / H + s.blur || s.n * (1 + s.slope * s.slope) < 3 * s.w) continue;
      const X = ((s.u - q.vx) * H) / d;
      if (Math.abs(X) < 9 && Math.abs(s.slope) < 9) out += s.weight;
    }
    return ramp(out / (out + q.explained + 1e-6), 0.1, 0.4);
  }

  /** Rang de notre voie depuis chaque bord continu. Chaque côté se confirme sur plusieurs images. */
  findEdges(lines, lane, confidence) {
    const good = lines.filter((l) => l.weight > 1.2);
    const width = lane?.left != null && lane.right != null ? lane.right - lane.left : null;
    const rank = (side) => {
      if (width === null) return null;
      const from = side ? lane.right : lane.left, sign = side ? 1 : -1;
      const out = good.filter((l) => sign * (l.X - from) > -0.05).sort((a, b) => sign * (a.X - b.X));
      const i = out.findIndex((l) => l.solid > 0.7);
      // au-delà d'un trait continu, une autre ligne : c'est une séparation entre voies, pas le bord de la chaussée
      if (i < 0 || (out[i + 1] && Math.abs(out[i + 1].X - out[i].X) > 1.5)) return null;
      const steps = Math.abs(out[i].X - from) / width, n = Math.round(steps);
      return n < 4 && Math.abs(steps - n) < 0.25 ? n + 1 : null;
    };
    const ranks = [0, 1].map((side) => {
      const v = rank(side), p = this.sides[side];
      if (v === null) this.sides[side] = p && p.n > 1 ? { ...p, n: p.n - 1 } : null;
      else if (p?.v === v) p.n = Math.min(12, p.n + 1);
      else this.sides[side] = p && p.n > 3 ? { ...p, n: p.n - 3 } : { v, n: 1 };
      const q = this.sides[side];
      if (q && q.n >= 6) q.ok = true;
      return q?.ok ? q.v : null;
    });
    return ranks[0] === null && ranks[1] === null ? null : { fromLeft: ranks[0], fromRight: ranks[1], confidence: Math.min(0.8, Math.max(confidence, 0.4)) };
  }

  /** Nombre de voies : seulement si deux lignes continues le bornent et si plusieurs images de suite le confirment. */
  countLanes(lines, lane, confidence) {
    let found = null;
    if (lane?.left != null && lane.right != null && confidence > 0.5) {
      const width = lane.right - lane.left;
      const good = lines.filter((l) => l.weight > 2);
      const a = good[0], b = good[good.length - 1];
      const n = good.length - 1;
      const regular = good.every((l, i) => !i || Math.abs(l.X - good[i - 1].X - width) < 0.25 * width);
      if (n >= 1 && regular && a.solid > 0.85 && b.solid > 0.85) found = { count: n, current: good.findIndex((l) => Math.abs(l.X - lane.left) < 0.01) + 1 };
    }
    // mémoire à fuite : un trou d'une image ne remet pas tout à zéro, une contradiction si
    const p = this.laneCount;
    const agree = found && p && p.count === found.count && p.current === found.current;
    if (found) this.laneCount = { ...found, n: agree ? Math.min(8, p.n + 1) : 1 };
    else if (p) this.laneCount = p.n > 1 ? { ...p, n: p.n - 1 } : null;
    if (!found || this.laneCount.n < 4) return null;
    return { ...found, confidence: Math.min(0.8, confidence) };
  }
}

/**
 * Arrière du véhicule qui précède, sans apprentissage. Deux indices doivent se rejoindre :
 *  - l'ombre sous la caisse : une bande nettement plus sombre que la chaussée qui la précède, sur toute la largeur ;
 *  - deux flancs VERTICAUX dans l'image, écartés comme un véhicule. Une ombre, un raccord de goudron ou une peinture
 *    sont couchés sur le sol : leurs bords convergent vers le point de fuite, ils ne montent jamais droit.
 * Renvoie la distance en m, ou null.
 */
export function findVehicle(im, road, f) {
  const { lum, bad, w, h } = im;
  const at = (u, v) => {
    const x = Math.round(u + w / 2), y = Math.round(v + h / 2);
    return x < 0 || y < 0 || x >= w || y >= h || bad[y * w + x] ? NaN : lum[y * w + x];
  };
  const center = (d) => road.vx + road.m * d + road.K / d;
  const dMin = (H * f) / 35, dMax = Math.min(h / 2 - road.vy - 1, (H * f) / 3.5);
  const past = []; // clarté de la chaussée sur les dernières lignes
  for (let d = dMax; d > dMin; d--) {
    const v = road.vy + d, px = d / H, u = center(d);
    let s = 0, n = 0, lo = Infinity, hi = 0;
    for (let o = -0.6; o < 0.61; o += 0.1) { const l = at(u + o * px, v); if (l >= 0) { s += l; n++; lo = Math.min(lo, l); hi = Math.max(hi, l); } }
    if (n < 9) { past.length = 0; continue; }
    const m = s / n;
    if (past.length >= 5) {
      const ref = [...past].sort((a, b) => a - b)[past.length >> 1];
      if (ref > 12 && hi < 0.85 * ref && m < 0.68 * ref && sidesOf(at, u, v, px, ref)) return (H * f) / d;
    }
    past.push(m);
    if (past.length > 12) past.shift();
  }
  return null;
}

/** Deux flancs verticaux au-dessus de l'ombre, l'un à gauche, l'autre à droite, à la bonne distance l'un de l'autre. */
function sidesOf(at, u, v, px, ref) {
  const step = Math.max(1, 0.05 * px), gap = Math.max(1, 0.05 * px);
  const rows = [];
  for (let z = 0.2; z < 0.96; z += 0.05) rows.push(z);
  const edge = (from, to) => { // part des hauteurs où l'image change franchement à cette colonne
    let best = 0, where = 0;
    for (let x = from * px; x <= to * px; x += step) {
      let n = 0;
      for (const z of rows) {
        const y = v - z * px;
        if (Math.max(Math.abs(at(u + x + gap, y) - at(u + x - gap, y)), Math.abs(at(u + x + 2 * gap, y) - at(u + x - 2 * gap, y))) > Math.max(5, 0.16 * ref)) n++;
      }
      if (n > best) { best = n; where = x / px; }
    }
    return { part: best / rows.length, where };
  };
  const l = edge(-1.7, -0.45), r = edge(0.45, 1.7), width = r.where - l.where;
  // l'ombre s'arrête avec le véhicule : juste à côté, au moins d'un côté, on retrouve la chaussée
  const beside = (from) => { let n = 0; for (let k = 0; k < 6; k++) if (at(u + (from + (k - 2.5) * 0.08) * px, v) > 0.72 * ref) n++; return n >= 5; };
  // Tout près, un flanc sort vite du cadre d'un téléphone vertical : l'autre suffit alors, s'il est parfaitement net.
  const out = (o) => !(at(u + o * px, v - 0.5 * px) >= 0);
  if (out(-0.95) || out(0.95)) { const only = out(-0.95) ? r : l; return only.part >= 0.9 && Math.abs(only.where) > 0.6 && beside(only.where + 0.45 * Math.sign(only.where)); }
  if (l.part < 0.65 || r.part < 0.65 || l.part + r.part < 1.45 || width < 1.25 || width > 2.8) return false;
  return beside(l.where - 0.45) || beside(r.where + 0.45);
}

/**
 * Écart entre les lignes, en mètres à 25 m : chacune est réajustée seule (position et courbure). De vraies lignes
 * parallèles s'accordent ; à une bifurcation, l'une part, et l'ajustement commun n'est qu'un compromis trompeur.
 */
function discord(q, f) {
  const bends = [];
  for (const l of q.lines) {
    if (l.weight < 3) continue;
    let a = 0, b = 0, c = 0, p = 0, r = 0, lo = Infinity, hi = 0;
    for (const s of l.segs) {
      for (const g of s.pts) {
        const d = g.v - q.vy;
        if (d < 0.02 * f) continue;
        const w = 1 / ((0.6 + 0.08 * g.w + 0.01 * d) ** 2 * (1 + l.m * l.m));
        const e = g.u - (q.vx + l.m * d + q.K / d);
        a += w * d * d; b += w; c += w / (d * d); p += w * d * e; r += (w * e) / d;
        lo = Math.min(lo, d); hi = Math.max(hi, d);
      }
    }
    const det = a * c - b * b;
    if (!(det > 0) || hi < 1.8 * lo) continue;
    const dK = (a * r - b * p) / det;
    const sd = Math.sqrt((5 * a) / det);
    const toM = (2 * 25 * 25) / (2 * H * f * f); // K -> flèche latérale à 25 m
    bends.push({ x: dK * toM, sd: sd * toM });
  }
  let out = 0;
  for (const i of bends) for (const j of bends) out = Math.max(out, i.x - j.x - 1.5 * Math.hypot(i.sd, j.sd));
  return out;
}

/** Profondeur de chaussée couverte par la peinture expliquée, en mètres. */
function depthOf(q, f) {
  let a = Infinity, b = -Infinity;
  for (const l of q.lines) for (const s of l.segs) if (s.weight > 1) { a = Math.min(a, s.v - s.half); b = Math.max(b, s.v + s.half); }
  return b > a ? (H * f) / Math.max(1, a - q.vy) - (H * f) / Math.max(1, b - q.vy) : 0;
}

/** Part de la longueur vue d'une ligne réellement couverte de peinture (1 = continue), nulle si elle est courte. */
function solidity(line, vy, f) {
  let n = 0, a = Infinity, b = -Infinity;
  for (const s of line.segs) { n += s.n; a = Math.min(a, s.v - s.half); b = Math.max(b, s.v + s.half); }
  const zNear = (H * f) / (b - vy), zFar = (H * f) / Math.max(1, a - vy);
  return zFar - zNear > 14 ? n / (b - a + 1) : 0;
}

const ease = (old, v, a = 0.35) => (old == null ? v : old + a * (v - old));

const sameLane = (a, b, age) => {
  const tol = 0.8 + age;
  const dl = a.left != null && b.left != null ? Math.abs(a.left - b.left) : 0;
  const dr = a.right != null && b.right != null ? Math.abs(a.right - b.right) : 0;
  // changement de voie : on franchit une ligne, donc l'ancien bord et le nouveau bord opposé sont la même ligne, sous la voiture
  const crossed = (a.left != null && b.right != null && Math.abs(a.left - b.right) < tol && Math.abs(a.left) < 1.2)
    || (a.right != null && b.left != null && Math.abs(a.right - b.left) < tol && Math.abs(a.right) < 1.2);
  return (dl < tol && dr < tol) || crossed;
};

/** Bords de la voie du véhicule parmi les lignes : la paire à largeur plausible qui entoure la caméra. */
function pickLane(lines, track) {
  const good = lines.filter((l) => l.weight > 1.5);
  const tight = good.filter((l, i) => i && l.X - good[i - 1].X < 1.7).length;
  if (tight >= 3) return null; // bandes serrées : passage piéton ou zébras, pas une voie
  let best = null, top = 0;
  const q = (l) => ramp(l.weight, 1, 6) * (1 - ramp(l.sd, 0.3, 1));
  for (const a of good) {
    for (const b of good) {
      const width = b.X - a.X;
      if (width < 2.3 || width > 5.4 || a.X > 0.7 || b.X < -0.7) continue;
      if (good.some((l) => l.X > a.X + 0.45 && l.X < b.X - 0.45 && l.weight > 0.35 * Math.min(a.weight, b.weight)
        && !(l.X - a.X < 1.3 && a.weight > 2.5 * l.weight) && !(b.X - l.X < 1.3 && b.weight > 2.5 * l.weight))) continue; // passage piéton, zébras
      // un trait net juste à côté d'une trace faible : c'est lui le bord
      if ([a, b].some((e) => good.some((l) => l !== e && Math.abs(l.X - e.X) < 1.3 && l.weight > 2.5 * e.weight))) continue;
      const center = (a.X + b.X) / 2;
      let v = Math.sqrt(q(a) * q(b)) * (1 - 0.5 * ramp(Math.abs(center), 0.8, 2.2)) * (1 - 0.5 * ramp(Math.abs(width - 3.7), 0.9, 1.7));
      const kept = track?.lane && sameLane({ left: a.X, right: b.X }, track.lane, 0);
      if (kept) v = Math.min(1, v * 1.2);
      if (v > top) { top = v; best = { left: a.X, right: b.X, quality: v }; }
    }
  }
  if (best) return best;
  // un seul bord : retenu s'il est à une distance de demi-voie, et prolonge de préférence un bord déjà suivi
  for (const l of good) {
    const side = l.X < 0 ? 'left' : 'right';
    if (Math.abs(l.X) < 0.6 || Math.abs(l.X) > 3) continue;
    if (good.some((o) => o !== l && Math.abs(o.X - l.X) < 1.8 && o.weight > 0.35 * l.weight)) continue;
    const known = track?.lane?.[side];
    const v = q(l) * (known != null && Math.abs(known - l.X) < 0.6 ? 0.8 : 0.5);
    if (v > top) { top = v; best = { left: null, right: null, quality: v, [side]: l.X }; }
  }
  return best;
}
