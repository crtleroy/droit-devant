// Capteurs du téléphone : caméra arrière, GPS, orientation, écran allumé.
import { toLocal } from './geo.js';

const RAD = Math.PI / 180;
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * Direction visée par la caméra arrière, à partir de deviceorientation (degrés). Pur.
 * R = Rz(alpha) Rx(beta) Ry(gamma), l'axe de la caméra est l'opposé de l'axe z de l'écran.
 * Le résultat ne dépend pas du sens (portrait ou paysage) dans lequel le téléphone est tenu.
 */
export function cameraDirection(alpha, beta, gamma) {
  const cA = Math.cos(alpha * RAD), sA = Math.sin(alpha * RAD);
  const cB = Math.cos(beta * RAD), sB = Math.sin(beta * RAD);
  const cG = Math.cos(gamma * RAD), sG = Math.sin(gamma * RAD);
  const m13 = cA * sG + sA * sB * cG;
  const m23 = sA * sG - cA * sB * cG;
  const m33 = cB * cG;
  return { heading: Math.atan2(-m13, -m23), pitch: Math.asin(Math.max(-1, Math.min(1, -m33))) };
}

/** Transforme la suite de mesures en incréments de cap et en tangage très lissé. Pur. */
export class OrientationFilter {
  constructor() { this.reset(); }
  reset() { this.pitch = null; this.age = 0; this.drove = false; this.pause(); }
  /** Interruption des mesures : on garde le tangage acquis. */
  pause() { this.last = null; this.awaySince = null; }
  /** t en secondes ; moving : la voiture roule. Renvoie l'incrément de cap en radians. */
  update(alpha, beta, gamma, t, moving = false) {
    const d = cameraDirection(alpha, beta, gamma);
    // Téléphone posé à plat (en main, pas encore fixé) : le cap de la caméra n'a pas de sens.
    if (Math.abs(d.pitch) > 60 * RAD) { this.last = null; return 0; }
    const prev = this.last;
    this.last = { heading: d.heading, t };
    if (this.pitch === null) this.pitch = d.pitch;
    if (!prev || t <= prev.t || t - prev.t > 1) return 0;
    const dt = t - prev.t;

    // On cherche l'angle du téléphone par rapport à la voiture, pas à la pesanteur : une côte ou un freinage
    // ne doit pas compter. Avant le départ on suit l'installation ; en roulant c'est quasi figé (moyenne
    // sur ~3 min) ; aux arrêts suivants, recalage lent, car on peut être arrêté dans une pente.
    if (moving && !this.drove) { this.drove = true; if (this.age > 5) this.age = 180; } // déjà posé : on fige
    this.age += dt;
    const tau = Math.min(!this.drove ? 3 : moving ? 180 : 40, 0.2 + this.age);
    this.pitch += (d.pitch - this.pitch) * (1 - Math.exp(-dt / tau));
    // Support réellement déplacé : écart franc pendant plus d'une seconde, on repart de la nouvelle position.
    if (Math.abs(d.pitch - this.pitch) > 12 * RAD) {
      this.awaySince ??= t;
      if (t - this.awaySince > 1) { this.pitch = d.pitch; this.age = 0; this.awaySince = null; }
    } else this.awaySince = null;

    const dYaw = wrap(d.heading - prev.heading);
    // Plus de 200°/s : c'est un recalage de boussole, pas une voiture qui tourne.
    return Math.abs(dYaw) / Math.max(dt, 1 / 60) > 200 * RAD ? 0 : dYaw;
  }
}

/** Position du navigateur -> point attendu par Tracker.fix(). Pur. */
export function toFix(position) {
  const c = position.coords;
  const speed = Number.isFinite(c.speed) && c.speed >= 0 ? c.speed : null;
  const heading = Number.isFinite(c.heading) && c.heading >= 0 ? wrap(c.heading * RAD) : null;
  return { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, speed, heading };
}

export function cameraErrorKind(e) {
  if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') return 'camera-denied';
  if (e?.name === 'NotReadableError' || e?.name === 'AbortError') return 'camera-busy';
  return 'camera-missing';
}

export class Camera {
  constructor(video) { this.video = video; this.stream = null; this.turn = 0; this.seen = 0; this.time = -1; }

  /** simple : demande sans dimensions, pour un nouvel essai quand la première est restée sans réponse. */
  async start({ simple = false } = {}) {
    this.stop();
    const turn = ++this.turn;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: simple ? { facingMode: 'environment' }
        : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    // L'utilisateur a pu quitter pendant la demande de permission : ne pas laisser la caméra allumée.
    if (turn !== this.turn) { stream.getTracks().forEach((t) => t.stop()); return false; }
    this.stream = stream;
    this.video.srcObject = stream;
    this.video.hidden = false;
    // Sans attendre : sur iPhone, play() peut ne jamais répondre. isLive() relance la lecture au besoin.
    this.video.play().catch(() => {});
    this.seen = performance.now();
    this.#watch(turn);
    return true;
  }

  /** Date chaque image reçue : seul moyen sûr de repérer une vidéo figée. */
  #watch(turn) {
    if (!this.video.requestVideoFrameCallback) return;
    const tick = () => {
      if (turn !== this.turn) return;
      this.seen = performance.now();
      this.video.requestVideoFrameCallback(tick);
    };
    this.video.requestVideoFrameCallback(tick);
  }

  /** Une image fraîche est-elle à l'écran ? Faux si la piste est coupée, muette (appel, autre appli) ou figée. */
  isLive(now = performance.now()) {
    const track = this.stream?.getVideoTracks()[0];
    if (!track || track.readyState !== 'live' || track.muted || !this.ready) return false;
    if (!this.video.requestVideoFrameCallback && this.video.currentTime !== this.time) {
      this.time = this.video.currentTime; this.seen = now;
    }
    if (this.video.paused) this.video.play().catch(() => {});
    return now - this.seen < 1500;
  }

  get ready() { return !!this.stream && this.video.videoWidth > 0; }

  stop() {
    this.turn++;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.video.hidden = true;
  }
}

export class Gps {
  constructor() { this.id = null; }
  start(onFix, onError) {
    this.stop();
    const id = navigator.geolocation.watchPosition(
      (p) => { if (this.id === null || this.id === id) onFix(toFix(p)); },
      (e) => onError(e.code === 1 ? 'gps-denied' : e.code === 3 ? 'gps-slow' : 'gps-unavailable'),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    );
    this.id = id;
  }
  stop() { if (this.id !== null) navigator.geolocation.clearWatch(this.id); this.id = null; }
}

export class Orientation {
  constructor() {
    this.filter = new OrientationFilter();
    this.moving = false; // tenu à jour par la navigation
    this.yaw = null;
    this.onEvent = (e) => {
      if (e.alpha === null || e.beta === null || e.gamma === null) return;
      this.yaw = (this.yaw ?? 0) + this.filter.update(e.alpha, e.beta, e.gamma, e.timeStamp / 1000, this.moving);
    };
  }
  /** À appeler directement dans le geste de l'utilisateur : iOS refuse après le moindre await. */
  requestPermission() {
    const D = globalThis.DeviceOrientationEvent;
    if (typeof D?.requestPermission !== 'function') return Promise.resolve(true);
    try { return D.requestPermission().then((r) => r === 'granted', () => false); } catch { return Promise.resolve(false); }
  }
  /** keep : reprise en cours de route, on garde le tangage appris. */
  start({ keep = false } = {}) {
    this.stop();
    if (keep) this.filter.pause(); else { this.filter.reset(); this.moving = false; }
    this.yaw = null;
    addEventListener('deviceorientation', this.onEvent);
  }
  stop() { removeEventListener('deviceorientation', this.onEvent); }
  /** Rotation accumulée depuis le dernier appel, en radians ; null sans mesure (le tracker suit alors la route). */
  takeRotation() { const y = this.yaw; this.yaw = null; return y; }
  get pitch() { return this.filter.pitch ?? 0; }
}

/** Garde l'écran allumé. Le système peut le relâcher (arrière-plan, batterie) : on redemande. */
export class WakeLock {
  constructor() { this.lock = null; this.wanted = false; this.asking = false; this.refusals = 0; }
  get held() { return !!this.lock && !this.lock.released; }
  /** Vraiment impossible : fonction absente, ou deux refus de suite. Une demande en cours n'est pas un refus. */
  get refused() { return !navigator.wakeLock || this.refusals >= 2; }
  async start() {
    this.wanted = true;
    if (this.held || this.asking || document.hidden) return;
    this.asking = true;
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (!this.wanted) lock?.release().catch(() => {});
      else if (lock) {
        this.lock = lock; this.refusals = 0;
        lock.addEventListener('release', () => { if (this.lock === lock) this.lock = null; if (this.wanted) setTimeout(() => this.wanted && this.start(), 1000); });
      }
    } catch {
      // Économie d'énergie, le plus souvent. Un refus parce que la page se cache ne compte pas.
      if (!document.hidden && ++this.refusals < 2) setTimeout(() => { if (this.wanted) this.start(); }, 2000);
    } finally { this.asking = false; }
  }
  stop() { this.wanted = false; this.refusals = 0; const l = this.lock; this.lock = null; l?.release().catch(() => {}); }
}

/** Que faire du premier point GPS ? 'ok', 'wait' ou 'coarse' (position approximative seulement). Pur. waited en s. */
export function judgeFix(accuracy, waited) {
  if (accuracy <= 50 || (accuracy <= 200 && waited >= 12)) return 'ok';
  return accuracy > 200 && waited >= 20 ? 'coarse' : 'wait';
}

/** Complète un point sans cap ni vitesse à partir des précédents (certains téléphones ne les donnent pas). Pur. */
export class CourseFinder {
  constructor() { this.past = []; }
  /** t en secondes. */
  complete(fix, t) {
    this.past = this.past.filter((p) => t - p.t < 5);
    let found = fix;
    if (fix.heading === null) {
      // Le point assez éloigné le plus récent : plus la base est courte, moins le cap retarde en virage.
      for (const old of [...this.past].reverse()) {
        const v = toLocal(old, fix);
        if (Math.hypot(v.x, v.y) > Math.max(12, 1.5 * fix.accuracy)) { found = { ...fix, heading: Math.atan2(v.x, v.y) }; break; }
      }
    }
    if (fix.accuracy <= 50) this.past.push({ t, lat: fix.lat, lon: fix.lon });
    return found;
  }
}
