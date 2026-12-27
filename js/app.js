// Écrans, HUD, réglages, voix et boucle d'affichage.
import { DEMO_ONLY } from './config.js?v=5';
import { distance as meters, angleDiff } from './geo.js?v=5';
import { parseOsrm, formatDistance, speakDistance, lanePhrase, speakLanes, approachDistance } from './route.js?v=5';
import { Tracker } from './tracker.js?v=5';
import { project, horizonY, focal, vanishingPoint } from './projection.js?v=5';
import { drawOverlay, roadHeading } from './overlay.js?v=5';
import { PoseFuser } from './pose.js?v=5';
import { LaneGuide } from './lanes.js?v=5';
import { VisionLoop, visibleCrop } from './vision-loop.js?v=5';
import { searchPlaces, fetchRoute } from './services.js?v=5';
import { Camera, Gps, Orientation, WakeLock, CourseFinder, cameraErrorKind, judgeFix } from './sensors.js?v=5';
import { ImageStore, shouldCapture, grab } from './collect.js?v=5';

const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ───────────── Logique pure (testée sous Node) ─────────────

export const DEFAULTS = Object.freeze({ voice: true, collect: false, horizon: 0, mount: 0, fov: 66 });

/** Réglages relus du stockage : rien d'inattendu ne doit passer. */
export function cleanSettings(raw) {
  const s = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return s;
  for (const k of ['voice', 'collect']) if (typeof raw[k] === 'boolean') s[k] = raw[k];
  const range = { horizon: [-20, 20], mount: [-20, 20], fov: [50, 85] };
  for (const [k, [lo, hi]] of Object.entries(range)) if (Number.isFinite(raw[k])) s[k] = clamp(raw[k], lo, hi);
  return s;
}

/** Grand côté de la vidéo telle qu'elle est affichée en « cover », partie recadrée comprise. */
export function shownLongSide(width, height, videoW, videoH) {
  const landscape = width >= height;
  const vw = videoW || (landscape ? 16 : 9), vh = videoH || (landscape ? 9 : 16);
  return Math.max(vw, vh) * Math.max(width / vw, height / vh);
}

/** Décide quoi dire et quand : vers 200 m puis vers 40 m, plus tôt si l'on roule vite, une seule fois chacun. */
export class VoicePlanner {
  constructor() { this.last = null; }
  /** pos : position de la manœuvre, pour la reconnaître après un recalcul d'itinéraire. */
  update({ step, distance, speed, pos }) {
    const l = this.last;
    const same = l && l.kind === step.kind && meters(l.pos, pos) < 25 && Math.abs(l.angle - (step.angle ?? 0)) < 0.6;
    if (!same) this.last = { kind: step.kind, angle: step.angle ?? 0, pos, said: 0 };
    const me = this.last;
    const lanes = speakLanes(step.lanes); // il faut le temps de changer de voie : on prévient plus tôt
    const far = Math.max(clamp(speed * 14, 200, 600), lanes ? approachDistance(speed) : 0), near = clamp(speed * 4, 40, 150);
    if (distance <= near) {
      if (me.said >= 2) return null;
      me.said = 2;
      return step.kind === 'arrive' ? null : step.voice; // l'arrivée est annoncée une fois sur place
    }
    if (distance <= far && distance > near * 1.6 && me.said < 1) {
      me.said = 1;
      return `Dans ${speakDistance(distance)}, ${step.voice.charAt(0).toLowerCase()}${step.voice.slice(1)}${lanes ? `. ${lanes.charAt(0).toUpperCase()}${lanes.slice(1)}` : ''}`;
    }
    return null;
  }
}

/** Écart entre le cap et l'itinéraire, en radians ; null si on ne peut pas savoir (trop lent, cap inconnu). */
export function headingGap(tracker, fix) {
  if (fix.heading === null || !((fix.speed ?? tracker.speed) > 3)) return null;
  return Math.abs(angleDiff(fix.heading, tracker.route.pointAt(tracker.s).heading));
}

/** La voiture tourne-t-elle le dos à l'itinéraire ? null si on ne peut pas savoir. */
export function facingAway(tracker, fix) {
  const gap = headingGap(tracker, fix);
  return gap === null ? null : gap > 1.75;
}

/**
 * Suivi d'un demi-tour demandé. Pur. Renvoie 'keep' (pas encore fait, ou en train de tourner), 'done' (dans le
 * bon sens) ou 'left' (parti dans une rue de côté : il faut un autre trajet).
 */
export class UturnWatch {
  constructor() { this.sideways = 0; }
  update(gap) {
    if (gap === null) return 'keep'; // un arrêt au feu ne prouve rien
    if (gap > 1.75) { this.sideways = 0; return 'keep'; }
    if (gap < 1) return 'done';
    return ++this.sideways >= 5 ? 'left' : 'keep';
  }
}

/** Espace les recalculs : 10 s, puis 20, 40, 60 s tant que le service échoue ou redonne un demi-tour. Temps en s. */
export class RerouteGate {
  constructor(t = 0, delay = 10) { this.asked = t; this.delay = delay; }
  ready(t) { return t - this.asked >= this.delay; }
  ask(t) { this.asked = t; }
  /** Sans réseau, rien n'atteint le service : inutile d'espacer, on veut reprendre dès qu'il revient. */
  result(good, network = false) { this.delay = good || network ? 10 : Math.min(60, Math.max(10, this.delay * 2)); }
}

/**
 * Ce qu'on a le droit d'affirmer, dans l'ordre de priorité. Pur.
 * lost : la voiture n'est plus sur l'itinéraire ; failed : null, 'network' ou 'service' ; silence : s sans GPS.
 */
export function guidanceState({ arrived, uturn, back, lost, failed, silence }) {
  if (arrived) return 'arrived';
  if (silence > 10) return 'blind';      // on ne sait plus où l'on est : aucune consigne
  if (uturn) return 'uturn';
  if (lost && back) return 'back';       // demi-tour fait, on rejoint le départ du trajet
  if (lost) return failed === 'network' ? 'offline' : failed ? 'down' : 'recalc';
  return silence > 4 ? 'estimated' : 'ok';
}

/**
 * Branches d'un carrefour telles qu'on les montre dans le panneau. Pur. Une bretelle ne s'écarte que de quelques degrés :
 * dessinée telle quelle, elle passerait pour « tout droit ». On l'écarte donc sur le panneau, jamais au sol.
 */
export function signBranches({ kind, angle = 0, branches = [], out = null }) {
  if (kind !== 'fork' && kind !== 'turn') return { angle, ghosts: [] };
  const fork = kind === 'fork';
  const shown = fork && angle ? Math.sign(angle) * Math.max(0.65, Math.abs(angle)) : angle;
  const mine = out ?? angle;
  const gap = fork ? 0.6 : 0.5;
  let ghosts = branches.map((b) => (b < mine ? Math.min(b, shown - gap) : Math.max(b, shown + gap)));
  if (fork && !branches.length && angle) ghosts = [shown - Math.sign(angle) * 0.8]; // il y a forcément une autre branche
  return { angle: shown, ghosts: ghosts.filter((g) => Math.abs(g) < 2.7) };
}

/** Dessin de la flèche : tige qui monte (d'où l'on vient) puis branche dans la direction à prendre. */
export function arrowShape(kind, angle = 0, ghosts = []) {
  if (kind === 'straight') return arrowShape('turn', 0);
  if (kind === 'uturn') return arrowShape('turn', -Math.PI);
  if (kind === 'recalc') return { thin: 'M82 50A32 32 0 1 1 70 25', shaft: '', head: 'M60 8L88 24L62 42Z', box: '0 0 100 100' };
  if (kind === 'offline') return { thin: 'M14 40Q50 8 86 40M29 57Q50 39 71 57M50 76V77M18 14L84 88', shaft: '', head: '', box: '0 0 100 100' };
  if (kind === 'nogps') return { thin: 'M50 90C28 62 22 52 22 38A28 28 0 0 1 78 38C78 52 72 62 50 90ZM14 12L88 88', shaft: '', head: '', box: '0 0 100 100' };
  if (kind === 'arrive') return { shaft: 'M28 94V10', head: 'M28 12H82L70 31L82 50H28Z', box: '5 2 100 100' };
  const dir = [Math.sin(angle), -Math.cos(angle)];
  const headAt = ([x, y], [dx, dy], len = 30, half = 23) => {
    const p = [[x + dx * len, y + dy * len], [x - dy * half, y + dx * half], [x + dy * half, y - dx * half]];
    return { pts: p, d: `M${p.map((q) => q.map((v) => v.toFixed(1)).join(' ')).join('L')}Z` };
  };
  const box = (pts) => {
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const size = Math.max(x1 - x0, y1 - y0) + 8;
    return [(x0 + x1 - size) / 2, (y0 + y1 - size) / 2, size, size].map((v) => v.toFixed(1)).join(' ');
  };
  if (kind === 'roundabout') {
    const c = [50, 50], r = 19;
    const a = [c[0] + dir[0] * r, c[1] + dir[1] * r], b = [c[0] + dir[0] * 34, c[1] + dir[1] * 34];
    const h = headAt(b, dir, 24, 19);
    return {
      shaft: `M50 100V69M${a.map((v) => v.toFixed(1)).join(' ')}L${b.map((v) => v.toFixed(1)).join(' ')}`,
      ring: { cx: 50, cy: 50, r }, head: h.d, box: box([[42, 100], [24, 40], [76, 40], ...h.pts]),
    };
  }
  if (Math.abs(angle) > 2.6) { // demi-tour, par la gauche en France sauf indication contraire
    const s = angle > 0 ? 1 : -1;
    const x0 = 50 - 20 * s, x1 = 50 + 20 * s;
    const h = headAt([x1, 58], [0, 1]);
    return { shaft: `M${x0} 94V38A20 20 0 0 ${s > 0 ? 1 : 0} ${x1} 38V59`, head: h.d, box: box([[x0, 94], [x0, 10], ...h.pts]) };
  }
  const straight = Math.abs(angle) < 0.15;
  const pivot = [50, straight ? 60 : 50];
  const tip = [pivot[0] + dir[0] * 28, pivot[1] + dir[1] * 28];
  const h = headAt(tip, dir);
  const ends = ghosts.map((g) => [pivot[0] + Math.sin(g) * 42, pivot[1] - Math.cos(g) * 42]);
  return {
    shaft: `M50 94V${pivot[1]}L${tip.map((v) => v.toFixed(1)).join(' ')}`,
    head: h.d, box: box([[42, 94], [58, 94], ...h.pts, ...ends]),
    ...(ends.length ? { ghost: ends.map((e) => `M${pivot.join(' ')}L${e.map((v) => v.toFixed(1)).join(' ')}`).join('') } : {}),
  };
}

const LANE_ANGLES = { uturn: -Math.PI, 'sharp left': -2.2, left: -Math.PI / 2, 'slight left': -0.65, straight: 0, 'slight right': 0.65, right: Math.PI / 2, 'sharp right': 2.2 };

/** Flèches peintes d'une voie : [{angle, main}] ; main = celle qui mène à la bonne branche. Pur. */
export function laneArrows(lane, stepAngle) {
  const angles = lane.indications.map((i) => LANE_ANGLES[i]).filter((a) => a !== undefined);
  if (!angles.length) angles.push(lane.valid && Math.abs(stepAngle) > 0.05 ? Math.sign(stepAngle) * clamp(Math.abs(stepAngle), 0.65, 1.6) : 0);
  const best = angles.reduce((a, b) => (Math.abs(angleDiff(b, stepAngle)) < Math.abs(angleDiff(a, stepAngle)) ? b : a));
  return angles.map((angle) => ({ angle, main: lane.valid && angle === best })).sort((a, b) => a.main - b.main);
}

/** Chaque blocage a un titre court et une chose à faire. */
export function describeError(kind, { ios = false } = {}) {
  const allow = (what) => `Touchez l'icône à gauche de l'adresse du site, autorisez ${what}, puis touchez Réessayer.`;
  const all = {
    insecure: ['Cette adresse n\'est pas sécurisée', 'La caméra et la position ne marchent que sur une adresse qui commence par https://. Rouvrez le site avec cette adresse.'],
    'camera-denied': ['La caméra est bloquée', allow('la caméra')],
    'camera-missing': ['Aucune caméra trouvée', 'Utilisez un téléphone avec une caméra à l\'arrière, ou continuez sans l\'image de la route.'],
    'camera-busy': ['La caméra est déjà utilisée', 'Fermez les autres applications qui filment, puis touchez Réessayer.'],
    'gps-denied': ['La position est bloquée', allow('la position') + (ios
      ? ' Sinon, ouvrez Réglages, Confidentialité, Service de localisation.'
      : ' Vérifiez aussi que la localisation du téléphone est allumée.')],
    'gps-unavailable': ['Position introuvable', 'Allumez la localisation du téléphone, placez-vous à ciel ouvert, puis touchez Réessayer.'],
    'gps-coarse': ['Position trop vague', ios
      ? 'Ouvrez Réglages, Confidentialité et sécurité, Service de localisation, puis votre navigateur (Safari, Chrome). Allumez « Position exacte », revenez ici et touchez Réessayer.'
      : 'Ouvrez Paramètres, Applications, votre navigateur (Chrome), Autorisations, Position. Allumez « Utiliser la position exacte », revenez ici et touchez Réessayer.'],
    network: ['Pas de connexion internet', 'Il faut du réseau pour calculer le trajet. Vérifiez vos données mobiles, puis touchez Réessayer.'],
    busy: ['Le service d\'itinéraire ne répond pas', 'Attendez une minute, puis touchez Réessayer.'],
    noroute: ['Aucune route jusqu\'à cet endroit', 'Choisissez une adresse accessible en voiture, par exemple une rue proche.'],
  };
  const [title, help] = all[kind] ?? ['Le démarrage a échoué', 'Touchez Réessayer.'];
  return {
    title, help,
    retry: !['insecure', 'noroute'].includes(kind),
    noCamera: kind.startsWith('camera-'),
    wait: kind.startsWith('camera') ? 'camera' : kind.startsWith('gps') ? 'gps' : kind === 'insecure' ? null : 'route',
  };
}

/** Ici, les marquages vus peuvent être ceux d'une autre rue : virage franc, ou carrefour où l'on tourne. Pur. */
export function roadTurns(route, s) {
  if (Math.abs(angleDiff(route.pointAt(s + 10).heading, route.pointAt(s - 6).heading)) > 0.2) return true;
  return route.steps.some((k) => k.kind !== 'arrive' && s > k.s - 25 && s < k.s + 15 && (k.kind === 'roundabout' || Math.abs(k.angle) > 0.35));
}

// ───────────── Application ─────────────

const $ = (id) => document.getElementById(id);
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

function boot() {
  const canvas = $('scene'), ctx = canvas.getContext('2d');
  const camera = new Camera($('video')), gps = new Gps(), wake = new WakeLock();
  const store = new ImageStore();
  const fuser = new PoseFuser();
  const orientation = new Orientation((pose, t) => fuser.sensors(pose, t));
  let mask = null;                // dernière chaussée visible {canvas, w, cam, at}
  const vision = new VisionLoop({
    onView(view, mark, t) {
      const taken = fuser.vision(view, mark, t);
      if (taken) { guide.view(view, t); if (view.ahead) lead = { distance: view.ahead.distance, t, shown: lead?.shown ?? view.ahead.distance }; }
      if (taken) mask = view.mask ? keepMask(view.mask, mark, t) : null;
    },
  });
  const guide = new LaneGuide(); // la voiture est-elle dans une voie qui mène à la prochaine manœuvre ?
  let lead = null;                // véhicule qui précède {distance, t, shown}
  let unsureStep = null;          // dernière fourche approchée sans que la bonne voie soit confirmée
  let lateStep = null;            // manœuvre abandonnée : trop tard pour se rabattre
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  let mode = 'loading';           // loading, home, demo, start, nav, calib
  let session = 0;                // change à chaque départ ou sortie : périme les réponses en retard
  let sim = null, tracker = null, planner = new VoicePlanner();
  let paused = false, arrived = false;
  let dest = null, near = null;   // destination choisie, dernière position connue (en mémoire seulement)
  let withoutCamera = false, orientationOk = false;
  let travelled = 0, lastCapture = null;
  let lastFix = null, lastFixAt = 0, resync = false;
  let rerouting = false, gate = new RerouteGate(), failed = null;
  let course = new CourseFinder();
  let uturn = false, turnWatch = new UturnWatch(), backUntil = 0, state = 'ok', stateAt = 0, stateSaid = false, uturnSaid = -Infinity, prefix = '';
  let wasMoving = false;          // au dernier point GPS
  let gpsTimer = 0, sleepWarned = false;
  let camRetry = 0, camDelay = 3000, camStarting = false;
  let calibBack = 'home', camLostAt = 0;
  let note = null;                // message passager {text, until}
  let suspended = false, quitAsk = 0;

  // — Réglages mémorisés —
  let settings = { ...DEFAULTS };
  try { settings = cleanSettings(JSON.parse(localStorage.getItem('droit-devant'))); } catch { /* stockage interdit */ }
  const save = () => { try { localStorage.setItem('droit-devant', JSON.stringify(settings)); } catch { /* idem */ } };

  // — Voix —
  const speech = globalThis.speechSynthesis;
  let sayTimer = 0;
  function say(text, volume = 1) {
    if (!speech || !settings.voice) return;
    clearTimeout(sayTimer);
    try {
      // Certains navigateurs avalent une phrase lancée juste après cancel() : on laisse passer un instant.
      if (speech.speaking || speech.pending) { speech.cancel(); sayTimer = setTimeout(() => utter(text, volume), 120); } else utter(text, volume);
    } catch { /* pas de voix sur cet appareil */ }
  }
  function utter(text, volume) {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'fr-FR'; u.volume = volume;
      const voice = speech.getVoices().find((v) => /^fr[-_]FR/i.test(v.lang)) ?? speech.getVoices().find((v) => /^fr/i.test(v.lang));
      if (voice) u.voice = voice;
      speech.speak(u);
    } catch { /* pas de voix sur cet appareil */ }
  }
  const hush = () => { clearTimeout(sayTimer); try { speech?.cancel(); } catch { /* rien à couper */ } };

  function show(name) {
    mode = name;
    document.body.dataset.screen = name;
    $('home').hidden = name !== 'home';
    $('nav').hidden = name !== 'nav' && name !== 'demo';
    $('start').hidden = name !== 'start';
    $('calib').hidden = name !== 'calib';
    $('demo-controls').hidden = name !== 'demo';
    $('quit').hidden = DEMO_ONLY;
    document.body.classList.toggle('no-camera', name === 'nav' && withoutCamera);
    camLostAt = 0;
  }
  const notify = (text, seconds = 6) => { note = { text, until: performance.now() + seconds * 1000 }; };

  function release() { clearInterval(gpsTimer); camera.stop(); gps.stop(); orientation.stop(); vision.reset(); mask = lead = null; wake.stop(); }

  // — Démo : même chaîne que le réel, capteurs simulés —
  function newDemo() {
    sim.reset();
    tracker = new Tracker(parseOsrm(sim.osrm));
    planner = new VoicePlanner();
    arrived = false; paused = false; uturn = false; state = 'ok'; prefix = ''; travelled = 0; lastCapture = null; note = null;
    setText($('pause'), 'Pause');
    $('pause').hidden = false;
    $('finish').hidden = true;
    lastHud = 0;
  }
  function goHome() {
    session++; uturn = false; askQuit(false);
    release(); hush();
    withoutCamera = false; note = null;
    show('home');
  }
  /** La ville simulée est lourde : elle n'est chargée que si l'on demande la démo. */
  async function startDemo() {
    const me = ++session;
    wake.start();
    say('C\'est parti. Suivez le tracé.');
    try { sim ??= new (await import('./sim.js?v=5')).Sim(); } catch {
      if (me === session) { show('home'); setText($('search-msg'), 'La démo n\'a pas pu se charger. Vérifiez votre connexion.'); }
      return;
    }
    if (me !== session) return;
    newDemo();
    show('demo');
  }
  function stepDemo(dt) {
    for (let left = dt; left > 1e-6; left -= 1 / 30) {
      const h = Math.min(left, 1 / 30);
      sim.step(h);
      tracker.rotate(sim.takeRotation());
      tracker.predict(h);
      const fix = sim.takeFix();
      if (fix) { tracker.fix(fix); lastFix = fix; }
    }
  }

  // — Démarrage réel —
  function setWait(id, state, text) {
    const li = $(`w-${id}`);
    li.dataset.state = state;
    setText(li.querySelector('span'), text);
  }
  function fail(kind) {
    release();
    const e = describeError(kind, { ios: isIos });
    show('start');
    $('start').classList.add('failed');
    setText($('start-title'), e.title);
    setText($('start-help'), e.help);
    for (const id of ['camera', 'gps', 'route']) $(`w-${id}`).dataset.state = 'none'; // seul le blocage reste affiché
    if (e.wait) setWait(e.wait, 'error', 'À débloquer');
    $('retry').hidden = !e.retry;
    $('ask-camera').hidden = true;
    $('nocam').hidden = !(e.noCamera && dest);
    setText($('cancel'), 'Retour');
    $('start-title').focus({ preventScroll: true });
  }

  /** Capteur de mouvement, première question posée car iOS l'exige dans le toucher. Ne bloque jamais la suite. */
  function askMotion(me) {
    fuser.reset();
    orientation.start();
    if (orientationOk) return Promise.resolve();
    const asked = orientation.requestPermission().then((ok) => {
      orientationOk = ok;
      if (me !== session) return;
      if (ok) orientation.start(); // iOS n'envoie rien aux écouteurs posés avant l'accord
      else notify('Capteur de mouvement refusé : le tracé sera moins précis dans les virages.', 8);
    });
    return Promise.race([asked, new Promise((ok) => setTimeout(ok, 12000))]);
  }
  /**
   * Caméra : si le téléphone ne répond pas, on propose un bouton, car une demande faite dans un toucher
   * passe mieux sur iPhone. La promesse n'aboutit qu'avec une vraie caméra ou un vrai refus.
   */
  function askCamera(me) {
    return new Promise((ok, ko) => {
      let stuck = 0;
      const attempt = (simple) => {
        $('ask-camera').hidden = true;
        setWait('camera', 'wait', 'Touchez « Autoriser » si on vous le demande');
        clearTimeout(stuck);
        stuck = setTimeout(() => {
          if (me !== session || mode !== 'start') return;
          setWait('camera', 'error', 'Le téléphone n\'a pas répondu');
          setText($('start-help'), isIos
            ? 'Touchez « Autoriser la caméra ». Si rien ne s\'affiche, ouvrez cette page dans Safari et non dans une autre application.'
            : 'Touchez « Autoriser la caméra ». Si rien ne s\'affiche, ouvrez cette page dans Chrome.');
          $('ask-camera').hidden = false;
          $('nocam').hidden = !dest;
        }, 6000);
        camera.start({ simple }).then((ready) => {
          if (!ready || me !== session) return; // remplacée par un essai plus récent
          clearTimeout(stuck);
          $('ask-camera').hidden = $('nocam').hidden = true;
          setWait('camera', 'ok', 'Prête');
          ok();
        }, (e) => {
          clearTimeout(stuck);
          ko(Object.assign(new Error('camera'), { kind: cameraErrorKind(e) }));
        });
      };
      $('ask-camera').onclick = () => attempt(true);
      attempt(false);
    });
  }

  /** Doit être appelé directement par un toucher : rien d'asynchrone avant les demandes de permission. */
  function startNav({ noCamera = false } = {}) {
    const me = ++session;
    withoutCamera = noCamera;
    show('start');
    $('start').classList.remove('failed');
    setText($('start-title'), 'On prépare la route');
    setText($('start-dest'), `Vers ${dest.label}`);
    setText($('start-help'), 'Si le téléphone demande une autorisation, touchez Autoriser.');
    $('retry').hidden = $('nocam').hidden = $('ask-camera').hidden = true;
    setText($('cancel'), 'Annuler');
    setWait('camera', noCamera ? 'ok' : 'wait', noCamera ? 'Sans image' : 'On allume la caméra');
    setWait('gps', 'idle', 'Ensuite');
    setWait('route', 'idle', 'Ensuite');
    if (!isSecureContext || !navigator.geolocation || (!noCamera && !navigator.mediaDevices?.getUserMedia)) { fail('insecure'); return; }

    // Une seule question à la fois : sur iPhone, des demandes simultanées se bloquent entre elles sans rien afficher.
    const motion = askMotion(me);
    say(' ', 0); // débloque la voix sur iPhone
    wake.start();
    const cam = motion.then(() => (me !== session || noCamera ? undefined : askCamera(me)));
    let began = performance.now();
    const seconds = () => (performance.now() - began) / 1000;
    course = new CourseFinder(); lastFix = null;
    const first = new Promise((ok, ko) => {
      const refuse = (kind) => ko(Object.assign(new Error(kind), { kind }));
      let failing = null; // début d'une panne GPS passagère
      const judge = () => {
        if (me !== session || mode !== 'start') { clearInterval(gpsTimer); return; }
        const verdict = lastFix ? judgeFix(lastFix.accuracy, seconds()) : 'none';
        if (verdict === 'ok') { clearInterval(gpsTimer); setWait('gps', 'ok', 'Trouvée'); ok(lastFix); }
        else if (verdict === 'coarse') refuse('gps-coarse');
        else if (verdict === 'none' && ((failing !== null && seconds() - failing >= 15) || seconds() > 60)) refuse('gps-unavailable');
      };
      const listen = () => {
      if (me !== session) return;
      began = performance.now();
      setWait('gps', 'wait', 'On cherche où vous êtes');
      clearInterval(gpsTimer);
      gpsTimer = setInterval(judge, 1000);
      gps.start((raw) => {
        if (me !== session) return;
        if (mode !== 'start') { onFix(raw); return; }
        lastFix = near = course.complete(raw, performance.now() / 1000); lastFixAt = performance.now();
        failing = null;
        if (judgeFix(raw.accuracy, seconds()) === 'wait') setWait('gps', 'wait', raw.accuracy > 200 ? 'Position très vague, on attend mieux.' : 'Signal faible, on affine. Restez à ciel ouvert.');
        judge();
      }, (kind) => {
        if (me !== session) return;
        if (kind === 'gps-denied') { if (mode === 'start') refuse(kind); else notify('La position est bloquée. Autorisez-la dans le navigateur.', 15); return; }
        failing ??= seconds();
        if (mode === 'start' && !lastFix) setWait('gps', 'wait', 'Toujours rien. Placez-vous à ciel ouvert.');
      });
      };
      cam.then(listen, () => {}); // un refus de caméra est traité plus bas
    });
    const route = first.then(async (fix) => {
      if (me !== session) return null;
      setWait('route', 'wait', 'On calcule le trajet');
      const r = readRoute(await fetchRoute(fix, dest));
      if (me === session) setWait('route', 'ok', `${formatDistance(r.length)} à parcourir`);
      return r;
    });
    Promise.all([route, cam]).then(([r]) => {
      if (me !== session) return;
      tracker = new Tracker(r);
      tracker.fix(lastFix);
      planner = new VoicePlanner();
      arrived = resync = false; travelled = 0; lastCapture = null;
      rerouting = false; failed = null; prefix = ''; wasMoving = false;
      gate = new RerouteGate(performance.now() / 1000, 3); // départ à l'envers : on revérifie vite
      state = 'ok'; uturnSaid = -Infinity; sleepWarned = false; camDelay = 3000;
      uturn = false; backUntil = 0; // un seul point ne suffit pas à demander un demi-tour
      lastFixAt = performance.now();
      $('finish').hidden = true;
      lastHud = 0;
      show('nav');
      say('C\'est parti. Suivez le tracé.');
    }).catch((e) => {
      if (me !== session) return;
      session++;
      fail(e.kind ?? 'unknown');
    });
  }
  function readRoute(json) {
    try {
      const r = parseOsrm(json);
      if (r && r.length > 0) return r;
    } catch { /* réponse inutilisable : même conclusion */ }
    throw Object.assign(new Error('noroute'), { kind: 'noroute' });
  }

  function onFix(raw) {
    const fix = course.complete(raw, performance.now() / 1000);
    if (fix.accuracy > 100) return; // un point aussi vague n'est pas un signal : on laisse courir l'alerte
    lastFixAt = performance.now();
    lastFix = near = fix;
    // Retour d'arrière-plan : la voiture a pu avancer beaucoup, on se resitue sur tout l'itinéraire.
    if (resync) { resync = false; tracker = new Tracker(tracker.route); }
    tracker.fix(fix);
    lastFix = { ...fix, heading: tracker.course }; // seul un cap confirmé par le déplacement sert de preuve
    wasMoving = (fix.speed ?? tracker.speed) > 2;
    const gap = headingGap(tracker, lastFix), now = performance.now();
    if (uturn) {
      const verdict = turnWatch.update(gap);
      if (verdict !== 'keep') { uturn = false; gate.result(true); }
      if (verdict === 'done') {
        backUntil = now + 20000;
        // De nouveau sur le tracé et dans le bon sens : on repart sans le doute accumulé pendant la manœuvre.
        if (tracker.gap < 35) { tracker = new Tracker(tracker.route).adopt(tracker); tracker.fix(lastFix); }
      }
    } else if (backUntil && ((gap !== null && gap > 1) || !isLost())) backUntil = 0;
    if (isLost() || uturn) reroute();
    else if (failed) { failed = null; gate.result(true); prefix = 'Vous êtes de retour sur le trajet. '; }
  }
  function startUturn(on) { if (on && !uturn) turnWatch = new UturnWatch(); uturn = on; }
  const isLost = () => tracker.offRoute || tracker.doubt;

  /** Nouvel itinéraire, au plus toutes les 10 s. */
  async function reroute() {
    if (rerouting || arrived || !gate.ready(performance.now() / 1000)) return;
    rerouting = true; gate.ask(performance.now() / 1000);
    const me = session, before = uturn;
    try {
      if (navigator.onLine === false) throw Object.assign(new Error('hors ligne'), { kind: 'network' });
      const r = readRoute(await fetchRoute(lastFix, dest));
      if (me !== session) return;
      const silent = !!backUntil;
      tracker = new Tracker(r).adopt(tracker);
      tracker.fix(lastFix);
      startUturn(facingAway(tracker, lastFix) ?? before);
      backUntil = 0;
      gate.result(!uturn);
      failed = null;
      if (!uturn && !silent) { notify('Nouvel itinéraire', 4); prefix = 'Nouvel itinéraire. '; }
    } catch (e) {
      if (me !== session) return;
      failed = e.kind === 'network' ? 'network' : 'service';
      gate.result(false, failed === 'network');
      // Sur le bon tracé mais à contresens : le demi-tour est certain même sans nouveau calcul.
      if (tracker.wrongWay && tracker.gap < 25) startUturn(true);
    } finally { if (me === session) rerouting = false; }
  }
  addEventListener('online', () => { if (mode === 'nav' && failed === 'network') { gate.delay = 0; reroute(); } });

  function arrive() {
    arrived = true;
    const side = tracker.route.steps.at(-1)?.side;
    say(`Vous êtes arrivé${side ? `, c'est ${side.replace('à ', 'sur votre ')}` : ''}.`);
    if (mode === 'demo') $('pause').hidden = true; else $('finish').hidden = false;
  }

  // — Image —
  let W = 0, H = 0, quality = 2, slow = 0;
  function resize() {
    // En navigation la vidéo chauffe déjà le téléphone : tracé un peu moins fin.
    const dpr = Math.min(devicePixelRatio || 1, quality, mode === 'demo' ? 2 : 1.5);
    const w = innerWidth, h = innerHeight;
    if (w === W && h === H && canvas.width === Math.round(w * dpr)) return;
    W = w; H = h;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  /** Simulation trop lente sur ce téléphone : on préfère la fluidité à la finesse. */
  function watchSpeed(ms) {
    slow = ms > 26 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 45 && quality > 1) { quality -= 0.5; slow = 0; }
  }
  /** Caméra de référence, sans rotation : optique et hauteur. */
  function lens() {
    const real = mode === 'nav' || mode === 'calib';
    const v = $('video');
    const cam = { x: 0, y: 0, h: 1.3, yaw: 0, pitch: -1.5 * RAD, roll: 0, cx: W / 2, cy: H / 2 };
    cam.f = focal(shownLongSide(W, H, real && v.videoWidth, real && v.videoHeight), real ? settings.fov : DEFAULTS.fov);
    return cam;
  }
  /** Instant de prise de vue de l'image affichée, en s, sur l'horloge des capteurs. */
  const shotTime = (now) => camera.shownAt(now) / 1000 + fuser.shift;
  /** Caméra et confiance au moment où l'image affichée a été prise. */
  function look(now) {
    const heading = roadNow();
    // Sans image, rien à épouser : vue fixe, téléphone supposé dans l'axe.
    if (document.body.classList.contains('no-camera')) return { cam: { ...lens(), yaw: heading }, pose: undefined, heading };
    const { route, s } = tracker;
    fuser.offset = { pitch: settings.horizon * RAD, yaw: settings.mount * RAD };
    fuser.road({ heading, moving: tracker.speed > 1, turning: roadTurns(route, s) }, now / 1000);
    const pose = fuser.current(shotTime(now));
    const cam = { ...lens(), pitch: pose.pitch, roll: pose.roll, yaw: heading + pose.yawToRoad };
    return { cam, pose, heading };
  }
  /** Direction de la route où l'on roule. Sortie manquée : la voiture va tout droit, l'itinéraire non. */
  function roadNow() {
    const { route, s } = tracker;
    return roadHeading(route, lateStep && route.steps.includes(lateStep) ? Math.min(s, lateStep.s - 20) : s);
  }
  /** Voie, véhicule de devant, branche en attente : ce qui limite la ligne. */
  function limits(now, dt) {
    const t = now / 1000, step = tracker.route.steps.find((k) => k.s >= tracker.s && k.kind !== 'arrive') ?? null;
    if (lateStep && (!tracker.route.steps.includes(lateStep) || (tracker.s > lateStep.s && !tracker.pending) || (step === lateStep && guide.out.state === 'good'))) lateStep = null;
    // Sans image, aucune voie ne sera jamais confirmée : le tracé n'est alors qu'un schéma, montré en entier.
    const out = document.body.classList.contains('no-camera') ? { state: 'free', side: 0, fast: false } : guide.update({ step, distance: step ? step.s - tracker.s : Infinity, speed: tracker.speed }, t);
    if (out.state === 'late') lateStep = step;
    if (step && out.fast) unsureStep = out.state === 'good' ? null : step;
    if (lead && t - lead.t > 0.8) lead = null;
    if (lead) lead.shown += (lead.distance - lead.shown) * Math.min(1, dt * 6);
    const pending = tracker.pending, unsure = !!pending && pending === unsureStep;
    return { guide: lateStep && out.state === 'free' ? { state: 'late', side: 0, fast: true, unsure } : { ...out, unsure }, ahead: lead?.shown ?? null, pending: !!pending };
  }
  /** Envoie au besoin l'image affichée à l'analyse, avec la pose qu'avait le téléphone quand elle a été prise. */
  let restarts = 0;
  function watchRoad(now) {
    const v = $('video');
    if (!camera.ready || document.body.classList.contains('no-camera')) return;
    if (fuser.restarts !== restarts) { restarts = fuser.restarts; vision.stop(); } // l'analyse suivait une fausse piste
    vision.tick(now, v, () => {
      const crop = visibleCrop(W, H, v.videoWidth, v.videoHeight), k = crop.w / W;
      const mark = fuser.mark(shotTime(now), { f: lens().f * k, cx: crop.w / 2, cy: crop.h / 2 });
      return { crop, mark, prior: fuser.prior(mark) };
    }, tracker.speed < 1);
  }
  function keepMask({ data, width, height }, mark, t) {
    const canvas = mask?.canvas ?? document.createElement('canvas');
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const g = canvas.getContext('2d'), img = g.createImageData(width, height);
    for (let i = 0; i < data.length; i++) img.data[4 * i + 3] = data[i];
    g.putImageData(img, 0, 0);
    // Point de fuite et roulis au moment de la prise de vue : ils servent à recaler le masque sur l'image affichée.
    const p = fuser.expected(mark), k = W / (2 * mark.cx);
    return { canvas, scale: W / width, x: p.vanishX * k, y: p.horizonY * k, roll: p.roll, t };
  }
  function maskFor(cam, now) {
    if (!mask || now / 1000 - mask.t > 0.5) return null;
    const v = vanishingPoint(cam, cam.yaw - roadNow()), a = cam.roll - mask.roll;
    const c = Math.cos(a), q = Math.sin(a), k = mask.scale;
    return { canvas: mask.canvas, matrix: [c * k, q * k, -q * k, c * k, v.x - c * mask.x + q * mask.y, v.y - q * mask.x - c * mask.y] };
  }

  function drawDemo(time) {
    const cam = lens();
    ctx.save();
    sim.draw(ctx, { ...cam, x: sim.pose.x, y: sim.pose.y, yaw: sim.pose.yaw }, W, H);
    ctx.restore();
    // Image prise ici, avant le tracé : la collecte ne doit contenir que la rue.
    collect(canvas, sim.pose.speed);
    paintRoute({ ...cam, yaw: tracker.heading }, time);
  }
  function paintRoute(cam, time, extra) {
    ctx.save();
    drawOverlay(ctx, { cam, tracker, laneOffset: 1.9, width: W, height: H, time, accuracy: lastFix?.accuracy, top: bannerBottom, tools: toolsBox, ...extra });
    ctx.restore();
  }
  function collect(source, speed) {
    if (!shouldCapture({ enabled: settings.collect, travelled, lastAt: lastCapture, speed })) return;
    lastCapture = travelled;
    grab(source).then((blob) => blob && store.add(blob, { source: mode === 'demo' ? 'demo' : 'route' })).catch(() => {});
  }
  function drawCalib(now) {
    const raw = fuser.raw(shotTime(now));
    const cam = { ...lens(), yaw: settings.mount * RAD, pitch: clamp(raw.pitch + settings.horizon * RAD, -1, 1), roll: raw.roll };
    const line = (x) => {
      const a = project(cam, x, 3.5, 0), b = project(cam, x, 90, 0);
      if (a && b) { ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
    };
    ctx.lineCap = 'round';
    if ($('c-more').open) for (const [color, width] of [['rgba(13,23,38,.6)', 8], ['#fff', 4]]) {
      ctx.strokeStyle = color; ctx.lineWidth = width; line(-1.75); line(1.75);
    }
    const x = W > H ? W * 0.3 : W / 2, y = horizonY(cam, x);
    for (const [color, width] of [['rgba(13,23,38,.6)', 8], ['#ffc61a', 4]]) {
      ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.beginPath(); ctx.moveTo(0, horizonY(cam, 0)); ctx.lineTo(W, horizonY(cam, W)); ctx.stroke();
    }
    // Poignée : on voit d'emblée que la ligne se déplace, et dans quel sens.
    ctx.fillStyle = '#ffc61a'; ctx.beginPath(); ctx.arc(x, y, 28, 0, 7); ctx.fill();
    ctx.fillStyle = '#0d1726'; ctx.beginPath();
    for (const d of [-1, 1]) { ctx.moveTo(x, y + d * 18); ctx.lineTo(x - 9, y + d * 6); ctx.lineTo(x + 9, y + d * 6); ctx.closePath(); }
    ctx.fill();
  }
  /** Jamais d'image figée sous le tracé : on la cache, on le dit, et on relance la caméra. */
  function watchCamera(now) {
    if (withoutCamera) return;
    if (camera.isLive(now)) {
      if (camLostAt) { camLostAt = 0; camDelay = 3000; document.body.classList.remove('no-camera'); }
      return;
    }
    if (!camLostAt) { camLostAt = now; camRetry = now + camDelay; }
    document.body.classList.add('no-camera');
    if (camStarting || document.hidden || now < camRetry) return;
    restartCamera();
  }

  // — Boucle —
  let last = 0, lastHud = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (mode !== 'demo' && now - last < 31) return; // 30 images par seconde suffisent sur la vidéo
    const dt = clamp((now - last) / 1000, 0, 0.5);
    last = now;
    if (mode === 'loading' || mode === 'home') return;
    resize();
    ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
    const driving = mode === 'nav' || (mode === 'calib' && calibBack === 'nav');

    if (mode === 'demo') {
      if (!paused && !$('settings').open && !sim.done) { stepDemo(dt); travelled += sim.pose.speed * dt; }
      if (!arrived && (sim.done || tracker.arrived)) arrive();
      const t0 = performance.now();
      drawDemo(now / 1000);
      watchSpeed(Math.max(performance.now() - t0, dt * 1000));
    } else {
      ctx.clearRect(0, 0, W, H);
      if (mode !== 'start' && !suspended) watchCamera(now);
      if (driving && !suspended) {
        const silence = (now - lastFixAt) / 1000;
        // Le téléphone est tenu en main : sa rotation ne dit rien de sûr sur celle de la voiture. Le tracker suit donc
        // la route et le GPS seuls ; la rotation sert à l'affichage (PoseFuser).
        if (silence < 20 && !arrived) { tracker.predict(dt); travelled += tracker.speed * dt; }
        if (tracker.arrived && !arrived) arrive();
        if (tracker.speed > 2) {
          if ($('settings').open) $('settings').close();
          if (mode === 'calib') { endCalib(); notify('Réglages fermés : vous roulez.'); }
        }
      }
      if (mode === 'nav') {
        if (!document.body.classList.contains('no-camera')) collect($('video'), tracker.speed);
        const bounds = limits(now, dt), { cam, pose, heading } = look(now);
        if (!suspended) watchRoad(now);
        if (state === 'ok' || state === 'estimated' || state === 'arrived') paintRoute(cam, now / 1000, { pose, heading, mask: maskFor(cam, now), ...bounds });
      } else if (mode === 'calib') drawCalib(now);
    }
    if ((mode === 'demo' || mode === 'nav') && now - lastHud > 200) { lastHud = now; updateHud(now); }
  }

  // — HUD —
  let arrowKey = '', hudSteady = false, shown = null, shownAt = 0; // dernière consigne affichée
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  /** Rangée de voies sous le panneau, à l'approche d'un carrefour où toutes ne conviennent pas. */
  let laneKey = '';
  function showLanes(step, distance) {
    const wanted = step?.lanes && step.lanes.some((l) => !l.valid) && distance <= approachDistance(tracker.speed) ? step : null;
    $('lanes').hidden = !wanted;
    if (!wanted) { laneKey = ''; return; }
    const key = JSON.stringify([step.lanes, step.angle]);
    if (key === laneKey) return;
    laneKey = key;
    const text = lanePhrase(step.lanes);
    setText($('lanes-text'), text.charAt(0).toUpperCase() + text.slice(1));
    $('lanes').setAttribute('aria-label', `Voies conseillées : ${text || step.lanes.map((l, i) => (l.valid ? i + 1 : 0)).filter(Boolean).join(', ')}`);
    $('lanes-row').replaceChildren(...step.lanes.map((lane) => {
      const svg = svgEl('svg', { viewBox: '0 0 100 100', class: lane.valid ? 'lane good' : 'lane' });
      for (const { angle, main } of laneArrows(lane, step.angle)) {
        const s = arrowShape('turn', angle), cls = main ? 'on' : 'dim';
        svg.append(svgEl('path', { d: s.shaft, class: `shaft ${cls}` }), svgEl('path', { d: s.head, class: `head ${cls}` }));
      }
      return svg;
    }));
  }
  function drawArrow(kind, angle, ghosts = []) {
    const key = `${kind}|${angle.toFixed(2)}|${ghosts.map((g) => g.toFixed(2))}`;
    if (key === arrowKey) return;
    arrowKey = key;
    const s = arrowShape(kind, angle, ghosts), svg = $('arrow'), make = svgEl;
    svg.setAttribute('viewBox', s.box);
    svg.replaceChildren(
      ...(s.ghost ? [make('path', { d: s.ghost, class: 'ghost' })] : []),
      ...(s.thin ? [make('path', { d: s.thin, class: 'thin' })] : []),
      make('path', { d: s.shaft, class: kind === 'arrive' ? 'pole' : 'shaft' }),
      ...(s.ring ? [make('circle', { ...s.ring, class: 'ring' })] : []),
      make('path', { d: s.head, class: 'head' }));
  }
  /** États où l'on ne sait pas assez bien : ce qu'on affiche, et ce qu'on dit une seule fois. */
  const PLAIN = {
    recalc: { icon: 'recalc', text: 'Je recalcule', street: 'Vous avez quitté le trajet', voice: 'Je recalcule.' },
    offline: { icon: 'offline', text: 'Pas de réseau', street: 'Le guidage reprendra tout seul', voice: 'Pas de réseau. Le guidage reprendra tout seul.' },
    down: { icon: 'recalc', text: 'Trajet indisponible', street: 'Le service ne répond pas, je réessaie', voice: 'Le service d\'itinéraire ne répond pas. Je réessaie.' },
    blind: { icon: 'nogps', text: 'GPS perdu', street: 'Le guidage reprendra tout seul', voice: 'Signal GPS perdu. Le guidage reprendra tout seul.' },
    back: { icon: 'straight', text: 'C\'est bon', street: 'Vous êtes dans le bon sens', voice: 'C\'est bon, vous êtes dans le bon sens.' },
    uturn: { icon: 'uturn', text: 'Faites demi-tour', street: 'Dès que possible, sans danger', voice: 'Faites demi-tour dès que possible.' },
  };
  /** Mauvaise voie et plus le temps de se rabattre : on rassure, une seule fois, et on attend le nouveau trajet. */
  const LATE = { text: 'Continuez', street: 'On recalcule le trajet', voice: 'Continuez, on recalcule.' };
  let lateSaid = null, held = false;
  let toolsBox = null;     // boutons : la balise ne doit pas passer dessous non plus
  let bannerBottom = null; // bas du bandeau : la balise ne doit pas passer dessous
  function readState(now) {
    if (mode === 'demo') return arrived ? 'arrived' : 'ok';
    // À l'arrêt, certains téléphones n'envoient plus de points : ce n'est pas une perte de signal.
    const silence = (now - lastFixAt) / 1000;
    return guidanceState({ arrived, uturn, back: now < backUntil, lost: isLost(), failed, silence: wasMoving || silence > 40 ? silence : 0 });
  }
  function updateHud(now) {
    const was = state;
    state = readState(now);
    if (state !== was) { stateAt = now; stateSaid = false; hudSteady = false; }
    const plain = PLAIN[state];
    const next = tracker.next();
    if (plain || arrived || !next) showLanes(null);
    if (plain) {
      drawArrow(plain.icon, 0);
      setText($('hud-dist'), ''); setText($('hud-text'), plain.text); setText($('hud-street'), plain.street);
      // Une courte attente évite « Je recalcule » coupé aussitôt par « Faites demi-tour ».
      if (!stateSaid && now - stateAt > (state === 'recalc' ? 600 : 0)) {
        stateSaid = true; prefix = '';
        if (state !== 'uturn' || now - uturnSaid > 40000) say(plain.voice);
        if (state === 'uturn') uturnSaid = now;
      } else if (state === 'uturn' && now - uturnSaid > 40000) { uturnSaid = now; say(plain.voice); }
    } else if (arrived || !next) {
      const side = tracker.route.steps.at(-1)?.side;
      drawArrow('arrive', 0);
      setText($('hud-dist'), arrived ? 'Arrivé' : '');
      setText($('hud-text'), !arrived ? 'Destination' : side ? `C'est ${side}` : 'Vous y êtes');
      setText($('hud-street'), mode === 'nav' ? dest.label : '');
    } else if (lateStep) {
      drawArrow('straight', 0); showLanes(null);
      setText($('hud-dist'), ''); setText($('hud-text'), LATE.text); setText($('hud-street'), LATE.street);
      if (lateSaid !== lateStep) { lateSaid = lateStep; prefix = ''; say(LATE.voice); }
      held = true;
    } else if (waiting(next)) {
      const step = tracker.pending, sign = signBranches(step);
      drawArrow(step.kind, sign.angle, sign.ghosts); showLanes(null);
      setText($('hud-dist'), ''); setText($('hud-text'), step.text); setText($('hud-street'), 'On vérifie la route');
      held = true;
    } else if (!(mode === 'nav' && hudSteady && !held && (tracker.suspect || turning(next.step, now)))) { // premier point suspect : on se tait et on ne change rien
      const { step, distance } = next;
      hudSteady = true; held = false; shown = step; shownAt = now;
      const sign = signBranches(step);
      drawArrow(step.kind, sign.angle, sign.ghosts);
      showLanes(step, distance);
      setText($('hud-dist'), formatDistance(Math.max(0, distance)));
      setText($('hud-text'), step.kind === 'arrive' && step.side ? `Arrivée ${step.side}` : step.text);
      setText($('hud-street'), step.kind === 'arrive' && mode === 'nav' ? dest.label : step.name || '');
      if (!paused) {
        const cue = planner.update({ step, distance, speed: tracker.speed, pos: tracker.route.pointAt(step.s) });
        if (cue || prefix) say(prefix + (cue ?? ''));
        prefix = '';
      }
    }
    const unsure = ['recalc', 'offline', 'down', 'blind'].includes(state);
    const rest = arrived ? { distance: 0, duration: 0 } : tracker.remaining();
    const eta = new Date(Date.now() + rest.duration * 1000);
    setText($('eta'), unsure ? '--:--' : `${String(eta.getHours()).padStart(2, '0')}:${String(eta.getMinutes()).padStart(2, '0')}`);
    setText($('left'), unsure ? '--' : formatDistance(rest.distance));
    const v = arrived || (mode === 'demo' && paused) ? 0 : tracker.speed * 3.6;
    setText($('speed'), state === 'blind' ? '--' : `${v < 2 ? 0 : Math.round(v)} km/h`);

    if (note && now > note.until) note = null;
    let msg = note?.text ?? '';
    if (mode === 'nav' && !arrived) {
      if (state === 'estimated') msg = 'Signal GPS faible : position estimée.';
      else if (camLostAt && now - camLostAt > 1000) msg = 'Image de la caméra perdue, on la relance.';
      else if (plain) msg = '';
      else if (!msg && !sleepWarned && wake.refused) {
        sleepWarned = true;
        notify(msg = 'L\'écran risque de s\'éteindre. À l\'arrêt, réglez la mise en veille du téléphone sur « Jamais ».', 10);
      } else if (!msg && travelled < 15) msg = 'Démarrez doucement : le tracé se cale en roulant.';
    }
    $('status').hidden = !msg;
    setText($('status'), msg);
    bannerBottom = $('hud').parentElement.getBoundingClientRect().bottom;
    const box = $('mute').parentElement.getBoundingClientRect();
    toolsBox = { left: box.left, bottom: box.bottom };
    if (quitAsk && now > quitAsk) askQuit(false);
  }
  /** Fourche franchie, branche pas encore confirmée : la consigne suivante attend, sauf si elle est trop proche pour attendre. */
  const waiting = (next) => mode === 'nav' && !!tracker.pending && !(next.step.kind !== 'arrive' && next.distance < Math.max(60, tracker.speed * 7));
  /** Carrefour atteint mais voiture pas encore tournée : la consigne suivante attend qu'on soit dans la bonne rue. */
  function turning(step, now) {
    if (!shown || step === shown || tracker.s < shown.s || now - shownAt > 4000 || lastFix?.heading == null) return false;
    return Math.abs(angleDiff(lastFix.heading, tracker.route.pointAt(Math.max(tracker.s, shown.s + 12)).heading)) > 1;
  }
  function askQuit(on) { quitAsk = on ? performance.now() + 6000 : 0; $('quit-ask').hidden = !on; }

  // — Recherche —
  let timer = 0, query = null;
  function choose(place) {
    dest = place;
    setText($('chosen-label'), place.label);
    setText($('chosen-detail'), place.detail);
    $('chosen').hidden = false;
    $('search').hidden = $('see-demo').hidden = true;
    $('results').replaceChildren();
    setText($('search-msg'), '');
    $('go').focus({ preventScroll: true });
  }
  function resetSearch() {
    $('chosen').hidden = true;
    $('search').hidden = $('see-demo').hidden = false;
  }
  async function runSearch() {
    clearTimeout(timer);
    query?.abort();
    const text = $('dest').value.trim();
    document.body.classList.toggle('searching', text.length > 0);
    if (text.length < 3) { $('results').replaceChildren(); setText($('search-msg'), ''); return; }
    const mine = query = new AbortController();
    setText($('search-msg'), 'Recherche…');
    try {
      const places = await searchPlaces(text, near, { signal: mine.signal });
      if (mine !== query) return;
      setText($('search-msg'), places.length ? '' : 'Aucun lieu trouvé. Ajoutez la ville ou vérifiez l\'orthographe.');
      $('results').replaceChildren(...places.map((p) => {
        const li = document.createElement('li'), b = document.createElement('button');
        const name = document.createElement('strong'), detail = document.createElement('span');
        b.type = 'button'; name.textContent = p.label; detail.textContent = p.detail;
        b.append(name, detail); b.onclick = () => choose(p); li.append(b);
        return li;
      }));
    } catch (e) {
      if (e.name === 'AbortError' || mine !== query) return;
      $('results').replaceChildren();
      setText($('search-msg'), e.kind === 'network'
        ? 'Pas de connexion internet. Vérifiez vos données mobiles, puis touchez Chercher.'
        : 'La recherche ne répond pas. Réessayez dans une minute.');
    }
  }
  /** Résultats proches d'abord, seulement si la position est déjà autorisée : pas de demande surprise. */
  async function guessNear() {
    try {
      const p = await navigator.permissions.query({ name: 'geolocation' });
      if (p.state !== 'granted') return;
      navigator.geolocation.getCurrentPosition((q) => { near = { lat: q.coords.latitude, lon: q.coords.longitude }; }, () => {}, { maximumAge: 300000, timeout: 10000 });
    } catch { /* permissions.query absent */ }
  }

  // — Réglages —
  const dialog = $('settings');
  let urls = [];
  function closeGallery() {
    urls.forEach((u) => URL.revokeObjectURL(u)); urls = [];
    $('gallery').replaceChildren(); $('gallery').hidden = true;
    $('s-gallery').setAttribute('aria-expanded', 'false');
    setText($('s-gallery'), 'Voir les images');
    disarm();
  }
  function disarm() { $('s-clear').classList.remove('armed'); setText($('s-clear'), 'Tout effacer'); }
  async function refreshImages() {
    const n = await store.count().catch(() => 0);
    $('s-images').hidden = !n && !settings.collect;
    $('s-gallery').hidden = $('s-clear').hidden = !n;
    setText($('s-count'), n ? `${n} image${n > 1 ? 's' : ''} sur ce téléphone` : 'Aucune image pour l\'instant.');
    if (!(await store.persistent())) setText($('s-count'), `${$('s-count').textContent}${n ? '.' : ''} Les images disparaîtront à la fermeture de la page.`);
  }
  function openSettings() {
    if (mode === 'nav' && tracker.speed > 1.5) { notify('Réglages : seulement à l\'arrêt.', 4); lastHud = 0; return; }
    $('s-voice').checked = settings.voice;
    $('s-collect').checked = settings.collect;
    $('s-view').hidden = DEMO_ONLY || mode === 'demo';
    $('s-privacy').hidden = DEMO_ONLY;
    refreshImages();
    dialog.showModal();
  }
  function setVoice(on) {
    settings.voice = on; save();
    if (!on) hush(); else say('Voix activée.');
    syncMute();
  }
  function syncMute() {
    $('mute').querySelector('use').setAttribute('href', settings.voice ? '#i-sound' : '#i-mute');
    $('mute').setAttribute('aria-label', settings.voice ? 'Couper la voix' : 'Remettre la voix');
    $('mute').classList.toggle('off', !settings.voice);
  }

  // — Réglage de la vue —
  function syncCalib() {
    $('c-horizon').value = -settings.horizon; // vers la droite, la ligne monte
    $('c-mount').value = -settings.mount;     // vers la droite, le tracé part à droite
    $('c-fov').value = settings.fov;
    setText($('c-fov-out'), `${Math.round(settings.fov)}°`);
  }
  function startCalib() {
    dialog.close();
    calibBack = mode === 'nav' ? 'nav' : 'home';
    syncCalib();
    if (calibBack === 'nav') { show('calib'); return; }
    const me = ++session;
    dest = null; withoutCamera = false;
    if (!isSecureContext || !navigator.mediaDevices?.getUserMedia) { startOnlyCamera(); fail('insecure'); return; }
    startOnlyCamera();
    askMotion(me).then(() => (me === session ? askCamera(me) : null))
      .then(() => { if (me === session) show('calib'); }, (e) => { if (me === session) fail(e.kind); });
  }
  function startOnlyCamera() {
    show('start');
    $('start').classList.remove('failed');
    setText($('start-title'), 'On allume la caméra');
    setText($('start-dest'), '');
    setText($('start-help'), 'Si le téléphone demande une autorisation, touchez Autoriser.');
    $('retry').hidden = $('nocam').hidden = $('ask-camera').hidden = true;
    setText($('cancel'), 'Annuler');
    for (const id of ['camera', 'gps', 'route']) $(`w-${id}`).dataset.state = 'none';
    setWait('camera', 'wait', 'On allume la caméra');
  }
  function endCalib() { save(); if (calibBack === 'nav') show('nav'); else goHome(); }

  // — Arrière-plan : ne rien laisser tourner, tout reprendre au retour —
  function suspend() {
    if (suspended || !['nav', 'calib', 'start'].includes(mode)) return;
    if (mode === 'start' && $('start').classList.contains('failed')) return;
    suspended = true;
    release(); hush();
  }
  function restartCamera() {
    if (withoutCamera || camStarting) return;
    camStarting = true;
    camRetry = performance.now() + camDelay; camDelay = Math.min(30000, camDelay * 2);
    camera.start().catch((e) => {
      // Refus net : ne pas redemander sans cesse en roulant. Sinon (appel, autre appli), watchCamera réessaie.
      if (cameraErrorKind(e) !== 'camera-denied' || !['nav', 'calib'].includes(mode)) return;
      withoutCamera = true;
      document.body.classList.add('no-camera');
      notify('Caméra bloquée. Le guidage continue sans l\'image.', 10);
    }).finally(() => { camStarting = false; });
  }
  function resume() {
    if (mode === 'demo') wake.start();
    if (!suspended) return;
    suspended = false;
    if (mode === 'start') { if (dest) startNav({ noCamera: withoutCamera }); else goHome(); return; }
    camDelay = 3000;
    restartCamera();
    fuser.pause(); orientation.start();
    if (calibBack === 'home' && mode === 'calib') return;
    const me = session;
    resync = true; lastFixAt = performance.now(); course = new CourseFinder();
    wake.start();
    gps.start((fix) => { if (me === session) onFix(fix); }, (kind) => {
      if (kind === 'gps-denied' && me === session) notify('La position est bloquée. Autorisez-la dans le navigateur.', 15);
    });
    notify('On vous retrouve…', 3);
  }
  document.addEventListener('visibilitychange', () => (document.hidden ? suspend() : resume()));
  addEventListener('pointerdown', () => { if (wake.wanted && !wake.held) wake.start(); });
  addEventListener('pagehide', suspend);
  addEventListener('pageshow', (e) => { if (e.persisted) resume(); });

  // — Boutons —
  $('search').onsubmit = (e) => {
    e.preventDefault();
    if ($('dest').value.trim().length < 3) { setText($('search-msg'), 'Tapez une adresse, une ville ou un nom de lieu.'); $('dest').focus(); return; }
    $('dest').blur(); runSearch();
  };
  $('dest').oninput = () => { clearTimeout(timer); query?.abort(); timer = setTimeout(runSearch, 400); };
  $('change').onclick = () => { resetSearch(); $('dest').focus(); runSearch(); };
  $('go').onclick = () => startNav();
  $('see-demo').onclick = startDemo;
  $('home-settings').onclick = $('nav-settings').onclick = openSettings;
  $('retry').onclick = () => (dest ? startNav() : startCalib());
  $('nocam').onclick = () => startNav({ noCamera: true });
  $('cancel').onclick = goHome;
  $('finish').onclick = () => { resetSearch(); $('dest').value = ''; document.body.classList.remove('searching'); goHome(); };
  $('quit').onclick = () => {
    // Un appui par erreur en roulant ne doit pas couper le guidage : deuxième appui demandé.
    if (mode === 'nav' && !arrived) askQuit(!quitAsk); else goHome();
  };
  $('quit-yes').onclick = goHome;
  $('quit-no').onclick = () => askQuit(false);
  $('mute').onclick = () => setVoice(!settings.voice);
  $('pause').onclick = () => { paused = !paused; setText($('pause'), paused ? 'Reprendre' : 'Pause'); if (paused) hush(); };
  $('replay').onclick = startDemo;

  $('s-close').onclick = () => dialog.close();
  dialog.onclick = (e) => { if (e.target === dialog) dialog.close(); };
  dialog.onclose = closeGallery;
  $('s-voice').onchange = (e) => setVoice(e.target.checked);
  $('s-collect').onchange = (e) => { settings.collect = e.target.checked; lastCapture = null; save(); refreshImages(); };
  $('s-calib').onclick = startCalib;
  $('s-gallery').onclick = async () => {
    if (!$('gallery').hidden) { closeGallery(); return; }
    const items = await store.list(60).catch(() => []);
    if (!dialog.open) return;
    $('gallery').replaceChildren(...items.map((it) => {
      const b = document.createElement('button'), img = document.createElement('img');
      const url = URL.createObjectURL(it.blob); urls.push(url);
      b.type = 'button'; img.src = url;
      img.alt = `Image du ${new Date(it.time).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}`;
      b.onclick = () => b.classList.toggle('big');
      b.append(img);
      return b;
    }));
    $('gallery').hidden = false;
    $('s-gallery').setAttribute('aria-expanded', 'true');
    setText($('s-gallery'), 'Masquer les images');
  };
  $('s-clear').onclick = async () => {
    if (!$('s-clear').classList.contains('armed')) {
      $('s-clear').classList.add('armed'); setText($('s-clear'), 'Confirmer : tout effacer');
      setTimeout(disarm, 5000);
      return;
    }
    try { await store.clear(); closeGallery(); await refreshImages(); } catch { disarm(); setText($('s-count'), 'L\'effacement a échoué. Réessayez.'); }
  };

  const slide = (id, key, sign) => { $(id).oninput = (e) => { settings[key] = sign * Number(e.target.value); syncCalib(); save(); }; };
  slide('c-horizon', 'horizon', -1); slide('c-mount', 'mount', -1); slide('c-fov', 'fov', 1);
  $('c-reset').onclick = () => { Object.assign(settings, { horizon: 0, mount: 0, fov: DEFAULTS.fov }); save(); syncCalib(); };
  $('c-done').onclick = endCalib;
  let drag = null;
  canvas.onpointerdown = (e) => { if (mode === 'calib') { drag = { y: e.clientY }; canvas.setPointerCapture(e.pointerId); } };
  canvas.onpointermove = (e) => {
    if (!drag || mode !== 'calib') return;
    const f = lens().f;
    settings.horizon = clamp(settings.horizon + (e.clientY - drag.y) / f / RAD, -20, 20);
    drag = { y: e.clientY };
    syncCalib();
  };
  canvas.onpointerup = canvas.onpointercancel = () => { if (drag) save(); drag = null; };

  syncMute();
  if (DEMO_ONLY) startDemo(); else { goHome(); guessNear(); }
  requestAnimationFrame((t) => { last = t; frame(t); });
}

if (typeof document !== 'undefined') boot();
