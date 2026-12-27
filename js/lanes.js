// Avant une sortie : est-on dans une voie qui y mène ? Pur : aucune dépendance au navigateur.
// Tant que l'image ne l'a pas confirmé, on n'a pas le droit de peindre un tracé plein : il couperait des voies.
import { approachDistance } from './route.js?v=5';

const FAST = 18;           // m/s : au-delà, une fourche se prépare forcément depuis la bonne voie
const HOLD = 4;            // s pendant lesquelles une lecture reste valable
const SETTLE = 0.8;        // s d'accord avant de déclarer « bonne voie » une voiture vue ailleurs juste avant
const SURE = 2;            // s de lectures « bonne voie » pour la tenir pour acquise ; et autant pour en revenir
const TOO_LATE = 0.5;      // s passées dans la mauvaise voie avant de renoncer à la manœuvre

/** Où faut-il être ? {lanes, side} : side = 1 voies de droite, -1 de gauche, 0 au milieu ; null si toutes les voies conviennent. */
export function laneNeed(step, speed = 0) {
  if (!step || step.kind === 'arrive') return null;
  const ok = step.lanes?.map((l) => l.valid);
  if (ok && ok.includes(true)) {
    if (!ok.includes(false)) return null;
    const right = ok[ok.length - 1], left = ok[0];
    return { lanes: ok, side: right === left ? 0 : right ? 1 : -1 };
  }
  // Sans donnée de voies, une bretelle prise vite se quitte du côté où elle part.
  return step.kind === 'fork' && speed > FAST && Math.abs(step.angle) > 0.04 ? { lanes: null, side: Math.sign(step.angle) } : null;
}

/**
 * Voie occupée, d'après RoadView.edges et RoadView.lanes : 'good', {change: n} voies à traverser (positif à droite), ou null.
 * oneWay : vitesse de voie rapide, toutes les voies vues vont dans notre sens. Compter depuis le bord où se trouve la sortie : le total change quand une voie de décélération s'ouvre.
 */
export function readLane(need, { edges, lanes } = {}, oneWay = false) {
  if (lanes?.count === 1) return 'good';
  const total = lanes?.count ?? null, want = need.lanes, n = want?.length ?? 0;
  if (need.side > 0 && edges?.fromRight) {
    const width = want ? n - 1 - want.lastIndexOf(false) : 1; // nombre de bonnes voies, à partir de la droite
    return edges.fromRight <= width ? 'good' : { change: edges.fromRight - width };
  }
  if (need.side < 0 && edges?.fromLeft) {
    const width = want ? want.indexOf(false) : 1;
    return edges.fromLeft <= width ? 'good' : { change: width - edges.fromLeft };
  }
  // Bord opposé seulement : on compte depuis lui, si l'on connaît les voies et si la chaussée est à sens unique.
  if (need.side !== 0 && want && oneWay) {
    const i = need.side > 0 ? (edges?.fromLeft ?? 0) - 1 : n - (edges?.fromRight ?? n + 1);
    if (i >= 0 && i < n && want[i]) return 'good';
    if (i >= 0 && i < n) return { change: need.side > 0 ? want.lastIndexOf(false) + 1 - i : want.indexOf(false) - 1 - i };
  }
  if (need.side === 0 && total === n && lanes.current) {
    if (want[lanes.current - 1]) return 'good';
    const gaps = want.map((v, i) => (v ? i - (lanes.current - 1) : Infinity));
    return { change: gaps.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)) };
  }
  return null;
}

/**
 * Suivi d'une manœuvre à l'approche. state :
 *  'free'  rien à vérifier ; 'good' bonne voie confirmée ; 'doubt' on ne sait pas ; 'bad' mauvaise voie ;
 *  'late'  plus le temps de se rabattre : on continue, sans insister.
 * side : côté où se rabattre, 0 si on ne peut pas le dire. fast : la branche ne peut se montrer que depuis la bonne voie.
 */
export class LaneGuide {
  constructor() { this.reset(); }
  reset() { this.step = null; this.seen = null; this.seenAt = this.viewAt = -Infinity; this.goodFor = 0; this.wrongFor = 0; this.late = false; this.settled = false; this.clock = null; this.out = FREE; }

  /** Une analyse d'image utilisable, avec l'instant de son arrivée en s. */
  view(view, t) {
    const need = this.need;
    if (!need || !view) return;
    const r = readLane(need, view, this.fastRoad);
    if (r === null) return;
    const dt = Math.min(0.4, Math.max(0, t - this.viewAt));
    this.viewAt = t;
    if (r === 'good') {
      this.goodFor += dt; this.wrongFor = 0;
      if (this.goodFor >= SURE) this.settled = true;
      if (this.seen && this.seen !== 'good' && this.goodFor < SETTLE && t - this.seenAt < HOLD) return;
      this.late = false;
    } else {
      this.goodFor = 0; this.wrongFor += dt;
      // Bonne voie acquise : quelques lectures contraires, fréquentes là où le marquage s'ouvre, ne la remettent pas en cause.
      if (this.settled && this.wrongFor < SURE) return;
    }
    this.seen = r; this.seenAt = t;
  }

  update({ step, distance, speed }, t) {
    if (step !== this.step) { this.reset(); this.step = step; }
    const need = this.need = laneNeed(step, speed);
    this.fastRoad = speed > FAST;
    if (!this.late && (!need || distance > approachDistance(speed))) return (this.out = FREE); // trop loin pour se placer
    const seen = t - this.seenAt < HOLD ? this.seen : null;
    const gentle = Math.abs(step.out ?? step.angle) < 0.87 && step.kind !== 'roundabout';
    const fast = gentle && speed > 14;
    // Bonne voie déjà acquise : jamais « trop tard » sur la foi de l'image, le GPS dira si la sortie est ratée.
    if (seen?.change && fast && !this.settled && this.wrongFor > TOO_LATE && distance < 20 + Math.abs(seen.change) * speed * 2.5) this.late = true;
    // À double sens, les voies de gauche peuvent être celles d'en face : on ne pousse jamais par là en ville.
    const risky = need && need.side <= 0 && speed <= FAST;
    const state = this.late ? 'late' : seen === 'good' ? 'good' : seen && !risky ? 'bad' : 'doubt';
    // On ne pousse que si l'image montre la mauvaise voie : dans le doute, la flèche viserait parfois le bas-côté.
    const side = state === 'bad' ? Math.sign(seen.change) : 0;
    return (this.out = { state, side, fast });
  }
}
const FREE = Object.freeze({ state: 'free', side: 0, fast: false });
