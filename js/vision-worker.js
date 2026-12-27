// Lecture de la route hors du fil d'affichage.
// Reçoit {id, bitmap, prior} (ou {id, image: ImageData, prior} si OffscreenCanvas manque), répond {id, view, ms}.
// {reset: true} oublie le suivi. En cas d'échec : view = null et `error`, l'affichage continue sur les capteurs.
import { RoadVision } from './vision.js?v=5';

const vision = new RoadVision();
let canvas = null;
let ctx = null;

function pixels(bitmap) {
  const { width, height } = bitmap;
  if (!canvas || canvas.width !== width || canvas.height !== height) {
    canvas = new OffscreenCanvas(width, height);
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  }
  ctx.drawImage(bitmap, 0, 0);
  return ctx.getImageData(0, 0, width, height);
}

self.onmessage = ({ data }) => {
  if (data.reset) vision.reset();
  const { id, bitmap, image, prior } = data;
  if (!bitmap && !image) return;
  const start = performance.now();
  try {
    const view = vision.analyze(image ?? pixels(bitmap), prior);
    self.postMessage({ id, view, ms: performance.now() - start });
  } catch (e) {
    self.postMessage({ id, view: null, ms: performance.now() - start, error: String(e?.message ?? e) });
  } finally {
    bitmap?.close?.();
  }
};
