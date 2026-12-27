// Services publics : recherche d'adresse (Photon) et itinéraire (OSRM). Rien d'autre ne sort du téléphone.
const PHOTON = 'https://photon.komoot.io/api/';
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';

/** Erreur avec une cause exploitable par l'interface : 'network', 'busy' ou 'noroute'. */
export class ServiceError extends Error {
  constructor(kind, message = kind) { super(message); this.name = 'ServiceError'; this.kind = kind; }
}

async function getJson(url, { signal, timeout = 12000 } = {}) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  const timer = setTimeout(stop, timeout);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    // OSRM répond 400 avec un code JSON utile (« NoRoute ») : on lit le corps avant de juger le statut.
    const json = await res.json().catch(() => null);
    if (!json || (!res.ok && !json.code)) throw new ServiceError('busy', `HTTP ${res.status}`);
    return json;
  } catch (e) {
    if (signal?.aborted) throw new DOMException('Annulé', 'AbortError');
    throw e instanceof ServiceError ? e : new ServiceError('network', e.message);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Transforme une réponse Photon en liste affichable. Pur. */
export function parsePhoton(json) {
  const seen = new Set();
  const out = [];
  for (const f of json?.features ?? []) {
    const [lon, lat] = f?.geometry?.coordinates ?? [];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const p = f.properties ?? {};
    const address = [p.housenumber, p.street].filter(Boolean).join(' ');
    const label = p.name || address || p.city || p.county;
    if (!label) continue;
    const town = [p.postcode, p.city || p.town || p.village].filter(Boolean).join(' ');
    const detail = [p.name && address !== p.name ? address : '', town !== label ? town : '',
      town ? '' : p.state, p.country !== 'France' ? p.country : '']
      .filter((x) => x && x !== label).join(', ');
    const key = `${label}|${detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, detail, lat, lon });
  }
  return out;
}

export async function searchPlaces(texte, pres, { signal } = {}) {
  const q = new URLSearchParams({ q: texte.trim(), limit: '5', lang: 'fr' });
  if (pres) { q.set('lat', pres.lat.toFixed(3)); q.set('lon', pres.lon.toFixed(3)); }
  return parsePhoton(await getJson(`${PHOTON}?${q}`, { signal, timeout: 8000 }));
}

/** Contrainte de départ : dans le sens où la voiture roule, à 60° près. Vide si le cap n'est pas fiable. Pur. */
export function bearingsParam({ heading, speed }) {
  if (!Number.isFinite(heading) || !(speed > 3)) return '';
  return `&bearings=${((Math.round((heading * 180) / Math.PI) % 360) + 360) % 360},60;`;
}

/** de : {lat, lon, heading?, speed?}, cap en radians et vitesse en m/s. */
export async function fetchRoute(de, vers, { signal } = {}) {
  const bearings = bearingsParam(de);
  if (bearings) {
    try { return await askRoute(de, vers, bearings, signal); } catch (e) {
      // Aucune route dans ce sens, ou paramètre refusé : mieux vaut un demi-tour que rien.
      if (e.kind !== 'noroute' && e.kind !== 'busy') throw e;
    }
  }
  return askRoute(de, vers, '', signal);
}

async function askRoute(de, vers, extra, signal) {
  const pt = (p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;
  const json = await getJson(`${OSRM}${pt(de)};${pt(vers)}?overview=full&geometries=geojson&steps=true${extra}`, { signal });
  if (json.code && json.code !== 'Ok') {
    throw new ServiceError(/^No(Route|Segment)$/.test(json.code) ? 'noroute' : 'busy', json.code);
  }
  if (!json.routes?.length) throw new ServiceError('noroute');
  return json;
}
