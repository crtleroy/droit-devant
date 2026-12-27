// Capteurs du téléphone : caméra arrière, GPS, orientation, écran allumé.
import { toLocal } from './geo.js?v=5';
import { devicePose } from './pose.js?v=5';

const RAD = Math.PI / 180;
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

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
  constructor(video) { this.video = video; this.stream = null; this.turn = 0; this.seen = 0; this.time = -1; this.shotAt = null; }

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
    this.shotAt = null;
    const tick = (now, meta) => {
      if (turn !== this.turn) return;
      this.seen = performance.now();
      // Instant de prise de vue, quand le navigateur le donne : c'est lui qu'il faut comparer aux capteurs.
      const age = this.seen - meta?.captureTime;
      this.shotAt = age >= 0 && age < 200 ? meta.captureTime : null;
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

  /** Quand l'image à l'écran a-t-elle été prise ? À défaut de mieux, 50 ms de retard : courant sur téléphone. En ms. */
  shownAt(now = performance.now()) {
    return this.shotAt !== null && now - this.shotAt < 200 ? this.shotAt : now - 50;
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

/** Rotation de l'affichage en degrés : les capteurs, eux, restent dans le repère de l'appareil. */
const screenAngle = () => globalThis.screen?.orientation?.angle ?? globalThis.orientation ?? 0;

export class Orientation {
  /** onPose(pose, t) à chaque mesure ; t en secondes, même horloge que performance.now(). */
  constructor(onPose = () => {}) {
    this.onEvent = (e) => {
      if (e.alpha === null || e.beta === null || e.gamma === null) return;
      onPose(devicePose(e.alpha, e.beta, e.gamma, screenAngle()), e.timeStamp / 1000);
    };
  }
  /** À appeler directement dans le geste de l'utilisateur : iOS refuse après le moindre await. */
  requestPermission() {
    const D = globalThis.DeviceOrientationEvent;
    if (typeof D?.requestPermission !== 'function') return Promise.resolve(true);
    try { return D.requestPermission().then((r) => r === 'granted', () => false); } catch { return Promise.resolve(false); }
  }
  start() { this.stop(); addEventListener('deviceorientation', this.onEvent); }
  stop() { removeEventListener('deviceorientation', this.onEvent); }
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
