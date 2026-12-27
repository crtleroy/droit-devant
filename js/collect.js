// Collecte d'images de la route : désactivée par défaut, stockée sur le téléphone, jamais envoyée.
export const CAPTURE_EVERY = 25; // mètres
const MAX_DB = 400;
const MAX_MEMORY = 60;
const WIDTH = 960;

/** Faut-il prendre une image maintenant ? Pur. Distances cumulées en mètres, vitesse en m/s. */
export function shouldCapture({ enabled, travelled, lastAt, speed }) {
  return !!enabled && speed > 1 && (lastAt === null || lastAt === undefined || travelled - lastAt >= CAPTURE_EVERY);
}

const done = (req) => new Promise((ok, ko) => { req.onsuccess = () => ok(req.result); req.onerror = () => ko(req.error); });
const finished = (tx) => new Promise((ok, ko) => { tx.oncomplete = ok; tx.onabort = tx.onerror = () => ko(tx.error); });

/** Stockage plafonné : les plus anciennes partent en premier. Repli en mémoire si IndexedDB est interdit. */
export class ImageStore {
  constructor({ maxDb = MAX_DB, maxMemory = MAX_MEMORY } = {}) {
    this.maxDb = maxDb; this.maxMemory = maxMemory;
    this.memory = []; this.nextId = 1; this.queue = Promise.resolve();
    this.ready = this.#open();
  }
  async #open() {
    try {
      const req = globalThis.indexedDB.open('droit-devant', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('images', { keyPath: 'id', autoIncrement: true });
      this.db = await done(req);
      this.db.onversionchange = () => this.db.close();
    } catch { this.db = null; }
  }
  /** false : les images disparaîtront à la fermeture de la page. */
  async persistent() { await this.ready; return !!this.db; }

  // Les opérations passent une par une, pour que « Tout effacer » efface vraiment tout.
  #run(fn) { const p = this.queue.then(() => this.ready).then(fn); this.queue = p.catch(() => {}); return p; }

  add(blob, meta = {}) {
    return this.#run(async () => {
      const item = { ...meta, time: meta.time ?? Date.now(), blob };
      if (this.db) {
        try {
          const tx = this.db.transaction('images', 'readwrite');
          const end = finished(tx);
          tx.objectStore('images').add(item);
          await end;
          await this.#trim(this.maxDb);
        } catch {
          await this.#trim(Math.floor(this.maxDb / 2)).catch(() => {}); // plus de place : on libère la moitié
        }
      } else {
        this.memory.push({ ...item, id: this.nextId++ });
        if (this.memory.length > this.maxMemory) this.memory.shift();
      }
    });
  }
  async #trim(max) {
    const tx = this.db.transaction('images', 'readwrite');
    const end = finished(tx);
    const store = tx.objectStore('images');
    const keys = await done(store.getAllKeys());
    if (keys.length > max) store.delete(IDBKeyRange.upperBound(keys[keys.length - max - 1]));
    await end;
  }
  count() {
    return this.#run(() => (this.db ? done(this.db.transaction('images').objectStore('images').count()) : this.memory.length));
  }
  /** Les plus récentes d'abord. */
  list(limit = 60) {
    return this.#run(async () => {
      if (!this.db) return this.memory.slice(-limit).reverse();
      const store = this.db.transaction('images').objectStore('images');
      const keys = await done(store.getAllKeys());
      if (!keys.length) return [];
      const range = IDBKeyRange.lowerBound(keys[Math.max(0, keys.length - limit)]);
      return (await done(this.db.transaction('images').objectStore('images').getAll(range))).reverse();
    });
  }
  clear() {
    return this.#run(async () => {
      this.memory = [];
      if (!this.db) return;
      const tx = this.db.transaction('images', 'readwrite');
      const end = finished(tx);
      tx.objectStore('images').clear();
      await end;
    });
  }
}

/** Copie réduite d'une vidéo ou d'un canvas en JPEG. La copie est immédiate, seule la compression attend. */
export function grab(source) {
  const w = source.videoWidth || source.width, h = source.videoHeight || source.height;
  if (!w || !h) return Promise.resolve(null);
  const k = Math.min(1, WIDTH / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.7));
}
