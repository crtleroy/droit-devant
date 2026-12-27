// Boucle d'analyse : réduit l'image visible, l'envoie au worker une à la fois, et date chaque résultat à la prise de vue.
// Si le worker manque, plante ou traîne, le guidage continue sur les seuls capteurs.

const MAX_WIDTH = 480, PORTRAIT_WIDTH = 360;
const FASTEST = 80;       // ms entre deux images : 12 par seconde au plus
const TIMEOUT = 1500;     // ms sans réponse avant de relancer le worker
const TRIES = 3;
const REST = 30000;       // ms de pause après trois pannes de suite, avant un nouvel essai

/** Partie de la vidéo visible à l'écran en « cover », et taille réduite envoyée à l'analyse. Pur. */
export function visibleCrop(width, height, videoW, videoH) {
  const k = Math.max(width / videoW, height / videoH);
  const sw = width / k, sh = height / k;
  const w = Math.round(Math.min(sw, height > width ? PORTRAIT_WIDTH : MAX_WIDTH));
  return { sx: (videoW - sw) / 2, sy: (videoH - sh) / 2, sw, sh, w, h: Math.round((w * height) / width) };
}

export class VisionLoop {
  /** onView(view, mark, t) ; tout est en secondes sauf les délais internes. */
  constructor({ onView, makeWorker }) {
    this.onView = onView;
    this.makeWorker = makeWorker ?? (() => new Worker(new URL('./vision-worker.js?v=5', import.meta.url), { type: 'module' }));
    this.worker = null; this.pending = null; this.id = 0; this.sentAt = -Infinity;
    this.failures = 0; this.ms = 0; this.canvas = null;
  }

  /**
   * À appeler à chaque image affichée. source : vidéo ; calm : voiture arrêtée ; makeShot() -> {crop, mark, prior} :
   * visibleCrop, PoseFuser.mark en pixels de l'image réduite, et ce que l'on s'attend à y voir.
   */
  tick(now, source, makeShot, calm = false) {
    if (this.pending) { if (now - this.sentAt > TIMEOUT) this.#fail(); return; }
    // Au plus la moitié du temps d'un cœur : le téléphone filme déjà et chauffe.
    if (now - this.sentAt < Math.max(calm ? 250 : FASTEST, 2 * this.ms)) return;
    this.sentAt = now;
    try {
      if (!this.worker) this.#open();
      const { crop, mark, prior } = makeShot();
      const c = this.canvas ??= document.createElement('canvas');
      if (c.width !== crop.w || c.height !== crop.h) { c.width = crop.w; c.height = crop.h; }
      const old = typeof OffscreenCanvas === 'undefined'; // iPhone d'avant iOS 16.4 : le worker ne sait pas lire un bitmap
      const g = c.getContext('2d', { willReadFrequently: old });
      g.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.w, crop.h);
      const shot = this.pending = { id: ++this.id, mark };
      if (old) {
        const image = g.getImageData(0, 0, crop.w, crop.h);
        this.worker.postMessage({ id: shot.id, image, prior }, [image.data.buffer]);
        return;
      }
      createImageBitmap(c).then((bitmap) => {
        if (this.pending !== shot) { bitmap.close(); return; }
        this.worker.postMessage({ id: shot.id, bitmap, prior }, [bitmap]);
      }).catch(() => { if (this.pending === shot) this.#fail(); });
    } catch { this.#fail(); }
  }

  #open() {
    const worker = this.worker = this.makeWorker();
    worker.onmessage = ({ data }) => {
      const shot = this.pending;
      if (worker !== this.worker || !shot || data?.id !== shot.id) return;
      this.pending = null;
      this.ms += ((data.ms || 0) - this.ms) * 0.2;
      if (data.view) this.failures = 0; else if (data.error && ++this.failures >= TRIES) this.#fail();
      this.onView(data.view, shot.mark, performance.now() / 1000);
    };
    worker.onerror = () => { if (worker === this.worker) this.#fail(); };
  }

  /** Une panne passagère (mémoire, chaleur) ne doit pas priver tout un trajet de l'analyse : on réessaie toujours. */
  #fail() { this.failures++; this.stop(); this.sentAt = performance.now() + (this.failures >= TRIES ? REST : 1000 * this.failures); }

  stop() { this.worker?.terminate(); this.worker = null; this.pending = null; }
  /** Nouveau départ : on redonne sa chance à l'analyse. */
  reset() { this.stop(); this.failures = 0; this.ms = 0; this.sentAt = -Infinity; }
}
