// Simulateur : ville fictive, trajet, capteurs bruités et rendu Canvas 2D de la rue.
// La logique (trajectoire, GPS, gyroscope) ne touche jamais au DOM : elle tourne sous Node.
// Repère de la scène : x = est, y = nord, z = haut, en mètres, origine = ORIGIN.
import { toLatLon } from './geo.js?v=5';

const ORIGIN = { lat: 46.5312, lon: 2.4178 };

// ---------------------------------------------------------------- Gabarit des rues (demi-largeurs, en m)
const LANE = 3.5;      // bord de la chaussée circulée
const CURB = 5.6;      // bordure de trottoir (entre les deux : stationnement)
const FACADE = 9;      // nu des façades
const CURB_R = 3;      // arrondi des trottoirs
const CHAMFER = 3;     // pan coupé des immeubles d'angle
const BAY = 2.8;       // travée de façade
const FLOOR = 3.1;     // hauteur d'étage
const GROUND = 4;      // hauteur du rez-de-chaussée
const ROOF = 3.1;      // hauteur du brisis
const INSET = 1.5;     // retrait du brisis
const CROSS_A = 9.2, CROSS_B = 12.2; // passage piéton, depuis le centre du carrefour
const PARK_FROM = 17;  // premier emplacement de stationnement, depuis le centre du carrefour

const OFFSET = 1.9;    // conduite à droite
const TURN_CUT = 9;    // début de l'arrondi avant l'angle, comme Route
const V_MAX = 12.5, ACCEL = 1.7, BRAKE = 1.9;
const GPS_SIGMA = 2.1, GPS_TAU = 14; // par axe : ~3 m au total, corrélé sur une dizaine de secondes

// Nombre de travées de chaque îlot : donne l'espacement des rues.
const COLS = [22, 26, 30, 25, 28, 24, 22];
const ROWS = [20, 28, 23, 27, 24, 28, 22, 26, 20];
const V_NAMES = ['Rue du Lavoir-Vieux', 'Avenue Léonie-Marsac', 'Rue des Trois-Tilleuls', 'Boulevard des Orfèvres', 'Rue Anselme-Vauquier', 'Rue du Puits-Doré'];
const H_NAMES = ['Rue de la Grange-aux-Merles', 'Rue Hortense-Balmont', 'Rue des Tisserands', 'Avenue du Belvédère', 'Rue de la Petite-Halle', 'Rue Octave-Lerminier', 'Rue des Glycines', 'Rue du Vieux-Marché'];
const AVENUES_V = [true, false, true, true, false, true]; // rues plantées
const AVENUES_H = [false, true, false, true, false, true, false, true];
// Trajet : suite de carrefours [rue verticale, rue horizontale].
const PATH = [[2, 1], [3, 1], [3, 3], [1, 3], [1, 5], [2, 5]];
const START_BEFORE = 82, END_BEFORE = 30;

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const wrap = (a) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

function streetAxis(bays) {
  // Position des axes de rue ; l'îlot k est entre la rue k-1 et la rue k.
  const axes = [];
  let p = 0;
  for (let i = 1; i < bays.length; i++) {
    axes.push(p);
    p += bays[i] * BAY + 2 * CHAMFER + 2 * FACADE;
  }
  return axes;
}
const SX = streetAxis(COLS), SY = streetAxis(ROWS);

// ---------------------------------------------------------------- Trajectoire

function buildPath() {
  const corners = PATH.map(([i, j]) => ({ x: SX[i], y: SY[j] }));
  const first = corners[0], last = corners[corners.length - 1];
  const pts = [{ x: first.x, y: first.y - START_BEFORE }, ...corners.slice(0, -1), { x: last.x - END_BEFORE, y: last.y }];
  // Tronçons : droites et arcs de cercle tangents à TURN_CUT de l'angle.
  const segs = [];
  let s = 0;
  const push = (seg) => { seg.s0 = s; s += seg.len; segs.push(seg); };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    const yaw = Math.atan2(b.x - a.x, b.y - a.y);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const from = i === 0 ? 0 : TURN_CUT, to = i + 2 === pts.length ? 0 : TURN_CUT;
    push({ x: a.x + Math.sin(yaw) * from, y: a.y + Math.cos(yaw) * from, yaw, k: 0, len: len - from - to });
    if (to) {
      const c = pts[i + 2];
      const turn = wrap(Math.atan2(c.x - b.x, c.y - b.y) - yaw);
      const r = TURN_CUT / Math.tan(Math.abs(turn) / 2);
      push({ x: b.x - Math.sin(yaw) * TURN_CUT, y: b.y - Math.cos(yaw) * TURN_CUT, yaw, k: Math.sign(turn) / r, len: Math.abs(turn) * r });
    }
  }
  return { pts, segs, length: s };
}

function pathAt(path, s) {
  const { segs } = path;
  let i = 0;
  while (i + 1 < segs.length && segs[i + 1].s0 <= s) i++;
  const g = segs[i], d = s - g.s0;
  if (!g.k) return { x: g.x + Math.sin(g.yaw) * d, y: g.y + Math.cos(g.yaw) * d, yaw: g.yaw, k: 0, seg: i };
  const y1 = g.yaw + g.k * d;
  return {
    x: g.x + (Math.cos(g.yaw) - Math.cos(y1)) / g.k,
    y: g.y + (Math.sin(y1) - Math.sin(g.yaw)) / g.k,
    yaw: y1, k: g.k, seg: i,
  };
}

function speedProfile(path) {
  // Vitesse admise à chaque mètre : limite en virage, puis freinage et accélération anticipés.
  const n = Math.ceil(path.length) + 1;
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const k = pathAt(path, Math.min(i, path.length)).k;
    v[i] = k > 0 ? 4.4 : k < 0 ? 5.4 : V_MAX;
  }
  v[n - 1] = 0;
  for (let i = n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * BRAKE));
  return v;
}

function buildOsrm(path) {
  const { pts } = path;
  const coord = (p) => { const q = toLatLon(ORIGIN, p); return [+q.lon.toFixed(7), +q.lat.toFixed(7)]; };
  const deg = (yaw) => Math.round(((yaw * 180) / Math.PI + 360) % 360);
  const seg = (i) => ({
    len: Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y),
    yaw: Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y),
  });
  const nameOf = (i) => (i % 2 === 0 ? V_NAMES[PATH[i][0]] : H_NAMES[PATH[i][1]]);
  const steps = [];
  const n = pts.length - 1;
  for (let i = 0; i < n; i++) {
    const { len, yaw } = seg(i);
    const before = i ? seg(i - 1).yaw : 0;
    steps.push({
      name: nameOf(i), distance: len, duration: len / 9, weight: len / 9, mode: 'driving', driving_side: 'right',
      geometry: { type: 'LineString', coordinates: [coord(pts[i]), coord(pts[i + 1])] },
      maneuver: {
        type: i ? 'turn' : 'depart', ...(i ? { modifier: wrap(yaw - before) > 0 ? 'right' : 'left' } : {}),
        location: coord(pts[i]), bearing_before: i ? deg(before) : 0, bearing_after: deg(yaw),
      },
      intersections: [{ location: coord(pts[i]), bearings: [deg(yaw)], entry: [true], out: 0 }],
    });
  }
  steps.push({
    name: nameOf(n - 1), distance: 0, duration: 0, weight: 0, mode: 'driving', driving_side: 'right',
    geometry: { type: 'LineString', coordinates: [coord(pts[n]), coord(pts[n])] },
    maneuver: { type: 'arrive', modifier: 'right', location: coord(pts[n]), bearing_before: deg(seg(n - 1).yaw), bearing_after: 0 },
    intersections: [{ location: coord(pts[n]), bearings: [deg(seg(n - 1).yaw + Math.PI)], entry: [true], in: 0 }],
  });
  const distance = steps.reduce((t, e) => t + e.distance, 0);
  const duration = distance / 9;
  const geometry = { type: 'LineString', coordinates: pts.map(coord) };
  return {
    code: 'Ok',
    routes: [{ distance, duration, weight: duration, weight_name: 'routability', geometry, legs: [{ distance, duration, weight: duration, summary: '', steps }] }],
    waypoints: [
      { name: nameOf(0), location: coord(pts[0]), distance: 0 },
      { name: nameOf(n - 1), location: coord(pts[n]), distance: 0 },
    ],
  };
}

// ---------------------------------------------------------------- Ville

const SHOPS = [
  { name: 'BOULANGERIE', color: '#7a2e2a', awning: '#b8473c', stripe: '#f3e9dc' },
  { name: 'CAFÉ DES HALLES', color: '#1f4a3c', awning: '#2c6b55' },
  { name: 'PHARMACIE', color: '#e9efe9', ink: '#1d7a45', cross: true },
  { name: 'LIBRAIRIE', color: '#23395c', awning: '#2f4f80' },
  { name: 'FLEURISTE', color: '#52683f', awning: '#7d9b5e', stripe: '#f1f2e6', flowers: true },
  { name: 'FROMAGERIE', color: '#c9a45a', ink: '#3a2a14', awning: '#e0c079', stripe: '#fbf5e4' },
  { name: 'ÉPICERIE FINE', color: '#33302f', awning: '#a5342f' },
  { name: 'COIFFURE', color: '#8c6f86' },
  { name: null }, { name: null, brick: true }, // immeubles d'habitation, porte cochère
];
const UPPERS = [
  { wall: '#e9dcc1', haussmann: true }, { wall: '#e3d3b4', haussmann: true }, { wall: '#efe5d0', haussmann: true },
  { wall: '#f1dfc0', shutter: '#7f97a4' }, { wall: '#ecc9a8', shutter: '#f4f1ea' }, { wall: '#f3ead9', shutter: '#6d8a72' },
  { wall: '#dfa98a', shutter: '#e9e4da' }, { wall: '#b8694f', brick: true },
];
const CAR_COLORS = ['#e8eaec', '#d9dcdf', '#8d949c', '#4a5058', '#23272d', '#2d4a78', '#a32a2a', '#b9c2c9', '#5a7d8f', '#f0efe9', '#c7a03c'];
const SHADOW = { x: -0.32, y: 0.22 }; // ombre portée par mètre de hauteur (soleil haut, au sud-est)

function buildCity(seed) {
  const r = rng(seed * 7919 + 17);
  const pick = (n) => Math.floor(r() * n);
  const blocks = [], streets = [];
  const nx = SX.length, ny = SY.length;
  const lo = (axis, k, bays) => (k === 0 ? axis[0] - FACADE - bays[0] * BAY - 2 * CHAMFER : axis[k - 1] + FACADE);
  const hi = (axis, k, bays) => (k === axis.length ? axis[k - 1] + FACADE + bays[k] * BAY + 2 * CHAMFER : axis[k] - FACADE);

  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const x0 = lo(SX, i, COLS), x1 = hi(SX, i, COLS), y0 = lo(SY, j, ROWS), y1 = hi(SY, j, ROWS);
      const look = () => {
        const upper = pick(UPPERS.length), h = UPPERS[upper].haussmann;
        return { upper, floors: h ? 4 + pick(2) : 2 + pick(3), roof: h ? 0 : 1 + pick(2) };
      };
      const cornerLook = [look(), look(), look(), look()];
      cornerLook.forEach((c) => { if (c.floors < 3) c.floors = 3; });
      // Sommets dans le sens direct ; chaque côté est vu de l'extérieur, de gauche à droite.
      const v = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      const facades = [];
      const miter = INSET * Math.tan(Math.PI / 8);
      for (let e = 0; e < 4; e++) {
        const a = v[e], b = v[(e + 1) % 4];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, nxn = uy, nyn = -ux;
        let left = Math.round((L - 2 * CHAMFER) / BAY), t = CHAMFER, firstLot = true;
        while (left > 0) {
          let bays = 3 + pick(3);
          if (left - bays < 3) bays = left <= 5 ? left : left - 3;
          const isLast = left === bays;
          const lk = firstLot ? cornerLook[e] : isLast ? cornerLook[(e + 1) % 4] : look();
          const t1 = t + bays * BAY;
          const ground = r() < 0.68 ? pick(8) : 8 + pick(2);
          const f = {
            ax: a[0] + ux * t, ay: a[1] + uy * t, bx: a[0] + ux * t1, by: a[1] + uy * t1,
            nx: nxn, ny: nyn, bays, bay0: pick(6 - bays), ...lk, ground, h: GROUND + lk.floors * FLOOR,
            plate: firstLot ? -1 : isLast ? 1 : 0,
          };
          // Le retrait du toit suit l'onglet aux angles.
          const ma = firstLot ? miter : 0, mb = isLast ? miter : 0;
          f.tax = f.ax - nxn * INSET + ux * ma; f.tay = f.ay - nyn * INSET + uy * ma;
          f.tbx = f.bx - nxn * INSET - ux * mb; f.tby = f.by - nyn * INSET - uy * mb;
          facades.push(f);
          left -= bays; t = t1; firstLot = false;
        }
      }
      // Pignons : mur mitoyen visible au-dessus d'un voisin plus bas.
      for (let k = 0; k < facades.length; k++) {
        const f = facades[k], g = facades[(k + 1) % facades.length];
        if (f.nx !== g.nx || f.ny !== g.ny) continue;
        if (f.h > g.h + 0.5) f.gableB = g.h; else if (g.h > f.h + 0.5) g.gableA = f.h;
        f.chimney = r() < 0.7;
      }
      // Pans coupés, entre le côté e-1 et le côté e.
      const sides = facades.slice();
      for (let e = 0; e < 4; e++) {
        const p = sides.filter((f) => f.plate).find((f) => f.plate === -1 && Math.hypot(f.ax - v[e][0], f.ay - v[e][1]) < CHAMFER + 0.01);
        const q = sides.find((f) => Math.hypot(f.bx - v[e][0], f.by - v[e][1]) < CHAMFER + 0.01);
        const len = Math.hypot(p.ax - q.bx, p.ay - q.by);
        facades.push({
          ax: q.bx, ay: q.by, bx: p.ax, by: p.ay, nx: (p.ay - q.by) / len, ny: -(p.ax - q.bx) / len,
          bays: 1.5, bay0: 0.75, ...cornerLook[e], ground: p.ground, h: p.h, plate: 0, corner: true,
          tax: q.tbx, tay: q.tby, tbx: p.tax, tby: p.tay,
        });
      }
      for (const f of facades) {
        f.lit = f.nx * -SHADOW.x + f.ny * -SHADOW.y > 0.02;
        f.mx = (f.ax + f.bx) / 2; f.my = (f.ay + f.by) / 2;
      }
      blocks.push({ ci: 2 * i, cj: 2 * j, x0, x1, y0, y1, facades, curb: roundedRect(x0 - (FACADE - CURB), y0 - (FACADE - CURB), x1 + (FACADE - CURB), y1 + (FACADE - CURB)) });
    }
  }

  // Tronçons de rue entre deux carrefours : (u le long de la rue, w vers la droite) -> monde.
  const addStreet = (vertical, idx, k, axis, cross, planted, name) => {
    const start = k === 0 ? cross[0] - 70 : cross[k - 1], end = k === cross.length ? cross[k - 1] + 70 : cross[k];
    const len = end - start, openA = k === 0, openB = k === cross.length;
    const at = vertical ? (u, w) => [axis + w, start + u] : (u, w) => [start + u, axis - w];
    const yaw0 = vertical ? 0 : Math.PI / 2;
    const st = { vertical, len, openA, openB, at, name, objs: [], ci: vertical ? 2 * idx + 1 : 2 * k, cj: vertical ? 2 * k : 2 * idx + 1, marks: [] };
    const obj = (type, u, w, o) => { const [x, y] = at(u, w); st.objs.push({ type, x, y, ...o }); };
    for (const side of [1, -1]) {
      let slot = 0;
      for (let u = PARK_FROM + r(); u < len - PARK_FROM - 4.5; u += 5.6, slot++) {
        if (planted && slot % 3 === 2) {
          obj('tree', u + 1.8, side * 4.75, { sprite: pick(3), size: 0.9 + r() * 0.25 });
          u -= 2;
          continue;
        }
        if (r() < 0.74) {
          obj('car', u + 2.2 + (r() - 0.5) * 0.5, side * (4.52 + r() * 0.12), {
            yaw: yaw0 + (side < 0 ? Math.PI : 0) + (r() - 0.5) * 0.03, color: CAR_COLORS[pick(CAR_COLORS.length)], model: r() < 0.12 ? 2 : pick(2),
          });
        }
      }
      for (let u = 24; u < len - 18; u += 27) obj('lamp', u + (side > 0 ? 0 : 13), side * 6, { side });
      for (let n = pick(3) + 1; n > 0; n--) {
        obj('person', 0, side * (6.9 + r() * 1.3), { base: 14 + r() * (len - 28), span: len - 24, dir: r() < 0.5 ? 1 : -1, tint: pick(6), at, w: side * (6.9 + r() * 1.3) });
      }
      st.manhole = 20 + r() * (len - 40);
      st.patch = 18 + r() * (len - 50);
    }
    // Feux, côté droit de chaque sens, au vert pour la rue qui entre.
    if (!openB) obj('light', len - CROSS_B - 0.6, 6, { yaw: yaw0, vertical });
    if (!openA) obj('light', CROSS_B + 0.6, -6, { yaw: yaw0 + Math.PI, vertical });
    streets.push(st);
  };
  SX.forEach((x, i) => { for (let k = 0; k <= ny; k++) addStreet(true, i, k, x, SY, AVENUES_V[i], V_NAMES[i]); });
  SY.forEach((y, j) => { for (let k = 0; k <= nx; k++) addStreet(false, j, k, y, SX, AVENUES_H[j], H_NAMES[j]); });
  return { blocks, streets };
}

function roundedRect(x0, y0, x1, y1) {
  const p = [];
  const arc = (cx, cy, a0) => { for (let i = 0; i <= 5; i++) { const a = a0 + (i / 5) * (Math.PI / 2); p.push(cx + CURB_R * Math.cos(a), cy + CURB_R * Math.sin(a)); } };
  arc(x0 + CURB_R, y0 + CURB_R, Math.PI); arc(x1 - CURB_R, y0 + CURB_R, 1.5 * Math.PI);
  arc(x1 - CURB_R, y1 - CURB_R, 0); arc(x0 + CURB_R, y1 - CURB_R, Math.PI / 2);
  return p;
}

// ---------------------------------------------------------------- Textures (navigateur seulement, une fois)

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}
function mips(c, levels) {
  const out = [c];
  for (let i = 1; i < levels; i++) {
    const p = out[i - 1], n = canvas(p.width / 2, p.height / 2), g = n.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(p, 0, 0, n.width, n.height);
    out.push(n);
  }
  return out;
}
function rgb(hex) { const n = parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
function tone(hex, k) { // k < 1 assombrit, k > 1 éclaircit
  const c = rgb(hex).map((v) => Math.round(k <= 1 ? v * k : v + (255 - v) * (k - 1)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

const T_UP = 40, T_GR = 64; // pixels par mètre

function windowPane(g, x, y, w, h, r) {
  const gr = g.createLinearGradient(x, y, x + w * 0.4, y + h);
  const b = r();
  gr.addColorStop(0, b < 0.3 ? '#9db7cb' : '#5d7386'); gr.addColorStop(0.55, '#3c4c5b'); gr.addColorStop(1, '#2b3742');
  g.fillStyle = gr; g.fillRect(x, y, w, h);
  if (r() < 0.6) { // voilages
    g.fillStyle = 'rgba(244,240,230,.55)';
    g.fillRect(x, y, w * 0.27, h); g.fillRect(x + w * 0.73, y, w * 0.27, h);
  }
  g.fillStyle = '#f4f1e8';
  const t = Math.max(1.5, w * 0.06);
  g.fillRect(x, y, w, t); g.fillRect(x, y, t, h); g.fillRect(x + w - t, y, t, h); g.fillRect(x + w / 2 - t * 0.7, y, t * 1.4, h);
  g.fillRect(x, y + h * 0.36, w, t * 0.7); g.fillRect(x, y + h * 0.7, w, t * 0.7);
  g.fillStyle = 'rgba(15,20,35,.38)'; g.fillRect(x, y, w, h * 0.07); // ombre du linteau
}
function railing(g, x, y, w, h) {
  g.strokeStyle = '#23262b'; g.lineWidth = 1.6; g.beginPath();
  for (let i = x + 3; i < x + w; i += 5) { g.moveTo(i, y); g.lineTo(i, y + h); }
  for (let i = x + 8; i < x + w - 6; i += 15) { g.moveTo(i + 5, y + h * 0.5); g.arc(i, y + h * 0.5, 5, 0, 6.3); }
  g.stroke();
  g.fillStyle = '#1d2024'; g.fillRect(x, y - 1.5, w, 3); g.fillRect(x, y + h - 2, w, 2.5);
}

function upperTexture(style, seed) {
  const r = rng(seed), S = T_UP, W = 5 * BAY * S, H = 5 * FLOOR * S;
  const c = canvas(W, H), g = c.getContext('2d');
  g.fillStyle = style.wall; g.fillRect(0, 0, W, H);
  if (style.brick) {
    for (let y = 0; y < H; y += 5) for (let x = (y / 5) % 2 ? -6 : 0; x < W; x += 12) {
      g.fillStyle = `rgba(${r() < 0.5 ? '60,20,10' : '250,190,160'},${0.05 + r() * 0.12})`; g.fillRect(x, y, 11, 4);
    }
  } else {
    for (let i = 0; i < 260; i++) { g.fillStyle = `rgba(${r() < 0.5 ? '120,95,60' : '255,250,235'},${r() * 0.05})`; g.fillRect(r() * W, r() * H, 20 + r() * 70, 8 + r() * 30); }
  }
  const stone = tone(style.brick ? '#e9dcc1' : style.wall, 1.35), dark = 'rgba(70,50,30,.33)';
  if (style.haussmann) { // refends et assises
    g.strokeStyle = 'rgba(110,85,50,.16)'; g.lineWidth = 1; g.beginPath();
    for (let y = 0; y < H; y += 15.5) { g.moveTo(0, y); g.lineTo(W, y); }
    g.stroke();
  }
  for (let fl = 0; fl < 5; fl++) { // fl = 0 : dernier étage
    const y0 = fl * FLOOR * S;
    const longBalcony = style.haussmann && (fl === 0 || fl === 3);
    for (let b = 0; b < 5; b++) {
      const w = 1.15 * S, h = (style.haussmann ? 2.15 : 1.7) * S;
      const x = (b + 0.5) * BAY * S - w / 2, y = y0 + (style.haussmann ? 0.72 : 0.78) * S;
      // Encadrement, avec son ombre du côté opposé au soleil.
      g.fillStyle = dark; g.fillRect(x - 5, y - 6, w + 13, h + 10);
      g.fillStyle = stone; g.fillRect(x - 7, y - 9, w + 14, h + 11);
      windowPane(g, x, y, w, h, r);
      if (style.haussmann) {
        g.fillStyle = dark; g.fillRect(x - 11, y - 13, w + 24, 4);
        g.fillStyle = stone; g.fillRect(x - 12, y - 18, w + 24, 6);
        if (fl === 3) { g.beginPath(); g.moveTo(x - 10, y - 18); g.lineTo(x + w / 2, y - 27); g.lineTo(x + w + 10, y - 18); g.fill(); }
        if (!longBalcony) railing(g, x - 3, y + h - 0.95 * S, w + 6, 0.95 * S);
      } else {
        g.fillStyle = stone; g.fillRect(x - 10, y + h, w + 20, 5);
        g.fillStyle = dark; g.fillRect(x - 8, y + h + 5, w + 18, 3);
        if (style.shutter) for (const sx of [x - 0.58 * S, x + w + 0.03 * S]) {
          const sw = 0.55 * S;
          g.fillStyle = dark; g.fillRect(sx + 3, y + 3, sw, h);
          g.fillStyle = style.shutter; g.fillRect(sx, y, sw, h);
          g.fillStyle = 'rgba(0,0,0,.13)'; for (let q = y + 4; q < y + h - 3; q += 5) g.fillRect(sx + 3, q, sw - 6, 2);
        }
        if (r() < 0.32) { // jardinière
          g.fillStyle = '#8a5138'; g.fillRect(x, y + h - 9, w, 8);
          for (let q = 0; q < 26; q++) { g.fillStyle = ['#4f7d3a', '#6a9a48', '#d8384a', '#f07a8a'][Math.floor(r() * 4)]; g.beginPath(); g.arc(x + r() * w, y + h - 11 - r() * 8, 3, 0, 6.3); g.fill(); }
        } else railing(g, x, y + h - 0.5 * S, w, 0.5 * S);
      }
    }
    if (longBalcony) {
      const y = y0 + 2.87 * S;
      g.fillStyle = 'rgba(50,35,20,.35)'; g.fillRect(0, y + 6, W, 13);
      g.fillStyle = stone; g.fillRect(0, y, W, 7);
      railing(g, 0, y - 0.95 * S, W, 0.95 * S);
      for (let b = 0; b <= 10; b++) { g.fillStyle = tone(style.wall, 0.85); g.fillRect(b * BAY * S / 2 - 3, y + 7, 6, 9); }
    } else if (fl < 4) {
      const y = y0 + FLOOR * S - 4;
      g.fillStyle = dark; g.fillRect(0, y + 4, W, 3); g.fillStyle = stone; g.fillRect(0, y - 2, W, 6);
    }
  }
  // Corniche
  g.fillStyle = 'rgba(60,40,20,.4)'; g.fillRect(0, 14, W, 9);
  g.fillStyle = stone; g.fillRect(0, 0, W, 14);
  g.fillStyle = tone(style.wall, 0.75); for (let x = 0; x < W; x += 11) g.fillRect(x, 9, 6, 6);
  return mips(c, 5);
}

function groundTexture(shop, seed) {
  const r = rng(seed), S = T_GR, W = 5 * BAY * S, H = GROUND * S;
  const c = canvas(W, H), g = c.getContext('2d');
  const wall = shop.brick ? '#d9c8a8' : '#e4d7bd';
  g.fillStyle = wall; g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(100,75,45,.3)'; g.lineWidth = 2; g.beginPath();
  for (let y = 0; y < H; y += 32) { g.moveTo(0, y); g.lineTo(W, y); }
  g.stroke();
  if (!shop.name) { // porte cochère et fenêtres
    for (let b = 0; b < 5; b++) {
      const cx = (b + 0.5) * BAY * S;
      if (b === 2 || b === 0) {
        const w = (b === 2 ? 1.9 : 1.2) * S, top = 0.8 * S;
        g.fillStyle = '#f1e7d2'; g.beginPath(); g.roundRect(cx - w / 2 - 12, top - 12, w + 24, H, [w / 2.5, w / 2.5, 0, 0]); g.fill();
        g.fillStyle = b === 2 ? '#27503f' : '#5a3527'; g.beginPath(); g.roundRect(cx - w / 2, top, w, H, [w / 2.6, w / 2.6, 0, 0]); g.fill();
        g.strokeStyle = 'rgba(0,0,0,.4)'; g.lineWidth = 3;
        g.strokeRect(cx - w / 2 + 9, top + 0.8 * S, w / 2 - 14, 0.9 * S); g.strokeRect(cx + 5, top + 0.8 * S, w / 2 - 14, 0.9 * S);
        g.strokeRect(cx - w / 2 + 9, top + 1.9 * S, w / 2 - 14, 1.1 * S); g.strokeRect(cx + 5, top + 1.9 * S, w / 2 - 14, 1.1 * S);
        g.fillStyle = 'rgba(0,0,0,.45)'; g.fillRect(cx - 1.5, top + 8, 3, H);
        g.fillStyle = '#d9b45a'; g.beginPath(); g.arc(cx + 10, H - 1.15 * S, 4, 0, 6.3); g.fill();
      } else {
        g.fillStyle = '#f1e7d2'; g.fillRect(cx - 0.68 * S, 0.8 * S, 1.36 * S, 2.1 * S);
        windowPane(g, cx - 0.58 * S, 0.9 * S, 1.16 * S, 1.9 * S, r);
        g.strokeStyle = '#2b2e33'; g.lineWidth = 3; g.beginPath();
        for (let i = -0.45; i < 0.55; i += 0.18) { g.moveTo(cx + i * S, 1.5 * S); g.lineTo(cx + i * S, 2.8 * S); } g.stroke();
      }
    }
    g.fillStyle = 'rgba(80,65,45,.4)'; g.fillRect(0, H - 0.4 * S, W, 0.4 * S);
  } else {
    const ink = shop.ink || '#f7ecd2';
    g.fillStyle = shop.color; g.fillRect(0, 0.35 * S, W, H);
    g.fillStyle = 'rgba(255,255,255,.14)'; g.fillRect(0, 0.35 * S, W, 5);
    for (let k = 0; k < 2; k++) { // deux vitrines et une porte
      const x0 = k ? 8.4 * S : 0.3 * S, w = k ? 5.3 * S : 5.9 * S, y = 1.2 * S, h = 2.25 * S;
      const gr = g.createLinearGradient(x0, y, x0 + w * 0.3, y + h);
      gr.addColorStop(0, '#8fa9b8'); gr.addColorStop(0.35, '#55656d'); gr.addColorStop(1, '#3a3a38');
      g.fillStyle = gr; g.fillRect(x0, y, w, h);
      g.fillStyle = 'rgba(255,205,130,.35)'; g.fillRect(x0, y + h * 0.35, w, h * 0.65); // intérieur éclairé
      for (let i = 0; i < 34; i++) { // étalage
        g.fillStyle = shop.flowers ? ['#e2486a', '#f3b43c', '#fff', '#8b5cc0', '#4f8a3a'][i % 5] : ['#d9a55b', '#c87f3e', '#f1dfb4', '#8f3b32', '#6f8a9c'][i % 5];
        const s = 8 + r() * 13; g.fillRect(x0 + r() * (w - s), y + h - s - (i % 2) * h * 0.33, s, s);
      }
      g.fillStyle = 'rgba(255,255,255,.17)'; g.beginPath(); g.moveTo(x0 + w * 0.2, y); g.lineTo(x0 + w * 0.42, y); g.lineTo(x0 + w * 0.22, y + h); g.lineTo(x0, y + h); g.fill();
      g.fillStyle = tone(shop.color, 0.72); for (let i = 0; i <= 3; i++) g.fillRect(x0 + (w * i) / 3 - 4, y, 8, h);
      g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x0, y, w, 12);
    }
    g.fillStyle = '#39464e'; g.fillRect(6.6 * S, 1.2 * S, 1.4 * S, H); g.strokeStyle = tone(shop.color, 1.3); g.lineWidth = 8; g.strokeRect(6.6 * S, 1.2 * S, 1.4 * S, H);
    g.fillStyle = ink; g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = `700 ${0.46 * S}px Georgia, serif`;
    g.fillText(shop.name, 3.3 * S, 0.78 * S, 5.4 * S); 
    if (shop.cross) { g.fillStyle = '#19a552'; for (const x of [7.3 * S]) { g.fillRect(x - 8, 0.45 * S, 16, 42); g.fillRect(x - 21, 0.45 * S + 13, 42, 16); } }
    g.fillStyle = 'rgba(60,50,45,.6)'; g.fillRect(0, H - 14, W, 14);
  }
  g.fillStyle = 'rgba(50,35,20,.4)'; g.fillRect(0, 18, W, 8); // bandeau d'entresol
  g.fillStyle = '#f3ead6'; g.fillRect(0, 0, W, 18);
  return mips(c, 5);
}

function roofTexture(kind, seed) {
  const r = rng(seed), S = T_UP, W = 5 * BAY * S, H = 3.4 * S;
  const c = canvas(W, H), g = c.getContext('2d');
  const base = ['#8896a4', '#5b6470', '#b9694a'][kind];
  const gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, tone(base, 1.25)); gr.addColorStop(1, tone(base, 0.95));
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  if (kind === 2) for (let y = 0; y < H; y += 7) for (let x = 0; x < W; x += 8) { g.fillStyle = `rgba(${r() < 0.5 ? '90,35,15' : '255,190,150'},${r() * 0.22})`; g.fillRect(x, y, 7, 6); }
  else { g.fillStyle = 'rgba(30,40,55,.25)'; for (let x = 0; x < W; x += kind ? 9 : 22) g.fillRect(x, 0, 1.5, H); }
  if (kind < 2) for (let b = 0; b < 5; b++) { // lucarnes
    const w = 1.05 * S, x = (b + 0.5) * BAY * S - w / 2, y = 0.75 * S, h = 2 * S;
    g.fillStyle = 'rgba(20,28,40,.4)'; g.fillRect(x - 4, y - 4, w + 18, h + 8);
    g.fillStyle = '#ece3d0'; g.fillRect(x - 6, y - 6, w + 12, h + 10);
    g.beginPath(); g.moveTo(x - 10, y - 5); g.lineTo(x + w / 2, y - 20); g.lineTo(x + w + 10, y - 5); g.fill();
    windowPane(g, x, y, w, h, r);
  } else for (let b = 0; b < 5; b += 2) { const x = (b + 0.35) * BAY * S; g.fillStyle = '#3a4a58'; g.fillRect(x, H * 0.35, 30, 42); g.fillStyle = 'rgba(200,225,245,.5)'; g.fillRect(x + 3, H * 0.35 + 3, 24, 16); }
  g.fillStyle = 'rgba(25,30,40,.55)'; g.fillRect(0, H - 6, W, 6);
  return mips(c, 5);
}

const HAZE = [206, 221, 236];
const hazeAt = (d) => 0.88 * (1 - Math.exp(-Math.max(0, d - 12) / 210));

function treeSprites(seed) {
  // Platane : 5,6 m x 8 m, décliné en 5 niveaux de brume et 4 tailles.
  const r = rng(seed), S = 48, W = 5.6 * S, H = 8 * S;
  const c = canvas(W, H), g = c.getContext('2d');
  const cx = W / 2;
  g.strokeStyle = '#7d7160'; g.lineCap = 'round';
  g.lineWidth = 0.3 * S; g.beginPath(); g.moveTo(cx, H); g.lineTo(cx + 2, H - 3.4 * S); g.stroke();
  g.lineWidth = 0.14 * S;
  for (const [x, y] of [[-1.1, 4.9], [1.2, 5.1], [0.2, 5.8]]) { g.beginPath(); g.moveTo(cx, H - 2.7 * S); g.quadraticCurveTo(cx, H - 3.6 * S, cx + x * S, H - y * S); g.stroke(); }
  g.fillStyle = 'rgba(235,225,195,.35)'; for (let i = 0; i < 16; i++) g.fillRect(cx - 0.12 * S + r() * 7, H - r() * 3.2 * S, 5, 9);
  g.fillStyle = 'rgba(30,25,20,.3)'; g.fillRect(cx - 0.15 * S, H - 3 * S, 4, 3 * S);
  const clumps = [];
  for (let i = 0; i < 24; i++) {
    const a = r() * 6.28, d = Math.sqrt(r());
    clumps.push([cx + Math.cos(a) * d * 1.75 * S, H - 5.3 * S + Math.sin(a) * d * 1.75 * S, (0.55 + r() * 0.35) * S]);
  }
  clumps.sort((a, b) => b[1] - a[1]);
  for (const [x, y, q] of clumps) { g.fillStyle = '#35572c'; g.beginPath(); g.arc(x, y, q, 0, 6.3); g.fill(); }
  const greens = ['#2f5228', '#47752f', '#5f9139', '#7dac45', '#a0c659'];
  for (const [x, y, q] of clumps) for (let i = 0; i < 110; i++) {
    const a = r() * 6.28, d = Math.sqrt(r()) * q * 1.1, lx = Math.cos(a) * d, ly = Math.sin(a) * d;
    const lum = clamp(2 - (ly * 1.5 - lx * 0.6) / q * 1.3 - (y - (H - 5.3 * S)) / S * 0.55 + (r() - 0.5) * 1.6, 0, 4.4);
    g.fillStyle = greens[Math.floor(lum)]; g.beginPath(); g.ellipse(x + lx, y + ly, 3.6, 2.2, r() * 3, 0, 6.3); g.fill();
  }
  const levels = [];
  for (let k = 0; k < 5; k++) {
    const n = canvas(W, H), q = n.getContext('2d');
    q.drawImage(c, 0, 0); q.globalCompositeOperation = 'source-atop';
    q.fillStyle = `rgba(${HAZE},${k * 0.17})`; q.fillRect(0, 0, W, H);
    levels.push(mips(n, 5));
  }
  return levels;
}

function skyPanorama() {
  // Tour d'horizon complet : nuages et silhouette lointaine. 1 radian = 2048 / 2π px.
  const r = rng(5), W = 2048, H = 420, c = canvas(W, H), g = c.getContext('2d');
  const blob = (x, y, q, a, col) => {
    for (const dx of [-W, 0, W]) {
      const gr = g.createRadialGradient(x + dx, y, 0, x + dx, y, q);
      gr.addColorStop(0, `rgba(${col},${a})`); gr.addColorStop(1, `rgba(${col},0)`);
      g.fillStyle = gr; g.fillRect(x + dx - q, y - q, 2 * q, 2 * q);
    }
  };
  for (let i = 0; i < 15; i++) {
    const x = ((i + r() * 0.8) / 15) * W, y = H - 95 - r() * 230, s = 0.55 + r() * 0.9;
    for (let k = 0; k < 16; k++) blob(x + (r() - 0.5) * 150 * s, y + 9 * s - r() * 6, (12 + r() * 15) * s, 0.2, '196,212,230');
    for (let k = 0; k < 26; k++) { const u = r() - 0.5; blob(x + u * 135 * s, y - (1 - 4 * u * u) * r() * 30 * s, (10 + r() * 17) * s, 0.34, '255,255,255'); }
  }
  // Toits et clocher dans la brume
  g.fillStyle = 'rgba(168,188,210,.75)';
  for (let x = 0; x < W;) { const w = 7 + r() * 15, h = 5 + r() * 9; g.fillRect(x, H - h, w + 1, h + 1); g.beginPath(); g.moveTo(x, H - h); g.lineTo(x + w / 2, H - h - 3.5); g.lineTo(x + w, H - h); g.fill(); x += w; }
  for (const x of [38, 1490]) { g.fillRect(x, H - 24, 7, 24); g.beginPath(); g.moveTo(x - 1, H - 24); g.lineTo(x + 3.5, H - 43); g.lineTo(x + 8, H - 24); g.fill(); }
  return c;
}

function plateTexture(name) { // plaque de rue émaillée
  const c = canvas(256, 100), g = c.getContext('2d');
  g.fillStyle = '#1f6b46'; g.fillRect(0, 0, 256, 100); g.fillStyle = '#f5f5f0'; g.fillRect(6, 6, 244, 88); g.fillStyle = '#1c3f8a'; g.fillRect(11, 11, 234, 78);
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const [kind, ...rest] = name.split(' ');
  g.font = '600 25px Arial, sans-serif'; g.fillText(kind.toUpperCase(), 128, 32, 220); g.font = '700 31px Arial, sans-serif'; g.fillText(rest.join(' ').toUpperCase(), 128, 65, 220);
  return mips(c, 3);
}

let ART = null; // partagé entre simulateurs
function art() {
  if (!ART) {
    ART = {
      upper: UPPERS.map((u, i) => upperTexture(u, 100 + i)), ground: SHOPS.map((s, i) => groundTexture(s, 200 + i)),
      roof: [0, 1, 2].map((k) => roofTexture(k, 300 + k)), trees: [1, 2, 3].map(treeSprites), sky: skyPanorama(),
      plates: Object.fromEntries([...V_NAMES, ...H_NAMES].map((n) => [n, plateTexture(n)])),
    };
  }
  return ART;
}

// ---------------------------------------------------------------- Rendu

const NEAR = 0.3;
const VIEW = 330;       // portée de vue, m
const COVER_N = 160;    // colonnes du tampon d'occultation

// Voiture : polygones convexes en repère véhicule (x avant, y droite, z haut), par modèle.
const CARS = [
  { l: 2.0, w: 0.87, body: [[-2.0, 0.28], [-2.04, 0.7], [-1.92, 0.96], [0.95, 0.94], [1.8, 0.78], [2.0, 0.55], [1.98, 0.25]], cab: [-1.88, 0.98, -1.52, 0.2, 0.93, 1.47, 0.68], wx: [-1.25, 1.25], wr: 0.31 },
  { l: 2.2, w: 0.91, body: [[-2.18, 0.32], [-2.22, 0.8], [-2.12, 1.06], [0.95, 1.04], [1.95, 0.92], [2.18, 0.68], [2.15, 0.3]], cab: [-2.06, 1.02, -1.7, 0.25, 1.03, 1.62, 0.72], wx: [-1.33, 1.33], wr: 0.35 },
  { l: 2.45, w: 0.96, body: [[-2.45, 0.3], [-2.45, 1.0], [-2.42, 1.15], [1.35, 1.13], [2.3, 0.95], [2.45, 0.7], [2.42, 0.3]], cab: [-2.42, 1.6, -2.36, 0.9, 1.12, 1.95, 0.84], wx: [-1.5, 1.45], wr: 0.35, van: true },
];

class Painter {
  constructor(ctx, cam, width, height, city, time) {
    this.g = ctx; this.cam = cam; this.w = width; this.h = height; this.city = city; this.time = time;
    this.sy = Math.sin(cam.yaw); this.cy = Math.cos(cam.yaw); this.sp = Math.sin(cam.pitch || 0); this.cp = Math.cos(cam.pitch || 0);
    this.f = cam.f; this.cx = cam.cx; this.cyy = cam.cy;
    this.kL = -cam.cx / cam.f; this.kR = (width - cam.cx) / cam.f; // bords de l'image, en pente
    const m = ctx.getTransform();
    this.m = [m.a, m.b, m.c, m.d, m.e, m.f]; this.dpr = Math.hypot(m.a, m.b);
    this.bx = new Float64Array(64); this.bd = new Float64Array(64); this.bu = new Float64Array(64); this.n = 0;
    this.cover = new Float32Array(COVER_N).fill(-1e9);
  }

  // --- Projection : mêmes formules que projection.js, sans allocation.
  add(x, y, z) {
    const dx = x - this.cam.x, dy = y - this.cam.y, dz = z - this.cam.h, n = this.n++;
    const fwd = dx * this.sy + dy * this.cy;
    this.bx[n] = dx * this.cy - dy * this.sy;
    this.bd[n] = fwd * this.cp + dz * this.sp;
    this.bu[n] = dz * this.cp - fwd * this.sp;
  }
  // Ajoute le polygone en attente au chemin courant, découpé au plan proche.
  trace() {
    const { g, bx, bd, bu, f, cx, cyy } = this, n = this.n;
    this.n = 0;
    let started = false;
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1, da = bd[i], db = bd[j];
      if (da >= NEAR) {
        const k = f / da, X = cx + bx[i] * k, Y = cyy - bu[i] * k;
        if (started) g.lineTo(X, Y); else { g.moveTo(X, Y); started = true; }
      }
      if ((da >= NEAR) !== (db >= NEAR)) {
        const t = (NEAR - da) / (db - da), k = f / NEAR;
        const X = cx + (bx[i] + (bx[j] - bx[i]) * t) * k, Y = cyy - (bu[i] + (bu[j] - bu[i]) * t) * k;
        if (started) g.lineTo(X, Y); else { g.moveTo(X, Y); started = true; }
      }
    }
    if (started) g.closePath();
  }
  fill(color) { this.g.fillStyle = color; this.g.beginPath(); this.trace(); this.g.fill(); }
  depth(x, y) { return (x - this.cam.x) * this.sy + (y - this.cam.y) * this.cy; }
  side(x, y) { return (x - this.cam.x) * this.cy - (y - this.cam.y) * this.sy; }

  // --- Occultation : pour chaque colonne, pente (z/d) déjà bouchée par une façade plus proche.
  // Segment au sol a-b, sommet zTop. Renvoie [première colonne, dernière, pente à gauche, à droite] ou null si hors champ.
  span(ax, ay, bx, by, zTop) {
    let da = this.depth(ax, ay), db = this.depth(bx, by), sa = this.side(ax, ay), sb = this.side(bx, by);
    if (da < NEAR && db < NEAR) return null;
    if (da < NEAR) { const t = (NEAR - da) / (db - da); sa += (sb - sa) * t; da = NEAR; }
    if (db < NEAR) { const t = (NEAR - db) / (da - db); sb += (sa - sb) * t; db = NEAR; }
    let ka = sa / da, kb = sb / db, za = (zTop - this.cam.h) / da, zb = (zTop - this.cam.h) / db;
    if (ka > kb) { [ka, kb] = [kb, ka]; [za, zb] = [zb, za]; }
    if (kb < this.kL || ka > this.kR) return null;
    const u = COVER_N / (this.kR - this.kL);
    return [(ka - this.kL) * u, (kb - this.kL) * u, za, zb];
  }
  visible(sp) {
    const i0 = clamp(Math.floor(sp[0]), 0, COVER_N - 1), i1 = clamp(Math.floor(sp[1]), 0, COVER_N - 1), top = Math.max(sp[2], sp[3]);
    for (let i = i0; i <= i1; i++) if (this.cover[i] < top) return true;
    return false;
  }
  hide(sp) {
    const i0 = Math.max(0, Math.ceil(sp[0])), i1 = Math.min(COVER_N, Math.floor(sp[1]));
    const slope = (sp[3] - sp[2]) / (sp[1] - sp[0] || 1);
    for (let i = i0; i < i1; i++) {
      const z = Math.min(sp[2] + slope * (i - sp[0]), sp[2] + slope * (i + 1 - sp[0]));
      if (z > this.cover[i]) this.cover[i] = z;
    }
  }

  // --- Image plaquée sur un quadrilatère vertical ou incliné, par bandes affines.
  // a = gauche, b = droite ; pied (x, y, z), tête (x, y, z) ; rectangle source en fraction de l'image.
  image(levels, ppm, u0, u1, v0, v1, ax, ay, bx, by, z0, tax, tay, tbx, tby, z1) {
    const { g, bx: X, bd: D, bu: U, f, cx, cyy } = this;
    this.n = 0;
    this.add(ax, ay, z0); this.add(bx, by, z0); this.add(tax, tay, z1); this.add(tbx, tby, z1);
    this.n = 0;
    let t0 = 0, t1 = 1;
    const clip = (va, vb) => { // garde la partie où l'interpolation linéaire va -> vb est positive
      if (va < 0 && vb < 0) { t1 = -1; return; }
      if (va < 0) t0 = Math.max(t0, va / (va - vb)); else if (vb < 0) t1 = Math.min(t1, va / (va - vb));
    };
    clip(D[0] - NEAR, D[1] - NEAR); clip(D[2] - NEAR, D[3] - NEAR);
    const kl = this.kL - 0.06, kr = this.kR + 0.06;
    clip(X[0] - kl * D[0], X[1] - kl * D[1]); clip(kr * D[0] - X[0], kr * D[1] - X[1]);
    if (t1 - t0 < 1e-6) return;
    const d0 = D[0] + (D[1] - D[0]) * t0, d1 = D[0] + (D[1] - D[0]) * t1;
    const s0 = (X[0] + (X[1] - X[0]) * t0) / d0, s1 = (X[0] + (X[1] - X[0]) * t1) / d1;
    const wpx = Math.abs(s1 - s0) * f;
    if (wpx < 0.3) return;
    const ratio = d1 / d0, lr = Math.abs(Math.log(ratio));
    const n = clamp(Math.min(Math.ceil(lr / 0.05), Math.ceil(wpx / 5)), 1, 64);
    const len = Math.hypot(bx - ax, by - ay) * (t1 - t0);
    // Niveau de détail : moyenne des échelles verticale et horizontale.
    const scale = Math.sqrt((f / Math.min(d0, d1)) * (wpx / len)) * this.dpr;
    const lod = clamp(Math.round(Math.log2(ppm / scale) - 0.1), 0, levels.length - 1);
    const img = levels[lod], iw = img.width, ih = img.height, sy = v0 * ih, sh = (v1 - v0) * ih, m = this.m;
    let pt = t0, first = true, px0, py0, qx0, qy0;
    for (let i = 0; i <= n; i++) {
      const t = i === n ? t1 : i === 0 ? t0 : lr < 0.01 ? t0 + ((t1 - t0) * i) / n : t0 + ((t1 - t0) * (d0 * Math.pow(ratio, i / n) - d0)) / (d1 - d0);
      const db = D[0] + (D[1] - D[0]) * t, dt = D[2] + (D[3] - D[2]) * t;
      const px = cx + (f * (X[0] + (X[1] - X[0]) * t)) / db, py = cyy - (f * (U[0] + (U[1] - U[0]) * t)) / db;
      const qx = cx + (f * (X[2] + (X[3] - X[2]) * t)) / dt, qy = cyy - (f * (U[2] + (U[3] - U[2]) * t)) / dt;
      if (!first) {
        // Une bande affine n'est exacte que sur une ligne : on la coupe en rangées pour que l'escalier
        // reste sous le pixel, et seules les rangées visibles sont dessinées.
        const hl = py0 - qy0, hr = py - qy, h = (hl + hr) / 2;
        const a = clamp(-Math.max(qy, qy0) / h, 0, 1), b = clamp((this.h - Math.min(qy, qy0)) / h, 0, 1);
        const rows = clamp(Math.ceil((Math.abs(hr - hl) * (b - a)) / 2.4), 1, 8);
        const sx = Math.min((u0 + (u1 - u0) * pt) * iw, iw - 0.5), sw = Math.min(Math.max(0.5, (u1 - u0) * (t - pt) * iw), iw - sx);
        for (let j = 0; j < rows && b > a; j++) {
          const va = a + ((b - a) * j) / rows, vb = a + ((b - a) * (j + 1)) / rows, v = (va + vb) / 2;
          const lx = qx0 + (px0 - qx0) * v, ly = qy0 + (py0 - qy0) * v, rx = qx + (px - qx) * v, ry = qy + (py - qy) * v;
          const ux = rx - lx, uy = ry - ly, k = vb - va, vx = ((px + px0 - qx - qx0) / 2) * k, vy = h * k;
          const ex = 1 + (i === n ? 0.3 : 0.8) / Math.max(0.5, Math.abs(ux)), ey = j + 1 < rows ? 1 + 0.6 / vy : 1; // recouvrement anti-joint
          const ox = lx - vx / 2, oy = ly - vy / 2;
          g.setTransform(m[0] * ux + m[2] * uy, m[1] * ux + m[3] * uy, m[0] * vx + m[2] * vy, m[1] * vx + m[3] * vy, m[0] * ox + m[2] * oy + m[4], m[1] * ox + m[3] * oy + m[5]);
          g.drawImage(img, sx, sy + sh * va, sw, sh * k, 0, 0, ex, ey);
        }
      }
      first = false; pt = t; px0 = px; py0 = py; qx0 = qx; qy0 = qy;
    }
    g.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  }

  // --- Scène
  draw() {
    const { g, w, h, cam } = this;
    g.save();
    g.lineJoin = 'round';
    const hz = this.cyy + this.f * Math.tan(cam.pitch || 0);
    this.sky(hz);
    this.collect();
    this.ground(hz);
    for (let i = this.cells.length - 1; i >= 0; i--) {
      const c = this.cells[i];
      if (c.facades) { for (const f of c.facades) this.facade(f); } else for (const o of c.objs) this.object(o);
    }
    // Lumière : léger voile chaud côté soleil, très discret.
    g.restore();
  }

  sky(hz) {
    const { g, w, h, f } = this;
    const top = hz - f * 0.75, gr = g.createLinearGradient(0, top, 0, hz);
    gr.addColorStop(0, '#3f86d2'); gr.addColorStop(0.45, '#7db3e6'); gr.addColorStop(0.85, '#c3ddf2'); gr.addColorStop(1, '#dbe8f3');
    g.fillStyle = gr; g.fillRect(0, 0, w, Math.max(0, hz + 1));
    const img = art().sky, pano = 2 * Math.PI * f, sh = (img.height * pano) / img.width;
    let x = this.cx - (((this.cam.yaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) * f;
    while (x > 0) x -= pano;
    for (; x < w; x += pano) if (x + pano > 0) g.drawImage(img, x, hz - sh + 1, pano, sh);
  }

  collect() {
    // Cellules de la grille (îlots, tronçons) de la plus proche à la plus lointaine : l'ordre par
    // distance de Manhattan entre cellules est exact pour une grille alignée.
    const { cam, city } = this;
    const index = (axis, v) => { for (let i = 0; i < axis.length; i++) { if (v < axis[i] - FACADE) return 2 * i; if (v <= axis[i] + FACADE) return 2 * i + 1; } return 2 * axis.length; };
    const ci = index(SX, cam.x), cj = index(SY, cam.y);
    const all = [];
    for (const c of city.blocks) { const k = Math.abs(c.ci - ci) + Math.abs(c.cj - cj); if (k < 12) all.push([k, c]); }
    for (const c of city.streets) { const k = Math.abs(c.ci - ci) + Math.abs(c.cj - cj); if (k < 12) all.push([k, c]); }
    all.sort((a, b) => a[0] - b[0]);
    this.cells = []; this.streets = []; this.blocks = [];
    for (const [, c] of all) {
      if (c.facades) {
        const list = [];
        let any = false;
        for (const f of c.facades) {
          if (f.nx * (cam.x - f.ax) + f.ny * (cam.y - f.ay) <= 0.01) continue;
          const d = this.depth(f.mx, f.my);
          if (d > VIEW) continue;
          const sp = this.span(f.ax, f.ay, f.bx, f.by, f.h + ROOF + 2);
          if (!sp) continue;
          any = true;
          if (this.visible(sp)) list.push({ f, d: Math.hypot(f.mx - cam.x, f.my - cam.y), sp: this.span(f.ax, f.ay, f.bx, f.by, f.h) });
        }
        for (const e of list) this.hide(e.sp);
        list.sort((a, b) => b.d - a.d);
        if (list.length) this.cells.push({ facades: list });
        if (any || (cam.x > c.x0 - 20 && cam.x < c.x1 + 20 && cam.y > c.y0 - 20 && cam.y < c.y1 + 20)) this.blocks.push(c);
      } else {
        const a = c.at(FACADE, 0), b = c.at(c.len - FACADE, 0), pa = c.at(0, -FACADE), pb = c.at(0, FACADE), qa = c.at(c.len, -FACADE), qb = c.at(c.len, FACADE);
        // Le tronçon est vu si l'une de ses diagonales l'est.
        const s1 = this.span(...pa, ...qb, 9), s2 = this.span(...pb, ...qa, 9);
        if ((!s1 && !s2) || !((s1 && this.visible(s1)) || (s2 && this.visible(s2)))) continue;
        if (Math.min(this.depth(...a), this.depth(...b)) > VIEW) continue;
        this.streets.push(c);
        const objs = [];
        for (const o of c.objs) this.queue(o, objs);
        for (const o of city.traffic) if (c.vertical ? Math.abs(o.x - a[0]) < 6 && o.y >= Math.min(pa[1], qa[1]) && o.y < Math.max(pa[1], qa[1]) : Math.abs(o.y - a[1]) < 6 && o.x >= Math.min(pa[0], qa[0]) && o.x < Math.max(pa[0], qa[0])) this.queue(o, objs);
        objs.sort((p, q) => q.d - p.d);
        this.cells.push({ objs });
      }
    }
  }
  queue(o, out) {
    let { x, y } = o;
    if (o.type === 'person') {
      const u = 12 + ((((o.base + o.dir * this.time * 1.25) % o.span) + o.span) % o.span);
      [x, y] = o.at(u, o.w);
    }
    const d = this.depth(x, y), r = o.type === 'car' ? 2.6 : o.type === 'tree' ? 3 : 0.8;
    if (d < -r || d > (o.type === 'tree' || o.type === 'car' ? 230 : 110)) return;
    if (d > 3) {
      const s = this.side(x, y), l = (s - r) / d, e = (s + r) / d;
      if (e < this.kL || l > this.kR) return;
      const u = COVER_N / (this.kR - this.kL), top = ((o.type === 'tree' ? 9 : o.type === 'lamp' ? 6 : 2) - this.cam.h) / d;
      if (!this.visible([(l - this.kL) * u, (e - this.kL) * u, top, top])) return;
    }
    out.push({ o, x, y, d: Math.hypot(x - this.cam.x, y - this.cam.y), z: d });
  }

  ground(hz) {
    const { g, w, h, f, cam } = this;
    const y0 = Math.max(0, hz);
    if (y0 >= h) return;
    g.fillStyle = '#85878c'; g.fillRect(0, y0, w, h - y0);
    // Chaussée : stationnement, bandes de roulement polies, rustines.
    const quad = (st, u0, u1, w0, w1, z = 0) => {
      const a = st.at(u0, w0), b = st.at(u1, w0), c = st.at(u1, w1), d = st.at(u0, w1);
      this.add(a[0], a[1], z); this.add(b[0], b[1], z); this.add(c[0], c[1], z); this.add(d[0], d[1], z); this.trace();
    };
    g.fillStyle = '#7a7c82'; g.beginPath();
    for (const st of this.streets) { quad(st, 14, st.len - 14, LANE, CURB); quad(st, 14, st.len - 14, -CURB, -LANE); }
    g.fill();
    g.fillStyle = 'rgba(255,255,255,.055)'; g.beginPath();
    for (const st of this.streets) for (const c of [-1.9, 1.9]) for (const e of [-0.75, 0.75]) quad(st, 0, st.len, c + e - 0.28, c + e + 0.28);
    g.fill();
    g.fillStyle = 'rgba(40,42,50,.28)'; g.beginPath();
    for (const st of this.streets) { quad(st, st.patch, st.patch + 7, 0.5, 2.6); quad(st, st.patch + 19, st.patch + 21.5, -3.3, 3.3); quad(st, st.manhole, st.manhole + 0.7, 1.4, 2.1); quad(st, st.manhole + 24, st.manhole + 24.7, -2.3, -1.6); }
    g.fill();

    // Trottoirs : bordure granit puis dallage 14 cm plus haut.
    const outline = (b, z) => { for (let i = 0; i < b.curb.length; i += 2) this.add(b.curb[i], b.curb[i + 1], z); this.trace(); };
    for (const b of this.blocks) {
      g.fillStyle = '#6d6c6c'; g.beginPath(); outline(b, 0); g.fill();
      g.fillStyle = '#dcd8cf'; g.beginPath(); outline(b, 0.14); g.fill();
      const e = FACADE - CURB - 0.28;
      g.fillStyle = '#c3beb4'; g.beginPath();
      this.add(b.x0 - e, b.y0 - e + CURB_R, 0.14); this.add(b.x0 - e + CURB_R, b.y0 - e, 0.14); this.add(b.x1 + e - CURB_R, b.y0 - e, 0.14); this.add(b.x1 + e, b.y0 - e + CURB_R, 0.14);
      this.add(b.x1 + e, b.y1 + e - CURB_R, 0.14); this.add(b.x1 + e - CURB_R, b.y1 + e, 0.14); this.add(b.x0 - e + CURB_R, b.y1 + e, 0.14); this.add(b.x0 - e, b.y1 + e - CURB_R, 0.14);
      this.trace(); g.fill();
    }
    // Joints du dallage, seulement de près.
    g.fillStyle = 'rgba(95,88,78,.3)'; g.beginPath();
    for (const st of this.streets) for (let u = 10; u < st.len - 10; u += 1.5) {
      const p = st.at(u, 0), d = this.depth(p[0], p[1]);
      if (d < 1 || d > 34) continue;
      quad(st, u, u + 0.03, CURB + 0.3, FACADE, 0.14); quad(st, u, u + 0.03, -FACADE, -CURB - 0.3, 0.14);
    }
    g.fill();

    // Marquages
    g.fillStyle = 'rgba(247,247,243,.93)'; g.beginPath();
    for (const st of this.streets) {
      const far = (u) => { const p = st.at(u, 0); return this.depth(p[0], p[1]); };
      for (let u = 16; u < st.len - 17; u += 4.6) { const d = far(u); if (d > -4 && d < 170) quad(st, u, u + 3, -0.06, 0.06); }
      for (const s of [1, -1]) for (let u = PARK_FROM - 1; u < st.len - PARK_FROM; u += 5.6) { const d = far(u); if (d > -2 && d < 70) quad(st, u, u + 0.1, s * (LANE + 0.05), s * CURB); }
      for (const s of [1, -1]) for (let u = PARK_FROM - 1; u < st.len - PARK_FROM; u += 2.8) { const d = far(u); if (d > -2 && d < 60) quad(st, u, u + 1.4, s * (LANE + 0.02), s * (LANE + 0.12)); }
      for (const end of [0, 1]) {
        if (end ? st.openB : st.openA) continue;
        const U = (u) => (end ? st.len - u : u), d = far(U(CROSS_A));
        if (d < -4 || d > 190) continue;
        for (let q = -CURB + 0.35; q < CURB - 0.5; q += 1.05) quad(st, U(CROSS_A), U(CROSS_B), q, q + 0.52);
        const s = end ? 1 : -1; // ligne d'effet des feux
        if (d < 90) for (let q = 0.25; q < LANE - 0.2; q += 0.8) quad(st, U(CROSS_B + 0.9), U(CROSS_B + 1.05), s * q, s * (q + 0.5));
      }
    }
    g.fill();

    // Ombres portées : un seul chemin, donc aucun cumul.
    g.fillStyle = 'rgba(34,40,66,.36)'; g.beginPath();
    const shade = (ax, ay, bx, by, H) => {
      const sx = SHADOW.x * H, sy = SHADOW.y * H;
      if ((bx - ax) * sy - (by - ay) * sx < 0) { [ax, bx] = [bx, ax]; [ay, by] = [by, ay]; }
      this.add(ax, ay, 0.1); this.add(bx, by, 0.1); this.add(bx + sx, by + sy, 0); this.add(ax + sx, ay + sy, 0); this.trace();
    };
    for (const b of this.blocks) for (const s of b.facades) {
      if (s.lit) continue;
      const d = this.depth(s.mx, s.my);
      if (d > -25 && d < 240) shade(s.ax, s.ay, s.bx, s.by, s.h + ROOF);
    }
    for (const c of this.cells) if (c.objs) for (const e of c.objs) {
      const { o, x, y } = e;
      if (e.d > 110) continue;
      if (o.type === 'tree') {
        const cx = x + SHADOW.x * 5.2, cy = y + SHADOW.y * 5.2;
        for (let i = 0; i < 12; i++) { const a = (i / 12) * 6.283, q = 2.1 + 0.35 * Math.sin(i * 2.6 + x); this.add(cx + Math.cos(a) * q, cy + Math.sin(a) * q, 0); } this.trace();
        shade(x - 0.1, y - 0.1, x + 0.1, y + 0.1, 3.5);
      } else if (o.type === 'car') {
        const m = CARS[o.model], s = Math.sin(o.yaw), k = Math.cos(o.yaw);
        for (const [l, q, z] of [[1, -1, 0], [1, 1, 0], [-1, 1, 0], [-1, -1, 0]]) this.add(x + s * l * m.l + k * q * m.w + SHADOW.x * z, y + k * l * m.l - s * q * m.w, 0);
        this.trace();
        const X = x + SHADOW.x * 1.3, Y = y + SHADOW.y * 1.3;
        for (const [l, q] of [[0.7, -0.8], [0.7, 0.8], [-0.95, 0.8], [-0.95, -0.8]]) this.add(X + s * l * m.l + k * q * m.w, Y + k * l * m.l - s * q * m.w, 0);
        this.trace();
      } else if (e.d < 45) shade(x - 0.12, y - 0.12, x + 0.12, y + 0.12, o.type === 'person' ? 1.7 : 4);
    }
    g.fill();

    // Brume au sol : la distance ne dépend que de la hauteur à l'écran.
    const gr = g.createLinearGradient(0, hz, 0, h);
    for (const q of [0, 0.01, 0.025, 0.05, 0.1, 0.2, 0.4, 1]) gr.addColorStop(q, `rgba(${HAZE},${q ? hazeAt((cam.h * f) / (q * (h - hz))).toFixed(3) : 0.9})`);
    g.fillStyle = gr; g.fillRect(0, y0, w, h - y0);
  }

  facade({ f, d }) {
    const A = art(), { cam } = this;
    const uw = 5; // travées par texture
    const u0 = f.bay0 / uw, u1 = (f.bay0 + f.bays) / uw, z1 = f.h, zr = f.h + ROOF;
    const haze = hazeAt(d);
    // Pignon mitoyen et souches de cheminée, derrière la toiture.
    for (const [x, y, low, s] of [[f.ax, f.ay, f.gableA, -1], [f.bx, f.by, f.gableB, 1]]) {
      if (low === undefined) continue;
      const ux = f.ny * -s, uy = f.nx * s; // vers l'extérieur du pignon
      if ((cam.x - x) * ux + (cam.y - y) * uy <= 0) continue;
      const p = (q, z) => this.add(x - f.nx * q, y - f.ny * q, z);
      p(0, low - 0.5); p(0, z1); p(INSET, zr); p(9, zr); p(9, low - 0.5);
      this.fill(this.mix('#d3c6af', ux * -SHADOW.x + uy * -SHADOW.y > 0 ? 1.12 : 0.74, haze));
    }
    if (f.chimney && d < 170) {
      const p = (q, z) => this.add(f.bx - f.nx * q, f.by - f.ny * q, z);
      p(2.2, zr - 1); p(2.2, zr + 1.5); p(4.4, zr + 1.5); p(4.4, zr - 1); this.fill(this.mix('#b98a6c', 0.95, haze));
      const ux = -f.ny * 0.6, uy = f.nx * 0.6, q = f.nx * 2.2, r = f.ny * 2.2;
      this.add(f.bx - q, f.by - r, zr - 1); this.add(f.bx - q, f.by - r, zr + 1.5); this.add(f.bx - q - ux, f.by - r - uy, zr + 1.5); this.add(f.bx - q - ux, f.by - r - uy, zr - 1);
      this.fill(this.mix('#caa083', f.lit ? 1.1 : 0.75, haze));
      this.g.fillStyle = this.mix('#c96f45', 1, haze); this.g.beginPath();
      for (let i = 0; i < 3; i++) { p(2.4 + i * 0.7, zr + 1.5); p(2.4 + i * 0.7, zr + 2); p(2.7 + i * 0.7, zr + 2); p(2.7 + i * 0.7, zr + 1.5); this.trace(); }
      this.g.fill();
    }
    this.image(A.roof[f.roof], T_UP, u0, u1, 0, 1, f.ax, f.ay, f.bx, f.by, z1 - 0.05, f.tax, f.tay, f.tbx, f.tby, zr);
    this.image(A.upper[f.upper], T_UP, u0, u1, 0, f.floors / 5, f.ax, f.ay, f.bx, f.by, GROUND - 0.03, f.ax, f.ay, f.bx, f.by, z1);
    // Les commerces démarrent à la travée 0 pour garder l'enseigne entière.
    const g0 = f.corner ? 0.37 : 0, g1 = f.corner ? 0.673 : f.bays / uw;
    this.image(A.ground[f.ground], T_GR, g0, g1, 0, 1, f.ax, f.ay, f.bx, f.by, 0, f.ax, f.ay, f.bx, f.by, GROUND);
    if (f.plate && d < 60) {
      const L = f.bays * BAY, k = f.plate < 0 ? 0.25 / L : 1 - 1.95 / L, e = k + 1.7 / L, nx = f.nx * 0.04, ny = f.ny * 0.04;
      const q = (t) => [f.ax + (f.bx - f.ax) * t + nx, f.ay + (f.by - f.ay) * t + ny], a = q(k), b = q(e);
      const vert = Math.abs(f.nx) > 0.5;
      const axis = vert ? SX : SY, v = vert ? f.ax + f.nx * FACADE : f.ay + f.ny * FACADE;
      const i = axis.findIndex((s) => Math.abs(s - v) < 1);
      if (i >= 0) this.image(A.plates[(vert ? V_NAMES : H_NAMES)[i]], 150, 0, 1, 0, 1, ...a, ...b, 3.05, ...a, ...b, 3.72);
    }
    // Ombre propre puis brume, en un seul aplat.
    const s = f.lit ? 0 : 0.36, al = 1 - (1 - s) * (1 - haze);
    if (al > 0.02) {
      const c = [38, 48, 84].map((v, i) => Math.round((v * s * (1 - haze) + HAZE[i] * haze) / al));
      this.add(f.ax, f.ay, 0); this.add(f.ax, f.ay, z1); this.add(f.tax, f.tay, zr); this.add(f.tbx, f.tby, zr); this.add(f.bx, f.by, z1); this.add(f.bx, f.by, 0);
      this.fill(`rgba(${c},${al.toFixed(3)})`);
    }
    if (!f.corner && d < 120 && SHOPS[f.ground].awning) this.awning(f, SHOPS[f.ground], haze);
  }

  awning(f, shop, haze) {
    const { g } = this, L = f.bays * BAY, ux = (f.bx - f.ax) / L, uy = (f.by - f.ay) / L, out = 1.25, k = f.lit ? 1.08 : 0.72;
    for (const [t0, t1] of [[0.25, Math.min(6.3, L - 0.3)], [8.35, Math.min(13.75, L - 0.3)]]) {
      if (t1 - t0 < 2) continue;
      const P = (t, o, z) => this.add(f.ax + ux * t + f.nx * o, f.ay + uy * t + f.ny * o, z);
      P(t0, 0, 3.1); P(t1, 0, 3.1); P(t1, out, 2.6); P(t0, out, 2.6); this.fill(this.mix(shop.awning, k, haze));
      if (shop.stripe) {
        g.fillStyle = this.mix(shop.stripe, k > 1 ? 1 : k + 0.08, haze); g.beginPath();
        const n = Math.round((t1 - t0) / 0.7), q = (t1 - t0) / n;
        for (let i = 0; i < n; i += 2) { const a = t0 + i * q; P(a, 0, 3.1); P(a + q, 0, 3.1); P(a + q, out, 2.6); P(a, out, 2.6); this.trace(); }
        g.fill();
      }
      P(t0, out, 2.6); P(t1, out, 2.6); P(t1, out, 2.38); P(t0, out, 2.38); this.fill(this.mix(shop.awning, k * 0.86, haze));
    }
  }

  // Couleur éclairée puis noyée dans la brume.
  mix(hex, k, haze) {
    const key = hex + ((k * 25) | 0) + '/' + ((haze * 40) | 0);
    let c = MIXED.get(key);
    if (!c) {
      const q = rgb(hex), s = ((k * 25) | 0) / 25, h = ((haze * 40) | 0) / 40;
      c = `rgb(${q.map((v, i) => Math.round((s <= 1 ? v * s : v + (255 - v) * (s - 1) * 1.5) * (1 - h) + HAZE[i] * h))})`;
      MIXED.set(key, c);
    }
    return c;
  }

  object(e) {
    const { o } = e;
    if (o.type === 'car') this.car(e);
    else if (o.type === 'tree') this.tree(e);
    else if (o.type === 'lamp') this.lamp(e);
    else if (o.type === 'person') this.person(e);
    else this.trafficLight(e);
  }

  tree({ o, x, y, z, d }) {
    if (z < 1.2) return;
    this.n = 0; this.add(x, y, 0); this.n = 0;
    const k = this.f / this.bd[0], w = 5.6 * o.size * k, h = 8 * o.size * k;
    const X = this.cx + this.bx[0] * k, Y = this.cyy - this.bu[0] * k;
    const lv = art().trees[o.sprite][clamp(Math.round(hazeAt(d) / 0.17), 0, 4)];
    const img = lv[clamp(Math.floor(Math.log2((48 * 5.6) / (w * this.dpr)) + 0.35), 0, lv.length - 1)];
    this.g.drawImage(img, X - w / 2, Y - h, w, h);
  }

  lamp({ o, x, y, d }) {
    const { g } = this, z = this.depth(x, y);
    if (z < 0.6) return;
    const hz = hazeAt(d), col = this.mix('#2f4a43', 1, hz);
    const line = (z0, z1, r) => {
      const cx = this.cy * r, cy = -this.sy * r;
      this.add(x - cx, y - cy, z0); this.add(x + cx, y + cy, z0); this.add(x + cx * 0.7, y + cy * 0.7, z1); this.add(x - cx * 0.7, y - cy * 0.7, z1); this.trace();
    };
    g.fillStyle = col; g.beginPath(); line(0, 0.8, 0.13); line(0.8, 4, 0.06); line(3.95, 4.05, 0.2); line(4.72, 4.98, 0.24); line(4.95, 5.15, 0.05); g.fill();
    g.fillStyle = this.mix('#f4f0dc', 1, hz); g.beginPath();
    const a = this.cy, b = -this.sy; this.add(x - a * 0.13, y - b * 0.13, 4.05); this.add(x + a * 0.13, y + b * 0.13, 4.05); this.add(x + a * 0.22, y + b * 0.22, 4.72); this.add(x - a * 0.22, y - b * 0.22, 4.72); this.trace(); g.fill();
  }

  person({ o, x, y, d }) {
    const z = this.depth(x, y);
    if (z < 1.5 || d > 80) return;
    const { g } = this, hz = hazeAt(d), tops = ['#d9574a', '#f1ede4', '#33507e', '#e0b04a', '#5d8a72', '#3a3d44'], legs = ['#2f3a4f', '#5b5148', '#c9bda6'];
    const a = this.cy, b = -this.sy, sw = Math.sin(this.time * 6 + o.base) * 0.16;
    const q = (r0, z0, r1, z1, off0 = 0, off1 = 0) => { this.add(x + a * (off0 - r0), y + b * (off0 - r0), z0); this.add(x + a * (off0 + r0), y + b * (off0 + r0), z0); this.add(x + a * (off1 + r1), y + b * (off1 + r1), z1); this.add(x + a * (off1 - r1), y + b * (off1 - r1), z1); this.trace(); };
    g.fillStyle = this.mix(legs[o.tint % 3], 1, hz); g.beginPath(); q(0.06, 0.14, 0.09, 0.98, sw, 0.06); q(0.06, 0.14, 0.09, 0.98, -sw, -0.06); g.fill();
    g.fillStyle = this.mix(tops[o.tint], 1, hz); g.beginPath(); q(0.17, 0.92, 0.22, 1.5); q(0.05, 0.95, 0.06, 1.48, 0.27 + sw * 0.4, 0.21); q(0.05, 0.95, 0.06, 1.48, -0.27 + sw * 0.4, -0.21); g.fill();
    this.n = 0; this.add(x, y, 1.7); this.n = 0;
    const k = this.f / this.bd[0], X = this.cx + this.bx[0] * k, Y = this.cyy - this.bu[0] * k;
    g.fillStyle = this.mix(['#3a2a20', '#6b4a2c', '#c9a468'][o.tint % 3], 1, hz); g.beginPath(); g.arc(X, Y - 0.03 * k, 0.125 * k, 0, 6.3); g.fill();
    g.fillStyle = this.mix('#d9a98a', 1, hz); g.beginPath(); g.arc(X, Y + 0.03 * k, 0.095 * k, 0, 6.3); g.fill();
  }

  trafficLight({ o, x, y, d }) {
    const z = this.depth(x, y);
    if (z < 1 || d > 130) return;
    const { g } = this, hz = hazeAt(d), a = this.cy, b = -this.sy;
    const q = (r, z0, z1) => { this.add(x - a * r, y - b * r, z0); this.add(x + a * r, y + b * r, z0); this.add(x + a * r, y + b * r, z1); this.add(x - a * r, y - b * r, z1); this.trace(); };
    g.fillStyle = this.mix('#33383d', 1, hz); g.beginPath(); q(0.06, 0, 3.5); g.fill();
    const facing = Math.cos(o.yaw - this.cam.yaw);
    if (Math.abs(facing) < 0.5) { g.beginPath(); q(0.12, 2.5, 3.45); g.fill(); return; }
    g.fillStyle = this.mix('#16191c', 1, hz); g.beginPath(); q(0.17, 2.45, 3.5); g.fill();
    if (facing < 0) return; // on voit le dos
    this.n = 0; for (const h of [3.31, 2.98, 2.65]) this.add(x, y, h); this.n = 0;
    ['#5a2320', '#5c4619', '#2fe08a'].forEach((c, i) => {
      const k = this.f / this.bd[i], X = this.cx + this.bx[i] * k, Y = this.cyy - this.bu[i] * k;
      if (i === 2 && d < 90) { g.fillStyle = 'rgba(60,240,150,.22)'; g.beginPath(); g.arc(X, Y, 0.3 * k, 0, 6.3); g.fill(); }
      g.fillStyle = i === 2 ? c : this.mix(c, 1, hz); g.beginPath(); g.arc(X, Y, 0.115 * k, 0, 6.3); g.fill();
    });
  }

  car({ o, x, y, d }) {
    const { g, cam } = this, M = CARS[o.model], s = Math.sin(o.yaw), c = Math.cos(o.yaw), hz = hazeAt(d);
    // Caméra dans le repère de la voiture, pour éliminer les faces cachées.
    const ex = (cam.x - x) * s + (cam.y - y) * c, ey = (cam.x - x) * c - (cam.y - y) * s, ez = cam.h;
    const P = (l, q, z) => this.add(x + s * l + c * q, y + c * l - s * q, z);
    // Éclairement par normale (repère voiture ramené au monde).
    const light = (nl, nq, nz) => { const wx = s * nl + c * nq, wy = c * nl - s * nq; return clamp(0.6 + 0.62 * Math.max(0, wx * 0.3 - wy * 0.21 + nz * 0.93), 0.5, 1.2); };
    const W = M.w, B = M.body, near = d < 55, side = ey > W ? 1 : ey < -W ? -1 : 0;
    const wheel = (l, r, col) => { for (let i = 0; i < 14; i++) { const a = (i / 14) * 6.283; P(l + Math.cos(a) * r, side * (W + 0.005), M.wr + Math.sin(a) * r); } this.fill(col); };
    // Dessous sombre
    P(-M.l + 0.15, -W, 0.32); P(-M.l + 0.15, W, 0.32); P(-M.l + 0.15, W, 0.06); P(-M.l + 0.15, -W, 0.06); this.fill(this.mix('#17191c', 1, hz));
    if (side) { P(-M.l + 0.15, side * W, 0.35); P(M.l - 0.15, side * W, 0.35); P(M.l - 0.15, side * W, 0.1); P(-M.l + 0.15, side * W, 0.1); this.fill(this.mix('#17191c', 1, hz)); }
    for (let i = 0; i + 1 < B.length; i++) { // capot, coffre, faces avant et arrière
      const [l0, z0] = B[i], [l1, z1] = B[i + 1], nl = -(z1 - z0), nz = l1 - l0;
      if ((ex - l0) * nl + (ez - z0) * nz <= 0) continue;
      const n = Math.hypot(nl, nz);
      P(l0, -W, z0); P(l1, -W, z1); P(l1, W, z1); P(l0, W, z0); this.fill(this.mix(o.color, light(nl / n, 0, nz / n), hz));
    }
    if (side) {
      for (const [l, z] of B) P(l, side * W, z); this.fill(this.mix(o.color, light(0, side, 0.12), hz));
      if (near) { P(-M.l + 0.05, side * W, 0.42); P(M.l - 0.05, side * W, 0.42); P(M.l - 0.08, side * W, 0.28); P(-M.l + 0.08, side * W, 0.28); this.fill('rgba(0,0,0,.35)'); }
      for (const l of M.wx) { wheel(l, M.wr + 0.06, this.mix('#101214', 1, hz)); if (d < 90) { wheel(l, M.wr * 0.66, this.mix('#aab0b6', 0.95, hz)); if (near) wheel(l, M.wr * 0.2, this.mix('#4c5258', 1, hz)); } }
    }
    // Habitacle
    const [b0, b1, t0, t1, zb, zt, tw] = M.cab, bw = W - 0.03;
    const glass = '#33424f';
    const face = (pts, nl, nq, nz, win) => {
      const [p0] = pts;
      if ((ex - p0[0]) * nl + (ey - p0[1]) * nq + (ez - p0[2]) * nz <= 0) return;
      for (const p of pts) P(p[0], p[1], p[2]); this.fill(this.mix(o.color, light(nl, nq, nz), hz));
      if (win) {
        const m = [0, 1, 2].map((i) => pts.reduce((t, p) => t + p[i], 0) / pts.length);
        const pane = (a, b) => { // portion a..b de la vitre, dans la longueur
          const L = (p, q, t) => [0, 1, 2].map((i) => p[i] + (q[i] - p[i]) * t), v = pts.map((p) => [0, 1, 2].map((i) => m[i] + (p[i] - m[i]) * 0.87));
          for (const p of [L(v[0], v[1], a), L(v[0], v[1], b), L(v[3], v[2], b), L(v[3], v[2], a)]) P(...p); this.fill(this.mix(glass, nl ? 1.12 : 1, hz));
        };
        if (win === 2 && near && !M.van) { pane(0, 0.47); pane(0.51, 1); } else if (win === 2 && M.van) pane(0.72, 1); else pane(0, 1);
      }
    };
    const kz = zt - zb, rl = Math.hypot(t0 - b0, kz), rf = Math.hypot(b1 - t1, kz), rs = Math.hypot(bw - tw, kz);
    face([[b0, -bw, zb], [b0, bw, zb], [t0, tw, zt], [t0, -tw, zt]], -kz / rl, 0, (t0 - b0) / rl, M.van ? 0 : 1);
    face([[b1, -bw, zb], [b1, bw, zb], [t1, tw, zt], [t1, -tw, zt]], kz / rf, 0, (b1 - t1) / rf, 1);
    face([[b0, bw, zb], [b1, bw, zb], [t1, tw, zt], [t0, tw, zt]], 0, kz / rs, (bw - tw) / rs, 2);
    face([[b0, -bw, zb], [b1, -bw, zb], [t1, -tw, zt], [t0, -tw, zt]], 0, -kz / rs, (bw - tw) / rs, 2);
    face([[t0, -tw, zt], [t0, tw, zt], [t1, tw, zt], [t1, -tw, zt]], 0, 0, 1, 0);
    // Feux, plaque
    if (d > 100) return;
    const end = ex < -M.l ? -1 : ex > M.l ? 1 : 0;
    if (!end) return;
    const L = end * (M.l + 0.045), zl = end < 0 ? B[1][1] : B[4][1] - 0.02;
    const rect = (q0, q1, z0, z1, col) => { P(L, q0, z0); P(L, q1, z0); P(L, q1, z1); P(L, q0, z1); this.fill(col); };
    const lamp = end < 0 ? this.mix('#c4202a', 1, hz) : this.mix('#f6f7f2', 1, hz);
    rect(-W + 0.05, -W + 0.4, zl - 0.12, zl + 0.08, lamp); rect(W - 0.4, W - 0.05, zl - 0.12, zl + 0.08, lamp);
    if (!near) return;
    if (end > 0) rect(-0.5, 0.5, zl - 0.18, zl - 0.02, this.mix('#23272b', 1, hz));
    rect(-W + 0.06, W - 0.06, 0.3, 0.42, this.mix('#24272b', 1, hz));
    rect(-0.27, 0.27, 0.47, 0.58, this.mix('#f4f4ee', 1, hz)); rect(-0.27, -0.22, 0.47, 0.58, this.mix('#2450a8', 1, hz)); rect(0.22, 0.27, 0.47, 0.58, this.mix('#2450a8', 1, hz));
  }
}
const MIXED = new Map();

// ---------------------------------------------------------------- Simulateur

const PATH_DATA = buildPath();
const SPEED = speedProfile(PATH_DATA);

export class Sim {
  constructor(seed = 1) {
    this.seed = seed;
    this.path = PATH_DATA;
    this.length = PATH_DATA.length;
    this.osrm = buildOsrm(PATH_DATA);
    this._city = null; // construite au premier dessin
    this.reset();
  }

  reset() {
    this._r = rng(this.seed * 104729 + 3);
    this.time = 0; this.s = 0; this.done = false;
    this._v = 0; this._gyro = 0;
    this._yaw = pathAt(this.path, 0).yaw;
    this._bias = (this._r() < 0.5 ? -1 : 1) * (0.0015 + this._r() * 0.0015); // rad/s
    this._ex = gauss(this._r) * GPS_SIGMA; this._ey = gauss(this._r) * GPS_SIGMA;
    this._nextFix = 0;
    this._locate();
  }

  _locate() {
    const p = pathAt(this.path, this.s);
    // Vitesse réelle de la voiture : l'extérieur du virage parcourt plus que l'axe.
    this.pose = { x: p.x + Math.cos(p.yaw) * OFFSET, y: p.y - Math.sin(p.yaw) * OFFSET, yaw: wrap(p.yaw), speed: this._v };
    return p;
  }

  step(dt) {
    dt = clamp(dt, 0, 0.5);
    while (dt > 1e-9) { const h = Math.min(dt, 0.02); this._advance(h); dt -= h; }
  }

  _advance(dt) {
    this.time += dt;
    // Bruit GPS : processus du premier ordre, il dérive au lieu de sauter.
    const a = Math.exp(-dt / GPS_TAU), b = GPS_SIGMA * Math.sqrt(1 - a * a);
    this._ex = this._ex * a + gauss(this._r) * b; this._ey = this._ey * a + gauss(this._r) * b;
    this._gyro += this._bias * dt + gauss(this._r) * 0.0012 * Math.sqrt(dt);
    if (this.done) return;
    const i = Math.min(Math.floor(this.s), SPEED.length - 2), k = this.s - i;
    const limit = Math.max(0.6, SPEED[i] * (1 - k) + SPEED[i + 1] * k);
    this._v = Math.min(this._v + ACCEL * dt, limit);
    const curve = pathAt(this.path, this.s).k;
    this.s += (this._v * dt) / (1 - curve * OFFSET);
    if (this.s >= this.length - 0.2) { this.s = Math.min(this.s, this.length); this.done = true; this._v = 0; }
    const p = this._locate();
    const turn = wrap(p.yaw - this._yaw);
    this._yaw = p.yaw;
    this._gyro += turn * 1.006; // facteur d'échelle imparfait
  }

  takeFix() {
    if (this.time + 1e-9 < this._nextFix) return null;
    this._nextFix = Math.max(this._nextFix + 1, this.time);
    const { x, y, yaw, speed } = this.pose, r = this._r;
    const p = toLatLon(ORIGIN, { x: x + this._ex, y: y + this._ey });
    return {
      lat: p.lat, lon: p.lon, accuracy: 3.5 + r() * 2.5,
      speed: Math.max(0, speed + gauss(r) * 0.25),
      heading: speed > 1 ? (yaw + gauss(r) * 0.05 + 2 * Math.PI) % (2 * Math.PI) : null, // comme un vrai récepteur à l'arrêt
    };
  }

  takeRotation() { const d = this._gyro; this._gyro = 0; return d; }

  // Voitures en sens inverse : leur position dépend de notre avancée, elles nous croisent donc
  // toujours en pleine ligne droite, jamais dans un carrefour où nous tournons.
  _traffic() {
    const out = [];
    this.path.segs.forEach((g, i) => {
      if (g.k || g.len < 60) return;
      [0.3, 0.62].forEach((q, n) => {
        const meet = g.len * q, mine = this.s - g.s0;
        if (mine < -35 || mine > g.len) return;
        const u = meet + (meet - mine) * 0.95;
        if (u < mine - 8) return;
        out.push({
          type: 'car', x: g.x + Math.sin(g.yaw) * u - Math.cos(g.yaw) * OFFSET, y: g.y + Math.cos(g.yaw) * u + Math.sin(g.yaw) * OFFSET,
          yaw: g.yaw + Math.PI, color: CAR_COLORS[(i * 3 + n * 5) % CAR_COLORS.length], model: (i + n) % 5 === 4 ? 2 : (i + n) % 2,
        });
      });
    });
    return out;
  }

  // Construit ville et textures à l'avance (sinon au premier dessin, ~0,3 s).
  prepare() {
    if (!this._city) this._city = buildCity(this.seed);
    if (typeof document !== 'undefined') art();
  }

  draw(ctx, cam, width, height) {
    this.prepare();
    this._city.traffic = this._traffic();
    new Painter(ctx, cam, width, height, this._city, this.time).draw();
  }
}

// Pour les tests : gabarit et contenu de la ville.
export const GEOMETRY = { SX, SY, LANE, CURB, CURB_R, FACADE, OFFSET, buildCity, CARS };
