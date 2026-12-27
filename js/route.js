// Itinéraire : lecture d'une réponse OSRM, polyligne lissée, manœuvres et textes français.
import { angleDiff, distance, toLatLon, EARTH_RADIUS } from './geo.js?v=5';

const RAD = Math.PI / 180;
const M_PER_DEG = EARTH_RADIUS * RAD;
const STEP = 2; // pas de la polyligne, en mètres
const MAX_POINTS = 45000; // au-delà, le pas s'allonge loin des manœuvres
const SMOOTH = 9; // demi-fenêtre de lissage, en mètres
const SNAP_RADIUS = 150; // demi-fenêtre de recherche autour de sHint, en mètres
const SNAP_PENALTY = 0.2; // mètres de pénalité par mètre d'écart à sHint

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Plus grand i tel que arr[i] <= v, borné à [0, arr.length - 2]. */
function segmentAt(arr, v) {
  let lo = 0;
  let hi = arr.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= v) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Interpolation linéaire de ys(xs) avec xs croissant. */
function interpolate(xs, ys, x) {
  const i = segmentAt(xs, x);
  const span = xs[i + 1] - xs[i];
  const t = span > 0 ? clamp((x - xs[i]) / span, 0, 1) : 0;
  return ys[i] + t * (ys[i + 1] - ys[i]);
}

// ---------------------------------------------------------------- polyligne brute

function rawLine(coords) {
  const pts = [];
  for (const c of coords) {
    const p = { lat: c[1], lon: c[0] };
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    if (!pts.length || distance(pts[pts.length - 1], p) > 0.01) pts.push(p);
  }
  if (pts.length === 1) pts.push(toLatLon(pts[0], { x: 0, y: 0.1 })); // départ = arrivée
  if (!pts.length) throw new Error('Itinéraire vide');
  const n = pts.length;
  const r = new Float64Array(n);
  // Intégrales cumulées de lat et lon le long du tracé : la moyenne glissante est alors exacte et immédiate.
  const iLat = new Float64Array(n);
  const iLon = new Float64Array(n);
  const o = pts[0];
  for (let i = 1; i < n; i++) {
    const d = distance(pts[i - 1], pts[i]);
    r[i] = r[i - 1] + d;
    iLat[i] = iLat[i - 1] + (d * (pts[i - 1].lat + pts[i].lat - 2 * o.lat)) / 2;
    iLon[i] = iLon[i - 1] + (d * (pts[i - 1].lon + pts[i].lon - 2 * o.lon)) / 2;
  }
  return { pts, r, iLat, iLon, length: r[n - 1] };
}

/** Position (relative au premier point) et intégrales à l'abscisse brute v. */
function rawAt(raw, v) {
  const { pts, r, iLat, iLon } = raw;
  const i = segmentAt(r, v);
  const d = v - r[i];
  const t = d / (r[i + 1] - r[i]);
  const lat0 = pts[i].lat - pts[0].lat;
  const lon0 = pts[i].lon - pts[0].lon;
  const lat = lat0 + t * (pts[i + 1].lat - pts[i].lat);
  const lon = lon0 + t * (pts[i + 1].lon - pts[i].lon);
  return {
    lat,
    lon,
    iLat: iLat[i] + (d * (lat0 + lat)) / 2,
    iLon: iLon[i] + (d * (lon0 + lon)) / 2,
  };
}

function smoothAt(raw, v) {
  const o = raw.pts[0];
  const w = Math.min(SMOOTH, v, raw.length - v);
  if (w < 0.05) {
    const p = rawAt(raw, v);
    return { lat: o.lat + p.lat, lon: o.lon + p.lon };
  }
  const a = rawAt(raw, v - w);
  const b = rawAt(raw, v + w);
  return {
    lat: o.lat + (b.iLat - a.iLat) / (2 * w),
    lon: o.lon + (b.iLon - a.iLon) / (2 * w),
  };
}

/** Abscisse brute d'une manœuvre, cherchée autour de l'abscisse attendue. */
function locate(raw, loc, expected, tolerance, min) {
  if (!Array.isArray(loc)) return clamp(expected, min, raw.length);
  const { pts, r } = raw;
  const lo = Math.max(min, expected - tolerance);
  const hi = expected + tolerance;
  const kx = M_PER_DEG * Math.cos(loc[1] * RAD);
  let best = clamp(expected, min, raw.length);
  let bestCost = 50;
  for (let i = segmentAt(r, lo); i < pts.length - 1 && r[i] <= hi; i++) {
    const ax = (pts[i].lon - loc[0]) * kx;
    const ay = (pts[i].lat - loc[1]) * M_PER_DEG;
    const dx = (pts[i + 1].lon - pts[i].lon) * kx;
    const dy = (pts[i + 1].lat - pts[i].lat) * M_PER_DEG;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(-(ax * dx + ay * dy) / len2, 0, 1) : 0;
    const v = r[i] + t * (r[i + 1] - r[i]);
    const cost = Math.hypot(ax + t * dx, ay + t * dy) + 0.05 * Math.abs(v - expected);
    if (cost < bestCost && v >= min - 0.01) {
      bestCost = cost;
      best = v;
    }
  }
  return best;
}

// ---------------------------------------------------------------- itinéraire

export class Route {
  /**
   * @param raw polyligne brute
   * @param marks [{r, time}] abscisse brute et temps écoulé à chaque étape OSRM
   * @param steps manœuvres, avec leur abscisse brute r
   */
  constructor(raw, marks, steps, duration) {
    // Échantillonnage : 2 m partout si possible, sinon seulement autour des manœuvres.
    const coarse = Math.max(STEP, raw.length / MAX_POINTS);
    const rs = [];
    const margin = Math.min(50, 5000 / Math.max(1, steps.length)); // borne aussi les trajets à mille manœuvres
    let k = 0;
    for (let v = 0; v < raw.length - 0.05; ) {
      rs.push(v);
      while (k < steps.length && steps[k].r + margin < v) k++;
      const near = k < steps.length && steps[k].r - margin - coarse < v;
      v += near ? STEP : coarse;
    }
    rs.push(raw.length);

    const n = rs.length;
    this.lat = new Float64Array(n);
    this.lon = new Float64Array(n);
    this.s = new Float64Array(n);
    this.headings = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = smoothAt(raw, rs[i]);
      this.lat[i] = p.lat;
      this.lon[i] = p.lon;
      if (i) this.s[i] = this.s[i - 1] + distance({ lat: this.lat[i - 1], lon: this.lon[i - 1] }, p);
    }
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1);
      const b = Math.min(n - 1, i + 1);
      const dy = this.lat[b] - this.lat[a];
      const dx = (this.lon[b] - this.lon[a]) * Math.cos(this.lat[i] * RAD);
      // Au sommet d'un demi-tour la direction est indéfinie : on garde la précédente.
      const flat = Math.hypot(dx, dy) * M_PER_DEG < 0.02;
      this.headings[i] = flat && i ? this.headings[i - 1] : Math.atan2(dx, dy);
    }

    this.length = this.s[n - 1];
    this.duration = duration;
    this.destination = { lat: this.lat[n - 1], lon: this.lon[n - 1] };
    this.steps = steps.map(({ r, ...step }) => ({ s: interpolate(rs, this.s, r), ...step }));
    this._markS = marks.map((m) => interpolate(rs, this.s, m.r));
    this._markT = marks.map((m) => m.time);
  }

  pointAt(s) {
    const v = clamp(s, 0, this.length);
    const i = segmentAt(this.s, v);
    const span = this.s[i + 1] - this.s[i];
    const t = span > 0 ? clamp((v - this.s[i]) / span, 0, 1) : 0;
    const h = this.headings[i];
    return {
      lat: this.lat[i] + t * (this.lat[i + 1] - this.lat[i]),
      lon: this.lon[i] + t * (this.lon[i + 1] - this.lon[i]),
      heading: angleDiff(h + t * angleDiff(this.headings[i + 1], h), 0),
    };
  }

  /**
   * Projette un point sur l'itinéraire. Avec sHint, chaque passage à proximité est un candidat,
   * pénalisé par son écart à sHint : un croisement ou une voie parallèle ne l'emporte pas.
   * `distance` est la distance au tracé (différente de |lateral| au-delà des extrémités).
   */
  snap(p, sHint, radius = SNAP_RADIUS) {
    const local = Number.isFinite(sHint);
    const last = this.s.length - 2;
    const hint = local ? clamp(sHint, 0, this.length) : 0;
    const from = local ? segmentAt(this.s, hint - radius) : 0;
    const to = local ? segmentAt(this.s, hint + radius) : last;
    const kx = M_PER_DEG * Math.cos(p.lat * RAD);

    let best = null;
    let bestCost = Infinity;
    let before = Infinity; // distance au segment précédent le candidat
    let cur = null;
    const consider = (c) => {
      const cost = c.d + (local ? SNAP_PENALTY * Math.abs(c.s - hint) : 0);
      if (cost < bestCost) {
        bestCost = cost;
        best = c;
      }
    };
    for (let i = from; i <= to; i++) {
      const ax = (this.lon[i] - p.lon) * kx;
      const ay = (this.lat[i] - p.lat) * M_PER_DEG;
      const dx = (this.lon[i + 1] - this.lon[i]) * kx;
      const dy = (this.lat[i + 1] - this.lat[i]) * M_PER_DEG;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? clamp(-(ax * dx + ay * dy) / len2, 0, 1) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      // Seuls les minimums locaux de distance comptent : la pénalité choisit le passage sans biaiser s.
      if (cur && cur.d <= before && cur.d < d) consider(cur);
      if (cur) before = cur.d;
      cur = {
        d,
        s: this.s[i] + t * (this.s[i + 1] - this.s[i]),
        lateral: len2 > 0 ? (ax * dy - ay * dx) / -Math.sqrt(len2) : 0,
      };
    }
    if (cur.d <= before) consider(cur);
    return { s: best.s, lateral: best.lateral, distance: best.d };
  }

  /**
   * Voie à suivre de s à s + dist : itinéraire décalé de laneOffset à droite, dans un repère est/nord
   * dont l'origine est le véhicule, lui-même décalé d'autant. Le premier point est donc (0, 0).
   */
  ahead(s, dist, laneOffset = 0) {
    const start = clamp(s, 0, this.length);
    const end = clamp(s + dist, start, this.length);
    const o = this.pointAt(start);
    const kx = M_PER_DEG * Math.cos(o.lat * RAD);
    const ox = laneOffset * Math.cos(o.heading);
    const oy = -laneOffset * Math.sin(o.heading);
    const out = [];
    const push = (lat, lon, heading, at) =>
      out.push({
        x: (lon - o.lon) * kx + laneOffset * Math.cos(heading) - ox,
        y: (lat - o.lat) * M_PER_DEG - laneOffset * Math.sin(heading) - oy,
        s: at,
      });
    push(o.lat, o.lon, o.heading, start);
    for (let i = segmentAt(this.s, start) + 1; i < this.s.length && this.s[i] < end; i++) {
      if (this.s[i] > start) push(this.lat[i], this.lon[i], this.headings[i], this.s[i]);
    }
    if (end > start) {
      const p = this.pointAt(end);
      push(p.lat, p.lon, p.heading, end);
    }
    return out;
  }

  /** Durée restante depuis s, d'après les durées OSRM de chaque étape. */
  durationFrom(s) {
    return Math.max(0, this.duration - interpolate(this._markS, this._markT, s));
  }
}

// ---------------------------------------------------------------- lecture OSRM

export function parseOsrm(json) {
  const route = json?.routes?.[0];
  if (!route || (json.code && json.code !== 'Ok')) {
    throw new Error(json?.message || 'Aucun itinéraire trouvé');
  }
  const raw = rawLine(route.geometry?.coordinates || []);
  const legs = route.legs || [];
  const all = legs.flatMap((leg, l) =>
    (leg.steps || []).map((step) => ({ step, lastLeg: l === legs.length - 1 })),
  );
  const total = all.reduce((sum, { step }) => sum + (step.distance || 0), 0);
  const scale = total > 0 ? raw.length / total : 1;

  // Position de chaque étape, de proche en proche : l'erreur ne s'accumule pas.
  let at = 0;
  let time = 0;
  let travelled = 0;
  const marks = [];
  const placed = [];
  for (const { step, lastLeg } of all) {
    const type = step.maneuver?.type;
    let r;
    if (type === 'arrive' && lastLeg) r = raw.length;
    else if (!marks.length) r = 0;
    else r = locate(raw, step.maneuver?.location, at + travelled, 50 + 0.05 * travelled, at);
    marks.push({ r, time });
    placed.push({ step, lastLeg, r });
    at = r;
    travelled = (step.distance || 0) * scale;
    time += step.duration || 0;
  }
  const duration = Number.isFinite(route.duration) ? route.duration : time;
  if (!marks.length) marks.push({ r: 0, time: 0 });
  marks.push({ r: raw.length, time: duration });

  const steps = [];
  placed.forEach((item, i) => {
    const s = describe(item, placed[i + 1], placed[i - 1]);
    if (s) steps.push({ r: item.r, ...s, ...(s.kind === 'arrive' ? {} : junction(item, placed[i - 1], s.kind)) });
  });
  if (!steps.length || steps[steps.length - 1].kind !== 'arrive') {
    steps.push({ r: raw.length, ...arrival() });
  }
  return new Route(raw, marks, steps, duration);
}

const MODIFIER_ANGLE = {
  uturn: -Math.PI, // en conduite à droite, on se retourne par la gauche
  'sharp left': -2.36,
  left: -Math.PI / 2,
  'slight left': -0.6,
  straight: 0,
  'slight right': 0.6,
  right: Math.PI / 2,
  'sharp right': 2.36,
};

function turnAngle(before, after, modifier) {
  const known = MODIFIER_ANGLE[modifier];
  if (modifier === 'uturn') return known;
  if (!Number.isFinite(before) || !Number.isFinite(after)) return known ?? 0;
  const angle = angleDiff(after * RAD, before * RAD);
  // Le sens annoncé fait foi : à une fourche, la géométrie seule peut dire l'inverse.
  if (known && (Math.sign(angle) !== Math.sign(known) || Math.abs(angle) < 0.1)) return known;
  return angle;
}

// ---------------------------------------------------------------- carrefours

const metresBetween = (a, b) => (Array.isArray(a) && Array.isArray(b) ? distance({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] }) : Infinity);

/** Voies de gauche à droite, ou null : beaucoup de rues n'ont pas ce renseignement, et il peut être partiel. */
function readLanes(lanes) {
  if (!Array.isArray(lanes) || lanes.length < 2) return null;
  const out = lanes.map((l) => ({ valid: l?.valid === true, indications: Array.isArray(l?.indications) ? l.indications.filter((x) => typeof x === 'string' && x !== 'none') : [] }));
  return out.some((l) => l.valid) ? out : null;
}

/**
 * Ce qu'OSRM sait du carrefour d'une manœuvre.
 * - lanes : voies de gauche à droite {valid, indications}, ou null ;
 * - branches : angles des autres sorties permises, par rapport au sens d'arrivée (radians, positif à droite) ;
 * - out : angle de la branche à prendre, mesuré de la même façon, ou null ;
 * - clearance : distance au carrefour voisin le plus proche (m) ; en dessous de la précision du GPS, on peut les confondre.
 */
function junction({ step }, previous, kind) {
  const list = Array.isArray(step.intersections) ? step.intersections : [];
  const at = list[0] || {};
  const lanes = readLanes(at.lanes);
  const { bearings } = at;
  const known = Array.isArray(bearings) && Number.isInteger(at.in) && Number.isInteger(at.out)
    && Number.isFinite(bearings[at.in]) && Number.isFinite(bearings[at.out]);
  const angleOf = (b) => angleDiff((b - bearings[at.in] - 180) * RAD, 0);
  // Sur un anneau, les branches d'entrée ne disent rien des sorties.
  const branches = !known || kind === 'roundabout' ? [] : bearings
    .map((b, i) => (i === at.in || i === at.out || !Number.isFinite(b) || at.entry?.[i] === false ? null : angleOf(b)))
    .filter((a) => a !== null && Math.abs(a) < 2.8)
    .sort((a, b) => a - b);
  // Carrefours voisins où l'on pourrait se tromper : au moins une sortie permise de plus que notre route.
  const decision = (x) => Array.isArray(x?.bearings) && x.bearings.filter((_, i) => i !== x.in && x.entry?.[i] !== false).length > 1;
  const before = (previous?.step.intersections || []).slice(1).reverse().find(decision);
  const after = list.slice(1).find(decision);
  const clearance = Math.min(metresBetween(before?.location, at.location), metresBetween(after?.location, at.location));
  return { lanes, branches, out: known && kind !== 'roundabout' ? angleOf(bearings[at.out]) : null, clearance };
}

/** « 2 voies de droite », « voie de gauche »... ; '' si toutes conviennent ou si les bonnes voies ne se suivent pas. */
export function lanePhrase(lanes) {
  if (!lanes) return '';
  const good = lanes.map((l) => l.valid);
  const n = good.filter(Boolean).length;
  const from = good.indexOf(true);
  if (!n || n === lanes.length || good.lastIndexOf(true) - from + 1 !== n) return '';
  const where = from + n === lanes.length ? 'de droite' : from === 0 ? 'de gauche' : 'du milieu';
  // « Du milieu » ne veut rien dire si les voies ne sont pas centrées (2e voie sur 4).
  if (where === 'du milieu' && from !== lanes.length - from - n) {
    return n === 1 ? `${from + 1 === 1 ? '1re' : `${from + 1}e`} voie en partant de la gauche` : '';
  }
  return n === 1 ? `voie ${where}` : `${n} voies ${where}`;
}

/** Même chose, à dire : « prenez l'une des 2 voies de droite ». */
export function speakLanes(lanes) {
  const text = lanePhrase(lanes);
  if (!text) return '';
  return /^\d+ voies/.test(text) ? `prenez l'une des ${text}` : `prenez la ${text.replace('2e', 'deuxième').replace('3e', 'troisième').replace(/^(\d)e/, '$1ième')}`;
}

/** Distance à laquelle on prépare un carrefour : 120 m en ville, 800 m sur voie rapide. */
export function approachDistance(speed) {
  return 120 + 680 * clamp((speed - 14) / 11, 0, 1);
}

const first = (v) => String(v || '').split(';')[0].trim();

/** Première ville d'un champ destinations OSRM (« A 6: Lyon, Évry »). */
function towards(step) {
  const v = first(step.destinations);
  return v.slice(v.indexOf(':') + 1).split(',')[0].trim();
}

const side = (modifier) =>
  /left/.test(modifier || '') ? 'à gauche' : /right/.test(modifier || '') ? 'à droite' : '';

const capital = (t) => t.charAt(0).toUpperCase() + t.slice(1);

function arrival(modifier) {
  const where = side(modifier).replace('à ', 'sur la ');
  return {
    kind: 'arrive',
    angle: 0,
    name: '',
    text: 'Arrivée',
    side: side(modifier),
    voice: 'Vous arrivez à destination' + (where ? `, ${where}` : ''),
  };
}

const ORDINALS = ['', 'première', 'deuxième', 'troisième', 'quatrième', 'cinquième', 'sixième',
  'septième', 'huitième', 'neuvième', 'dixième'];

const TURNS = {
  uturn: ['Demi-tour', 'faites demi-tour'],
  straight: ['Tout droit', 'continuez tout droit'],
  'slight left': ['Légèrement à gauche', 'tournez légèrement à gauche'],
  left: ['À gauche', 'tournez à gauche'],
  'sharp left': ['Franchement à gauche', 'tournez franchement à gauche'],
  'slight right': ['Légèrement à droite', 'tournez légèrement à droite'],
  right: ['À droite', 'tournez à droite'],
  'sharp right': ['Franchement à droite', 'tournez franchement à droite'],
};

function modifierOf(angle) {
  const a = Math.abs(angle);
  if (a < 0.35) return 'straight';
  if (a > 2.97) return 'uturn';
  const dir = angle < 0 ? 'left' : 'right';
  return a < 0.87 ? `slight ${dir}` : a < 2.1 ? dir : `sharp ${dir}`;
}

/** Étape OSRM -> manœuvre sans abscisse, ou null si elle ne demande aucune décision. */
function describe({ step, lastLeg, r }, following, previous) {
  const m = step.maneuver || {};
  const type = m.type || 'turn';
  // Un simple changement de nom n'est un virage que si la géométrie le montre.
  const angle = turnAngle(m.bearing_before, m.bearing_after, type === 'new name' ? undefined : m.modifier);
  const modifier = TURNS[m.modifier] ? m.modifier : modifierOf(angle);
  const name = (step.name || '').trim() || first(step.ref);
  const dir = side(modifier);
  const make = (kind, text, voice, extra) => {
    const label = extra?.name ?? name;
    return { kind, angle, name: label, text, voice: capital(voice) + (label ? `, ${label}` : ''), ...extra };
  };

  switch (type) {
    case 'depart':
    case 'notification':
    case 'use lane':
      return null;

    case 'arrive':
      return lastLeg ? arrival(m.modifier) : null;

    case 'new name':
      if (Math.abs(angle) < 0.6) return null;
      break;

    case 'roundabout':
    case 'rotary': {
      const out = /^exit (roundabout|rotary)$/.test(following?.step.maneuver?.type || '') ? following.step : null;
      const whole = out ? turnAngle(m.bearing_before, out.maneuver.bearing_after) : angle;
      const label = (out && ((out.name || '').trim() || first(out.ref))) || name;
      const exit = Number.isInteger(m.exit) && m.exit > 0 ? m.exit : undefined;
      const extra = { angle: whole, name: label };
      if (!exit) return make('roundabout', 'Rond-point', 'prenez le rond-point', extra);
      return make(
        'roundabout',
        `Au rond-point, ${exit === 1 ? '1re' : `${exit}e`} sortie`,
        `au rond-point, prenez la ${ORDINALS[exit] || `${exit}e`} sortie`,
        { ...extra, exit },
      );
    }

    case 'roundabout turn': {
      const [text, voice] = TURNS[modifier];
      return make('roundabout', `Au rond-point, ${text.charAt(0).toLowerCase()}${text.slice(1)}`, `au rond-point, ${voice}`);
    }

    case 'exit roundabout':
    case 'exit rotary':
      // Sur un mini-giratoire, la sortie suit l'entrée de trop près pour être annoncée.
      if (previous && r - previous.r < 15) return null;
      return make('roundabout', 'Sortez du rond-point', 'sortez du rond-point');

    case 'fork': {
      const city = towards(step);
      const text = dir ? `Restez ${dir}` : 'Restez au milieu';
      return make('fork', text, text + (city ? `, direction ${city}` : ''));
    }

    case 'merge':
      return make('merge', dir ? `Insertion ${dir}` : 'Insertion', `insérez-vous${dir ? ` ${dir}` : ''}`);

    case 'on ramp':
    case 'ramp': {
      const city = towards(step);
      return make('fork', `Bretelle${dir ? ` ${dir}` : ''}`,
        `prenez la bretelle${dir ? ` ${dir}` : ''}${city ? `, direction ${city}` : ''}`);
    }

    case 'off ramp': {
      const city = towards(step);
      const n = first(step.exits);
      const label = `sortie${n ? ` ${n}` : ''}${dir ? ` ${dir}` : ''}`;
      return make('fork', capital(label), `prenez la ${label}${city ? `, direction ${city}` : ''}`);
    }
  }

  // turn, continue, end of road et types inconnus
  if (modifier === 'straight') return null;
  const [text, voice] = TURNS[modifier];
  return make('turn', text, type === 'end of road' ? `au bout de la route, ${voice}` : voice);
}

// ---------------------------------------------------------------- distances en français

/** « 120 m », « 1,4 km ». */
export function formatDistance(m) {
  const v = Math.max(0, m);
  if (v < 10) return `${Math.round(v)} m`;
  if (v < 995) return `${Math.round(v / 10) * 10} m`;
  return `${kilometres(v)} km`;
}

/** « 200 mètres », « 1,4 kilomètre » (singulier en dessous de deux). */
export function speakDistance(m) {
  const v = Math.max(0, m);
  const metres = v < 100 ? Math.max(10, Math.round(v / 10) * 10) : Math.round(v / 50) * 50;
  if (metres < 1000) return `${metres} mètres`;
  return `${kilometres(v)} kilomètre${v < 1950 ? '' : 's'}`;
}

function kilometres(m) {
  const km = m / 1000;
  return km < 9.95 ? String(Math.round(km * 10) / 10).replace('.', ',') : String(Math.round(km));
}
