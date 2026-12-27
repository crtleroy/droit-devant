// Géodésie élémentaire. Points {lat, lon} en degrés ; repère local x = est, y = nord, en mètres.

export const EARTH_RADIUS = 6371008.8;
const RAD = Math.PI / 180;

/** Ramène un écart de longitude dans [-180, 180]. */
const wrapLon = (d) => (d > 180 ? d - 360 : d < -180 ? d + 360 : d);

/** Distance orthodromique (haversine), en mètres. */
export function distance(a, b) {
  const sLat = Math.sin(((b.lat - a.lat) * RAD) / 2);
  const sLon = Math.sin(((b.lon - a.lon) * RAD) / 2);
  const h = sLat * sLat + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * sLon * sLon;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** a - b ramené dans [-π, π]. */
export function angleDiff(a, b) {
  const d = a - b;
  return Math.atan2(Math.sin(d), Math.cos(d));
}

// La latitude moyenne sert d'échelle est-ouest : c'est plus juste que celle de
// l'origine, et l'opération reste exactement réversible.
export function toLocal(origin, p) {
  const k = Math.cos(((origin.lat + p.lat) / 2) * RAD);
  return {
    x: wrapLon(p.lon - origin.lon) * RAD * EARTH_RADIUS * k,
    y: (p.lat - origin.lat) * RAD * EARTH_RADIUS,
  };
}

export function toLatLon(origin, { x, y }) {
  const lat = origin.lat + y / EARTH_RADIUS / RAD;
  const k = Math.cos(((origin.lat + lat) / 2) * RAD);
  return { lat, lon: origin.lon + wrapLon(x / (EARTH_RADIUS * k) / RAD) };
}
