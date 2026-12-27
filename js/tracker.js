// Recalage : position le long de l'itinéraire et cap, à partir du GPS (1 Hz), du gyroscope et de la route.
import { angleDiff, toLocal } from './geo.js?v=5';

const JUMP = 40; // écart au-delà duquel on se recale d'un coup, m
const OFF_ROUTE = 35; // distance minimale au tracé pour douter, m
const OFF_ROUTE_FIXES = 3;
const AGAINST_ANGLE = (120 * Math.PI) / 180; // écart à la route qui signe un contresens
const AGAINST_SPEED = 3; // m/s
const AGAINST_FIXES = 4;
const NEAR_STEP = 25; // autour d'une manœuvre, le sens de marche est ambigu, m
const MAX_ACCURACY = 100; // un point moins précis ne renseigne pas la position, m
const STOPPED = 0.5; // en dessous, la vitesse GPS n'est que du bruit, m/s
const GPS_HEADING_SPEED = 2.5; // vitesse à partir de laquelle le cap GPS a un sens, m/s
const HOLD = 15; // durée d'estime à vitesse constante sans GPS, s
const FADE = 5; // puis constante de temps du ralentissement, s
const ARRIVAL = 25; // m
const FORK_WATCH = 350; // après une fourche, distance au bout de laquelle le silence du GPS vaut accord, m

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class Tracker {
  constructor(route) {
    this.route = route;
    this.s = 0;
    this.speed = 0;
    this.heading = route.pointAt(0).heading;
    this.offRoute = false;
    this.arrived = false;
    this.lateral = 0; // écart latéral du dernier point GPS, m

    this._clock = 0;
    this._started = false;
    this._sinceFix = 0;
    this._accel = 0;
    this._travel = 0; // distance d'estime depuis le dernier point
    this._corrS = 0; // corrections étalées sur quelques images, pour ne pas saccader
    this._corrYaw = 0;
    this._history = []; // [{t, s}] derniers points projetés, pour estimer la vitesse
    this._far = 0;
    this._slack = 0; // tolérance tant qu'on n'a pas rejoint le départ (parking)
    this._wrongWay = 0;
    this._against = 0; // points consécutifs à contresens
    this._track = []; // [{t, lat, lon}] dernières positions, pour déduire le cap du déplacement
    this._gpsHeading = null;
    this.gap = 0; // distance du dernier point GPS au tracé, m
    this.course = null; // dernier cap GPS confirmé par le déplacement réel
    this._trail = []; // [{t, lat, lon}] positions récentes
    this._astrayFixes = false; // mauvaise rue
    this._drift = []; // [{t, lateral, push}] écart de côté après une fourche
    this._drifted = false; // mauvaise branche
    this._drifting = false;
    this._fork = null; // {step, base, good, sure} vérification de la branche prise
    this._sides = []; // écarts latéraux récents, avant la fourche
    this._odd = 0; // points de suite que l'itinéraire n'explique pas
    this._fine = 0;
    this._crossed = 0;
    this._apart = false; // parti d'un parking, route pas encore rejointe
    this._yaw = 0; // rotation reçue depuis le dernier predict
    this._yawRate = 0;
    this._lastYaw = -Infinity;
    this._astray = 0; // durée d'un fort désaccord entre cap et route, s
    this._step = 0;
  }

  // -------------------------------------------------------------- point GPS

  fix({ lat, lon, accuracy, speed, heading }) {
    if (number(lat) === null || number(lon) === null) return;
    const acc = Math.max(1, number(accuracy) ?? 10);
    const v = number(speed) !== null && speed >= 0 ? speed : null;
    if (!this._started) return this._start({ lat, lon }, acc, v, number(heading));
    const course = this._confirm(number(heading), { lat, lon }, acc);
    if (acc > MAX_ACCURACY && v === null) return;

    const dt = this._sinceFix || 1;
    const limit = Math.max(OFF_ROUTE, 2 * acc, this._slack);
    const target = this.s + this._corrS;
    let hit = this.offRoute
      ? this.route.snap({ lat, lon })
      : this.route.snap({ lat, lon }, target, 150 + 40 * Math.max(0, dt - 2));

    if (acc <= MAX_ACCURACY) {
      if (hit.distance > limit) {
        this._far++;
        if (this._far >= OFF_ROUTE_FIXES && !this.arrived) {
          // Dernier recours : l'itinéraire a peut-être été rejoint plus loin.
          hit = this.route.snap({ lat, lon });
          this.offRoute = hit.distance > limit;
        }
      } else {
        this.offRoute = false;
      }
      if (hit.distance <= limit) this._far = 0;
      if (hit.distance < 20) this._slack = 0;
    }
    const usable = acc <= MAX_ACCURACY && hit.distance <= limit;
    this._checkDirection(usable ? this._isAgainst({ lat, lon }, acc, v, course, hit.s) : null);

    if (usable) {
      this.lateral = hit.lateral;
      this._history.push({ t: this._clock, s: hit.s });
      while (this._history[0].t < this._clock - 4.5) this._history.shift();
    }
    const innovation = hit.s - target;

    if (v !== null) this._measuredSpeed(v, dt);
    else if (usable) this._estimatedSpeed(innovation, dt, acc);
    this._sinceFix = 0;
    this._travel = 0;

    if (usable) this._correct(hit.s, innovation, acc, v !== null);
    this.gap = hit.distance;
    if (hit.distance < 20) this._apart = false;
    this._course(course, v);
    this._judge({ lat, lon }, hit, acc, course, v);
    this._judgeFork(hit, acc, course, v, dt);
    this._checkBranch(hit, acc, course);
    this._checkArrival(usable);
  }

  _start(p, acc, v, course) {
    const route = this.route;
    // Le départ d'abord : sur une boucle, il coïncide avec l'arrivée.
    let hit = route.snap(p, 0);
    if (hit.distance > Math.max(OFF_ROUTE, 2 * acc)) {
      const any = route.snap(p);
      if (any.distance < hit.distance - 20) hit = any;
    }
    // OSRM part de la route la plus proche : depuis un grand parking, on n'est pas « hors itinéraire ».
    if (hit.s < 60 && hit.distance < 150) this._slack = hit.distance + 30;
    else if (hit.distance > Math.max(OFF_ROUTE, 2 * acc)) this._far = 1;
    this._apart = hit.distance > 20;
    this.gap = hit.distance;
    this._started = true;
    this._track = [{ t: this._clock, ...p }];
    this._trail.push({ t: this._clock, ...p });
    this.s = hit.s;
    this.lateral = hit.lateral;
    this.speed = v !== null && v >= STOPPED ? v : 0;
    this.heading = this.speed > GPS_HEADING_SPEED && course !== null ? angleDiff(course, 0) : route.pointAt(hit.s).heading;
    this._history = [{ t: this._clock, s: hit.s }];
    this._sinceFix = 0;
    this._checkArrival(this._far === 0);
  }

  /** Contresens confirmé = hors itinéraire, jusqu'à ce que le véhicule reparte dans le bon sens. */
  _checkDirection(against) {
    const confirmed = this._against >= AGAINST_FIXES;
    if (against) this._against++;
    else if (against === false || !confirmed) this._against = 0;
    if (this._against >= AGAINST_FIXES && !this.arrived) this.offRoute = true;
  }

  /** true à contresens, false dans le bon sens, null si l'on ne peut pas trancher. */
  _isAgainst(p, acc, v, course, s) {
    const track = this._track;
    track.push({ t: this._clock, ...p });
    while (track[0].t < this._clock - 4.5) track.shift();

    let direction = course;
    let speed = v;
    let behind = NEAR_STEP;
    if (direction === null || speed === null) {
      const d = toLocal(track[0], p);
      const length = Math.hypot(d.x, d.y);
      const dt = this._clock - track[0].t;
      const moved = dt > 0 && length > Math.max(10, 1.5 * acc);
      speed ??= moved ? length / dt : 0;
      if (direction === null) {
        if (!moved) return null;
        direction = Math.atan2(d.x, d.y);
        behind += length; // ce cap est celui de la corde parcourue, donc d'une portion déjà passée
      }
    }
    if (speed <= AGAINST_SPEED) return null;
    if (this.route.steps.some((k) => k.kind !== 'arrive' && Math.abs(k.s - s) < NEAR_STEP)) return null;
    // Lacet ou rond-point : il suffit qu'une portion voisine aille dans le sens du véhicule.
    for (let at = s - behind; at <= s + NEAR_STEP; at += 5) {
      if (Math.abs(angleDiff(direction, this.route.pointAt(at).heading)) <= AGAINST_ANGLE) return false;
    }
    return true;
  }

  _measuredSpeed(v, dt) {
    const next = v < STOPPED ? 0 : v;
    this._accel = clamp((next - this.speed) / dt, -6, 4);
    // L'estime a roulé à l'ancienne vitesse : on rend la différence d'une accélération régulière.
    if (dt < 2.5 && !this.offRoute) this._corrS += ((this.speed + next) / 2) * dt - this._travel;
    this.speed = next;
  }

  /** Sans vitesse GPS : filtre alpha-bêta en mouvement, détection de départ et d'arrêt sur quelques points. */
  _estimatedSpeed(innovation, dt, acc) {
    this._accel = 0;
    const h = this._history;
    const n = h.length;
    let slope = 0;
    if (n >= 3) {
      const mt = h.reduce((a, p) => a + p.t, 0) / n;
      const ms = h.reduce((a, p) => a + p.s, 0) / n;
      const den = h.reduce((a, p) => a + (p.t - mt) ** 2, 0);
      if (den > 0) slope = h.reduce((a, p) => a + (p.t - mt) * (p.s - ms), 0) / den;
    }
    if (this.speed === 0) {
      if (n < 3) return;
      const net = h[n - 1].s - h[0].s;
      const steady = h[n - 1].s > h[n - 2].s && h[n - 2].s > h[n - 3].s;
      if (steady && net > Math.max(6, 0.8 * acc) && slope > 1.2) this.speed = Math.min(slope, 60);
      return;
    }
    if (Math.abs(innovation) <= JUMP) this.speed = clamp(this.speed + (0.25 * innovation) / dt, 0, 60);
    if (this.speed < 1.5 && n >= 4 && slope < 0.8) this.speed = 0;
  }

  _correct(measured, innovation, acc, hasSpeed) {
    // Un grand écart recale d'un coup, sauf s'il tient dans l'imprécision annoncée.
    if (Math.abs(innovation) > Math.max(JUMP, acc)) {
      this.s = measured;
      this._corrS = 0;
      this._corrYaw = 0;
      this._history = [{ t: this._clock, s: measured }];
      return;
    }
    // À l'arrêt, le GPS erre autour de la vraie position : on ne le suit pas.
    if (this.speed === 0 && Math.abs(innovation) < Math.max(15, acc)) return;
    const gain = hasSpeed ? clamp(0.9 / acc, 0.08, 0.35) : clamp(3.5 / acc, 0.15, 0.65);
    this._corrS += gain * innovation;
  }

  _course(course, v) {
    this._gpsHeading = null;
    if (course === null || (v ?? this.speed) <= GPS_HEADING_SPEED) return;
    this._gpsHeading = course;
    const tangent = this.route.pointAt(this.s).heading;
    this._wrongWay = !this._apart && Math.abs(angleDiff(course, tangent)) > 1.75 ? this._wrongWay + 1 : 0;
    // Le cap GPS retarde en virage : on s'y fie peu tant que le gyroscope tourne.
    const agrees = Math.abs(angleDiff(this.heading, tangent)) < 0.6 && !this.offRoute;
    const gain = Math.abs(this._yawRate) > 0.08 ? 0.05 : agrees ? 0.12 : 0.4;
    this._corrYaw = gain * angleDiff(course, this.heading);
  }

  _checkArrival(usable) {
    if (!usable || this.offRoute) return;
    const left = this.route.length - this.s - this._corrS;
    if (left < ARRIVAL || (left < 40 && this.speed < 1)) this.arrived = true;
  }

  /** La voiture n'est manifestement plus sur l'itinéraire. */
  get doubt() {
    return this._astrayFixes || this._drifted;
  }

  /** Reprend les positions récentes d'un tracker remplacé, pour savoir tout de suite dans quel sens on roule. */
  adopt(previous) {
    const shift = this._clock - previous._clock;
    this._trail = previous._trail.map((q) => ({ ...q, t: q.t + shift }));
    this.course = previous.course;
    return this;
  }

  /**
   * Un cap GPS peut être faux plusieurs secondes de suite. On ne le croit que si la position s'est vraiment
   * déplacée dans ce sens ; sinon null, et personne n'en tire de conclusion.
   */
  _confirm(course, p, acc) {
    const trail = this._trail;
    while (trail.length && trail[0].t < this._clock - 5) trail.shift();
    this.course = null;
    if (acc > MAX_ACCURACY) return null;
    if (course !== null) {
      for (let i = trail.length - 1; i >= 0; i--) {
        const d = toLocal(trail[i], p);
        if (Math.hypot(d.x, d.y) < Math.max(8, 1.2 * acc)) continue;
        if (Math.abs(angleDiff(course, Math.atan2(d.x, d.y))) < 1.05) this.course = course;
        break;
      }
    }
    trail.push({ t: this._clock, ...p });
    return this.course;
  }

  /**
   * Bretelle ou fourche ratée : le cap change trop peu pour alerter. On surveille l'écart de côté, qui doit
   * grandir ET s'expliquer par le cap : le bruit GPS fait dériver la position, pas les deux ensemble.
   */
  _judgeFork(hit, acc, course, v, dt) {
    const past = this.route.steps.some((k) => k.kind !== 'arrive' && k.kind !== 'roundabout' && Math.abs(k.angle) < 1.05
      && hit.s > k.s - 40 && hit.s < k.s + 700);
    if (Math.abs(hit.lateral) < 8 && hit.distance < 10) this._drifted = false;
    if (!past || this.arrived || this._apart || (v ?? this.speed) < 5) { this._drift = []; this._drifting = false; return; }
    const angle = course === null ? 0 : angleDiff(course, this.route.pointAt(hit.s).heading);
    const push = Math.sin(clamp(angle, -1.5, 1.5)) * (v ?? this.speed) * dt;
    const list = this._drift;
    list.push({ t: this._clock, lateral: hit.lateral, push });
    while (list[0].t < this._clock - 7) list.shift();
    let sum = 0;
    let soon = false;
    for (let i = list.length - 1; i > 0; i--) {
      sum += list[i].push;
      const grown = hit.lateral - list[i - 1].lateral;
      const side = Math.sign(grown);
      const both = Math.min(side * grown, side * sum, side * hit.lateral);
      if (both > Math.max(6, 1.1 * acc)) soon = true;
      if (list.length - i >= 2 && both > Math.max(10, 1.6 * acc)) this._drifted = true;
    }
    this._drifting = soon;
  }

  /** Fourche, bretelle ou léger virage à un embranchement tout juste franchi : la voiture a pu prendre l'autre branche. */
  _passedFork(s) {
    const steps = this.route.steps;
    for (let i = steps.length - 1; i >= 0; i--) {
      const k = steps[i];
      if (k.s >= s || k.kind === 'arrive') continue;
      const split = k.kind === 'fork' || (k.kind === 'turn' && Math.abs(k.angle) < 0.6 && k.branches?.length);
      return split && s < k.s + FORK_WATCH ? k : null;
    }
    return null;
  }

  /** Fourche franchie dont on ne sait pas encore si la bonne branche a été prise ; sinon null. */
  get pending() {
    if (this.arrived) return null;
    const k = this._passedFork(this.s);
    return k && !(this._fork?.step === k && this._fork.sure) ? k : null;
  }

  /**
   * La branche est confirmée quand la voiture suit notre tracé et non la branche voisine : par le cap dès qu'ils
   * diffèrent assez, et par la position dès qu'elles sont plus écartées que l'erreur du GPS.
   */
  _checkBranch(hit, acc, course) {
    const k = this._passedFork(hit.s);
    if (!k) {
      this._sides.push(hit.lateral);
      if (this._sides.length > 5) this._sides.shift();
      return;
    }
    if (this._fork?.step !== k) {
      const past = [...this._sides].sort((a, b) => a - b);
      this._fork = { step: k, base: past.length ? past[past.length >> 1] : 0, good: 0, sure: false };
      this._sides = [];
    }
    const me = this._fork;
    if (me.sure) return;
    const out = k.out ?? k.angle;
    const others = k.branches?.length ? k.branches : [Math.abs(out) > 0.04 ? 0 : 0.1];
    const near = others.reduce((a, b) => (Math.abs(angleDiff(b, out)) < Math.abs(angleDiff(a, out)) ? b : a));
    const other = this.route.pointAt(k.s - 20).heading + near;
    const here = this.route.pointAt(hit.s);
    const d = toLocal(this.route.pointAt(k.s), here);
    const apart = d.x * Math.cos(other) - d.y * Math.sin(other); // notre tracé, à droite de la branche voisine
    const spread = angleDiff(here.heading, other);
    let vote = 0;
    if (course !== null && Math.abs(spread) > 0.07) {
      const share = angleDiff(course, other) / spread; // 1 : dans notre axe, 0 : dans celui de l'autre
      if (share > 0.65) vote++; else if (share < 0.35) vote -= 2;
    }
    if (Math.abs(apart) > Math.max(8, 1.6 * acc)) {
      const slip = -(hit.lateral - me.base) / apart; // 0 : sur notre tracé, 1 : sur l'autre branche
      if (slip < 0.35) vote += 2; else if (slip > 0.6) vote -= 2;
    }
    me.good = vote > 0 ? me.good + vote : vote < 0 ? 0 : me.good;
    if (me.good >= 3) me.sure = true;
  }

  /** Deux points de suite inexpliqués : virage raté ou mauvaise rue, bien avant d'être à 35 m du tracé. */
  _judge(p, hit, acc, course, v) {
    if (this.arrived || this._apart || course === null || (v ?? this.speed) <= GPS_HEADING_SPEED || acc > MAX_ACCURACY) return;
    const place = this._explained(p, hit, acc, course);
    if (place !== null) {
      this._odd = 0;
      // Accroché à la voie d'en face (après un demi-tour) alors que l'autre passage convient : on y saute.
      const across = Math.abs(angleDiff(course, this.route.pointAt(hit.s).heading)) > 2 && Math.abs(place - hit.s) > 15;
      this._crossed = across ? this._crossed + 1 : 0;
      if (this._crossed >= 2) {
        this.s = place;
        this._corrS = this._crossed = this._wrongWay = 0;
        this._history = [{ t: this._clock, s: place }];
      }
      if (++this._fine >= 2) this._astrayFixes = false;
    } else {
      this._fine = 0;
      if (++this._odd >= 2) this._astrayFixes = true;
    }
  }

  /**
   * Existe-t-il, à proximité, un endroit de l'itinéraire où la voiture irait dans ce sens ? On cherche avant et
   * après : le cap GPS retarde en virage. Un écart de côté est du bruit GPS ; un écart vers l'avant, c'est avoir
   * dépassé le carrefour sans tourner. Renvoie l'abscisse la plus plausible, ou null.
   */
  _explained(p, hit, acc, course) {
    let best = null;
    let cost = Infinity;
    // Le tracé lissé coupe la pointe d'un demi-tour ou d'une épingle : la voiture, elle, va jusqu'au bout.
    const sharp = this.route.steps.some((k) => Math.abs(k.angle) > 1.9 && Math.abs(k.s - hit.s) < 30);
    const overshoot = Math.max(8, 1.2 * acc) + (sharp ? 10 : 0);
    for (let o = 0; o <= 100; o = o > 0 ? -o : 3 - o) {
      const s = hit.s + o;
      if (s < 0 || s > this.route.length) continue;
      const q = this.route.pointAt(s);
      if (Math.abs(angleDiff(course, q.heading)) > 1) continue;
      const d = toLocal(q, p);
      const along = d.x * Math.sin(q.heading) + d.y * Math.cos(q.heading);
      const across = Math.abs(d.x * Math.cos(q.heading) - d.y * Math.sin(q.heading));
      const wide = Math.abs(o) < 10 ? Math.max(OFF_ROUTE, 2 * acc) : Math.max(20, 1.5 * acc);
      if (along <= overshoot && (along >= -overshoot || s < 5) && across <= wide && Math.abs(along) + across < cost) {
        cost = Math.abs(along) + across;
        best = s;
      }
    }
    return best;
  }

  /** Premier point suspect : trop tôt pour conclure, assez pour se taire. */
  get suspect() {
    return this.doubt || this._odd > 0 || this._drifting;
  }

  /** Contresens confirmé : deux points GPS de suite dos à un itinéraire que rien d'autre n'explique (lacet...). */
  get wrongWay() {
    return this._wrongWay >= 2 && (this.doubt || this.offRoute);
  }

  // -------------------------------------------------------------- gyroscope

  rotate(dYaw) {
    if (number(dYaw) === null) return; // 0 est une vraie mesure : la voiture va tout droit
    this.heading = angleDiff(this.heading + dYaw, 0);
    this._yaw += dYaw;
    this._lastYaw = this._clock;
  }

  // -------------------------------------------------------------- estime

  predict(dt) {
    if (!(dt > 0)) return;
    // Après une mise en veille, dt peut valoir des minutes : on découpe, et on borne.
    let left = Math.min(dt, 120);
    while (left > 1e-9) {
      const h = Math.min(left, 0.1);
      this._advance(h);
      left -= h;
    }
  }

  _advance(dt) {
    this._clock += dt;
    this._sinceFix += dt;

    const yaw = this._yaw;
    this._yaw = 0;
    this._yawRate += (yaw / dt - this._yawRate) * Math.min(1, dt / 0.4);
    // À l'arrêt, une rotation infime est la dérive du capteur, pas un mouvement.
    if (this.speed === 0 && Math.abs(this._yawRate) < 0.02) this.heading = angleDiff(this.heading - yaw, 0);

    if (this._sinceFix > 1.5 && this.speed > 0) {
      if (this._accel < -0.8) this.speed += this._accel * dt; // on freinait : le freinage s'achève
      else if (this._sinceFix > HOLD) this.speed -= (this.speed * dt) / FADE;
      if (this.speed < STOPPED) this.speed = 0;
    }

    const before = this.route.pointAt(this.s).heading;
    if (!this.offRoute) {
      const back = this._wrongWay >= 2 ? Math.cos(angleDiff(this.heading, before)) : 1;
      const ds = this.speed * back * dt;
      this._travel += ds;
      const c = this._corrS * Math.min(1, 3 * dt);
      this._corrS -= c;
      this.s = clamp(this.s + ds + c, 0, this.route.length);
    }
    this._steer(dt);
  }

  _steer(dt) {
    const c = this._corrYaw * Math.min(1, 3 * dt);
    this._corrYaw -= c;
    const gyro = this._clock - this._lastYaw < 1.5;
    const lost = this.offRoute || this._wrongWay >= 2;
    const tangent = this.route.pointAt(this.s).heading;
    const gap = angleDiff(tangent, this.heading);
    let turn = 0;

    if (!gyro) {
      // Sans gyroscope, la route donne le cap ; hors d'elle, seul le GPS le connaît.
      if (!lost) turn = this.speed > 0 ? gap * Math.min(1, 4 * dt) : 0;
      else if (this._gpsHeading !== null) turn = angleDiff(this._gpsHeading, this.heading) * Math.min(1, 2 * dt);
    } else {
      turn = c;
      if (!lost && this.speed > 1) {
        const a = this.route.pointAt(this.s - 12).heading;
        const b = this.route.pointAt(this.s + 12).heading;
        const straight = Math.abs(angleDiff(b, a)) < 0.1;
        // Un désaccord durable en ligne droite, sans cap GPS pour l'expliquer, vient du gyroscope.
        this._astray = straight && Math.abs(gap) > 0.6 && this._gpsHeading === null ? this._astray + dt : 0;
        if (Math.abs(gap) < 0.6 || this._astray > 4) turn += gap * Math.min(1, (straight ? 0.5 : 0.1) * dt);
      }
    }
    this.heading = angleDiff(this.heading + turn, 0);
  }

  // -------------------------------------------------------------- guidage

  /** Prochaine manœuvre ; une manœuvre passée ne revient que si l'on recule nettement. */
  next() {
    const steps = this.route.steps;
    while (this._step > 0 && this.s < steps[this._step - 1].s - 20) this._step--;
    while (this._step < steps.length - 1 && this.s > steps[this._step].s) this._step++;
    const step = steps[this._step];
    return step ? { step, distance: Math.max(0, step.s - this.s) } : null;
  }

  remaining() {
    return {
      distance: Math.max(0, this.route.length - this.s),
      duration: this.route.durationFrom(this.s),
    };
  }
}
