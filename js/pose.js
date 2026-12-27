// Pose de la caméra par rapport à la route. Pur : aucune dépendance au navigateur. Angles en radians, temps en secondes.
//
// Le téléphone est tenu en main : il tourne vite, et ses capteurs le voient tout de suite. Ce qu'ils ignorent change
// lentement : pente de la route, dérive, direction de la route dans leur repère. D'où deux étages :
//   pose = capteurs à l'instant de l'image (rapide) + décalage (lent, corrigé par l'analyse de l'image).
// Le cap se traite dans un repère absolu : une rotation, qu'elle vienne de la main ou d'un virage de la voiture,
// déplace l'image exactement de la même façon. Il n'y a donc pas à deviner laquelle des deux a tourné.
import { poseFromVanishing, vanishingPoint } from './projection.js?v=5';

const RAD = Math.PI / 180;
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const ramp = (v, a, b) => clamp((v - a) / (b - a), 0, 1);
const ease = (dt, tau) => 1 - Math.exp(-dt / tau);

export const MIN_CONFIDENCE = 0.4;
const KEEP = 2;            // s d'historique, pour retrouver la pose d'une image analysée en retard
const SMOOTH = 0.02;       // demi-fenêtre de lissage, s : efface le bruit du capteur, pas le mouvement de la main
const DOWN = 42 * RAD;     // incliné au-delà, le téléphone ne filme plus la route
const LANE_WIDTH = 3.5;    // m, quand un seul bord est visible
const GATES = { pitch: 3 * RAD, roll: 4 * RAD, yaw: 5 * RAD }; // écart au-delà duquel une image isolée n'est pas crue

/**
 * Pose instantanée d'après deviceorientation (degrés) et l'angle de rotation de l'écran (0, 90, 180, 270).
 * R = Rz(alpha) Rx(beta) Ry(gamma) ; la caméra arrière regarde vers -z de l'appareil.
 * roll positif quand l'horizon penche vers le bas à droite de l'écran.
 */
export function devicePose(alpha, beta, gamma, screenAngle = 0) {
  const cA = Math.cos(alpha * RAD), sA = Math.sin(alpha * RAD);
  const cB = Math.cos(beta * RAD), sB = Math.sin(beta * RAD);
  const cG = Math.cos(gamma * RAD), sG = Math.sin(gamma * RAD);
  const m13 = cA * sG + sA * sB * cG;
  const m23 = sA * sG - cA * sB * cG;
  const m33 = cB * cG;
  // Hauteur (axe z du monde) de la droite et du haut de l'écran, selon le sens d'affichage.
  const c = Math.cos(screenAngle * RAD), s = Math.sin(screenAngle * RAD);
  const right = c * -cB * sG - s * sB;
  const up = c * sB + s * -cB * sG;
  return {
    heading: Math.atan2(-m13, -m23),
    pitch: Math.asin(clamp(-m33, -1, 1)),
    roll: Math.atan2(right, up),
  };
}

export class PoseFuser {
  constructor() { this.reset(); }

  reset() {
    this.offset = { pitch: 0, yaw: 0 }; // réglage manuel, facultatif : valeur de repli sans image
    this.history = [];        // [{t, pitch, roll, yaw}] mesures, cap déroulé
    this.lastHeading = null;
    this.bias = { pitch: 0, roll: 0, yaw: 0 };   // décalages voulus
    this.shown = { ...this.bias };               // décalages affichés, rejoints en douceur
    this.anchored = false;    // cap raccroché à la route au moins une fois
    this.seen = 0;            // images acceptées
    this.odd = [];            // images de suite en désaccord
    this.visionAt = -Infinity;
    this.laneAt = -Infinity;
    this.trust = 0; this.laneTrust = 0; this.quality = 0;
    this.laneCenter = 0; this.laneWidth = LANE_WIDTH; this.curvature = 0; this.curveTrust = 0;
    this.route = { heading: 0, turning: false };
    this.apart = 0; this.age = 0; this.askew = 0; this.askewFor = 0;
    this.baseYaw = 0; this.restarts = 0; // cap des capteurs seuls ; nombre de fois où l'analyse doit repartir de zéro
    this.shift = 0; this.lagNum = 0; this.lagDen = 0; // retard de la vidéo, mesuré : voir #delay
    this.clock = null;
    this.downSince = null; this.lostAt = null; // téléphone baissé depuis ; relevé à, tant que la route n'a pas été relue
  }

  /** Mesures interrompues (arrière-plan) : le cap devra être raccroché, le reste est gardé. */
  pause() { this.lastHeading = null; this.history = []; this.anchored = false; this.age = 0; this.odd = []; }

  /** Une mesure d'orientation, datée. pose = null : aucun capteur, l'image fera tout. */
  sensors(pose, t) {
    if (!pose) return;
    const h = this.history, last = h[h.length - 1];
    if (last && t <= last.t) return;
    let yaw = last?.yaw ?? 0;
    // Téléphone baissé (posé, sur les genoux) : au retour, l'ancien calage ne vaut plus rien tant qu'on n'a pas relu la route.
    if (Math.abs(pose.pitch) > DOWN) {
      this.downSince ??= t;
      if (t - this.downSince > 0.4) { this.lostAt = t; this.trust = this.quality = 0; }
    } else {
      if (this.lostAt !== null && this.downSince !== null) {
        this.anchored = false; this.seen = 0; this.odd = []; this.visionAt = this.laneAt = this.curveAt = -Infinity;
        this.laneTrust = this.curveTrust = 0; this.askew = this.askewFor = 0; this.lostAt = t;
      }
      this.downSince = null;
    }
    // Téléphone presque à plat : le cap de la caméra n'a plus de sens, on garde le dernier.
    if (Math.abs(pose.pitch) < 65 * RAD) {
      if (this.lastHeading !== null) {
        const d = wrap(pose.heading - this.lastHeading);
        // Plus de 400°/s sur un seul pas : recalage de boussole, pas un geste.
        if (Math.abs(d) < Math.max(4 * RAD, 400 * RAD * (t - (last?.t ?? t)))) yaw += d;
      }
      this.lastHeading = pose.heading;
    } else this.lastHeading = null;
    // Roulis déroulé : pas de saut de ±180° entre deux mesures.
    const roll = last ? last.roll + wrap(pose.roll - last.roll) : pose.roll;
    h.push({ t, pitch: pose.pitch, roll, yaw });
    while (h.length > 2 && h[0].t < t - KEEP) h.shift();
  }

  /** Mesures brutes à l'instant t, interpolées puis moyennées sur ±20 ms. */
  raw(t) {
    const h = this.history;
    if (!h.length) return { pitch: 0, roll: 0, yaw: 0 };
    const at = (v) => {
      let i = h.length - 1;
      while (i > 0 && h[i].t > v) i--;
      const a = h[i], b = h[Math.min(i + 1, h.length - 1)];
      const k = b.t > a.t ? clamp((v - a.t) / (b.t - a.t), 0, 1) : 0;
      return [a.pitch + (b.pitch - a.pitch) * k, a.roll + (b.roll - a.roll) * k, a.yaw + (b.yaw - a.yaw) * k];
    };
    const a = at(t - SMOOTH), b = at(t), c = at(t + SMOOTH);
    const m = (i) => (a[i] + 2 * b[i] + c[i]) / 4;
    return { pitch: m(0), roll: m(1), yaw: m(2) };
  }

  /**
   * État de l'itinéraire à l'endroit où l'on est, à chaque image affichée.
   * heading : direction de la route ; turning : elle tourne franchement ici, l'image d'une voie ne vaut donc rien ;
   * moving : la voiture roule.
   */
  road({ heading, turning = false, moving = true }, t) {
    this.route = { heading, turning };
    const dt = this.clock === null ? 0 : clamp(t - this.clock, 0, 0.5);
    this.clock = Math.max(this.clock ?? t, t);
    const r = this.raw(t);
    const aim = wrap(heading + this.offset.yaw - r.yaw); // décalage qui mettrait le téléphone dans l'axe
    const sinceVision = t - this.visionAt;

    if (!this.anchored) {
      this.bias.yaw = this.shown.yaw = this.baseYaw = aim; this.anchored = true; this.restarts++; this.age = 0; this.apart = 0;
      if (!this.seen) { this.bias.pitch = this.shown.pitch = this.offset.pitch; }
    } else if (sinceVision > 1.5) {
      // Rappel vers l'axe de la route : sans image, on suppose que le téléphone vise en moyenne droit devant.
      // Vif au début, puis lent, pour ne pas ramener au centre un téléphone tenu de travers exprès.
      if (moving && !turning) {
        this.age += dt;
        this.bias.yaw += wrap(aim - this.bias.yaw) * ease(dt, this.seen ? 25 : Math.min(12, 2 + this.age));
        // Désaccord franc et durable en ligne droite : le repère est perdu (boussole recalée), on repart.
        this.apart = Math.abs(wrap(aim - this.bias.yaw)) > 0.9 ? this.apart + dt : 0;
        if (this.apart > 2) this.anchored = false;
      } else if (!moving && !this.seen) this.bias.yaw += wrap(aim - this.bias.yaw) * ease(dt, 1.5);
      // La pente apprise dans l'image s'oublie peu à peu.
      if (sinceVision > 3) { this.bias.pitch += (this.offset.pitch - this.bias.pitch) * ease(dt, 15); this.bias.roll -= this.bias.roll * ease(dt, 15); }
    }
    // Personne ne filme longtemps à côté de la route : si la visée moyenne est de travers, c'est que l'image a été
    // raccrochée à une autre ligne (glissière, bas-côté). On se remet dans l'axe et on recommence.
    if (moving && !turning) {
      this.askewFor += dt;
      this.askew += (wrap(this.bias.yaw - aim) - this.askew) * ease(dt, 5);
      if (this.askewFor > 5 && Math.abs(this.askew) > 13 * RAD) {
        this.bias.yaw -= this.askew; this.askew = 0; this.askewFor = 0; this.seen = 0; this.trust = 0;
        this.baseYaw = this.bias.yaw; this.restarts++;
      }
    }
    this.baseYaw += wrap(this.bias.yaw - this.baseYaw) * ease(dt, 20);
    for (const k of ['pitch', 'roll', 'yaw']) this.shown[k] += wrap(this.bias[k] - this.shown[k]) * ease(dt, 0.12);

    // Confiance : monte en une demi-seconde, tient une seconde et demie sans image, puis s'efface en 6 s.
    const want = this.trust * (1 - ramp(sinceVision, 1.5, 7.5));
    if (this.lostAt !== null && this.downSince === null && t - this.lostAt > 6) this.lostAt = null; // rien à relire : on fait sans
    this.quality += (want - this.quality) * ease(dt, want > this.quality ? 0.35 : 0.25);
    const lane = turning ? 0 : 1 - ramp(t - this.laneAt, 0.8, 2.5);
    this.laneTrust += (lane - this.laneTrust) * ease(dt, 0.3);
    const curve = turning ? 0 : 1 - ramp(t - (this.curveAt ?? -Infinity), 0.6, 1.8);
    this.curveTrust += (curve - this.curveTrust) * ease(dt, 0.3);
  }

  /** À mémoriser quand une image est prise : pose des capteurs et direction de la route à cet instant. */
  mark(t, { f, cx, cy }) {
    return { t, f, cx, cy, raw: this.raw(t), road: this.route.heading, turning: this.route.turning };
  }

  /** Point de fuite et roulis de l'image marquée, pour des décalages donnés. */
  #view(mark, bias) {
    const cam = { ...mark, pitch: mark.raw.pitch + bias.pitch, roll: mark.raw.roll + bias.roll };
    const v = vanishingPoint(cam, clamp(wrap(mark.raw.yaw + bias.yaw - mark.road), -1.2, 1.2));
    return { horizonY: v.y, vanishX: v.x, roll: cam.roll, f: mark.f };
  }
  /** Ce qu'on s'attend à voir dans l'image marquée, tout compris. */
  expected(mark) { return this.#view(mark, this.bias); }
  /**
   * Point de départ de l'analyse : les capteurs SEULS. L'analyse retient elle-même son écart avec eux ; lui donner
   * une pose déjà corrigée compterait cet écart deux fois.
   */
  prior(mark) { return this.#view(mark, { pitch: this.offset.pitch, roll: 0, yaw: this.baseYaw }); }

  /**
   * Résultat d'analyse, comparé à la pose de l'instant de la prise de vue (mark), pas à celle de son arrivée.
   * Renvoie true si l'image a été retenue.
   */
  vision(view, mark, t) {
    if (!view || this.downSince !== null || !(view.confidence >= MIN_CONFIDENCE) || t - mark.t > 1.5) return false;
    const rollObs = Number.isFinite(view.roll) ? view.roll : mark.raw.roll + this.bias.roll;
    if (!Number.isFinite(view.horizonY)) return false;
    const hasX = Number.isFinite(view.vanishX);
    const guess = this.expected(mark);
    const seen = poseFromVanishing(mark, hasX ? view.vanishX : guess.vanishX, view.horizonY, rollObs);
    const obs = {
      pitch: seen.pitch - mark.raw.pitch,
      roll: wrap(rollObs - mark.raw.roll),
      // En plein virage, la route vue et celle de la carte ne se correspondent plus : le gyroscope suffit.
      yaw: hasX && !mark.turning ? wrap(mark.road + seen.yaw - mark.raw.yaw) : null,
    };
    // Une pente dépasse rarement 10 % : au-delà de 9° d'écart avec la pesanteur, c'est une fausse lecture.
    if (this.history.length && (Math.abs(obs.pitch - this.offset.pitch) > 9 * RAD || Math.abs(obs.roll) > 9 * RAD)) return false;
    const gap = (k) => (obs[k] === null ? 0 : wrap(obs[k] - this.bias[k]));
    const locked = this.seen >= 3 && t - this.visionAt < 6;
    if (locked && Object.keys(GATES).some((k) => Math.abs(gap(k)) > GATES[k])) {
      // Une image isolée en désaccord est ignorée ; quatre de suite d'accord entre elles ont raison, huit si elles
      // éloignent la visée de l'axe de la route.
      const same = this.odd.filter((o) => ['pitch', 'yaw'].every((k) => obs[k] === null || o[k] === null || Math.abs(wrap(o[k] - obs[k])) < 2.5 * RAD));
      this.odd = [...same, obs];
      const off = (yaw) => Math.abs(wrap(yaw + mark.raw.yaw - mark.road - this.offset.yaw));
      if (this.odd.length < (obs.yaw !== null && off(obs.yaw) > off(this.bias.yaw) + 4 * RAD ? 8 : 4)) return false;
      this.seen = 0;
    }
    this.odd = [];
    if (this.lostAt !== null && this.downSince === null && this.seen >= 2) this.lostAt = null;
    if (this.seen >= 3) this.#delay(mark, gap);
    const sure = ramp(view.confidence, MIN_CONFIDENCE - 0.15, 0.85);
    // Sans capteur, l'image est seule à suivre la main : on la croit davantage.
    const steady = this.history.length ? 0.3 : 0.7;
    const gain = this.seen < 3 ? 1 / (this.seen + 1) : steady * sure;
    for (const k of ['pitch', 'roll', 'yaw']) this.bias[k] = this.bias[k] + gap(k) * gain;
    this.seen++;
    this.visionAt = t; this.apart = 0; this.anchored = true;
    this.trust += (ramp(view.confidence, 0.25, 0.7) - this.trust) * 0.4;
    this.#lane(view, mark, t);
    return true;
  }

  /**
   * Le retard entre capteurs et vidéo varie d'un téléphone à l'autre. S'il est mal supposé, l'écart entre l'image et
   * les capteurs grandit avec la vitesse de rotation, dans le même sens : leur rapport donne l'erreur, en secondes.
   */
  #delay({ t }, gap) {
    const a = this.raw(t - 0.03), b = this.raw(t + 0.03);
    this.lagNum *= 0.98; this.lagDen *= 0.98;
    for (const k of ['pitch', 'yaw']) {
      const speed = (b[k] - a[k]) / 0.06;
      if (Math.abs(speed) < 4 * RAD || Math.abs(speed) > 60 * RAD) continue;
      this.lagNum += speed * clamp(gap(k), -3 * RAD, 3 * RAD);
      this.lagDen += speed * speed;
    }
    // Il faut avoir assez bougé pour conclure (une dizaine d'images à 10°/s).
    if (this.lagDen > 0.3) this.shift = clamp(this.shift + 0.08 * (this.lagNum / this.lagDen), -0.08, 0.05);
  }

  #lane({ lane, curvature }, mark, t) {
    if (mark.turning) return;
    if (Number.isFinite(curvature) && Math.abs(curvature) < 0.03) {
      this.curvature += (curvature - this.curvature) * (this.curveTrust > 0.1 ? 0.2 : 1);
      this.curveAt = t;
    }
    if (!lane || !(lane.confidence >= MIN_CONFIDENCE)) return;
    const l = Number.isFinite(lane.left) ? lane.left : null, r = Number.isFinite(lane.right) ? lane.right : null;
    if (l === null && r === null) return;
    const fresh = this.laneTrust < 0.1 ? 1 : 0.35;
    if (l !== null && r !== null) {
      if (r - l < 2.2 || r - l > 5.5) return; // ni une voie, ni une rue sans marquage : on n'invente pas
      this.laneWidth += (r - l - this.laneWidth) * fresh;
    }
    const center = l !== null && r !== null ? (l + r) / 2 : l !== null ? l + this.laneWidth / 2 : r - this.laneWidth / 2;
    if (Math.abs(center) > 3.5) return;
    this.laneCenter += (center - this.laneCenter) * fresh;
    this.laneAt = t;
  }

  /** Pose à dessiner à l'instant t. laneCenter en m à droite de la caméra ; quality 0..1. */
  current(t) {
    const r = this.raw(t);
    return {
      pitch: clamp(r.pitch + this.shown.pitch, -1.3, 1.3),
      roll: wrap(r.roll + this.shown.roll),
      yawToRoad: wrap(r.yaw + this.shown.yaw - this.route.heading),
      laneCenter: this.laneCenter * this.laneTrust,
      laneWidth: this.laneWidth,
      laneTrust: this.laneTrust,
      curvature: this.curvature,
      curveTrust: this.curveTrust,
      quality: this.lostAt === null ? this.quality : 0,
      lost: this.lostAt !== null, // rien à montrer : ni la route ni les capteurs ne disent où elle est
      shift: this.shift,
    };
  }
}
