// Projection perspective. Caméra {x, y, h, yaw, pitch, f, cx, cy} ; écran : y vers le bas.

export const NEAR = 0.3; // plan proche, en mètres

/** Repère monde -> repère caméra : r = droite, u = haut, d = profondeur. */
function toCamera(cam, x, y, z) {
  const dx = x - cam.x;
  const dy = y - cam.y;
  const dz = z - cam.h;
  const sy = Math.sin(cam.yaw);
  const cy = Math.cos(cam.yaw);
  const sp = Math.sin(cam.pitch);
  const cp = Math.cos(cam.pitch);
  const forward = dx * sy + dy * cy;
  return {
    r: dx * cy - dy * sy,
    u: dz * cp - forward * sp,
    d: forward * cp + dz * sp,
  };
}

const toScreen = (cam, c) => ({
  x: cam.cx + (cam.f * c.r) / c.d,
  y: cam.cy - (cam.f * c.u) / c.d,
  depth: c.d,
});

/** Point du monde -> écran, ou null s'il est derrière le plan proche. */
export function project(cam, x, y, z = 0) {
  const c = toCamera(cam, x, y, z);
  return c.d < NEAR ? null : toScreen(cam, c);
}

/** Polygone {x, y, z}[] -> points écran, découpé au plan proche ; [] s'il est entièrement derrière. */
export function projectPolygon(cam, pts3d) {
  const out = [];
  const n = pts3d.length;
  if (!n) return out;
  const cams = pts3d.map((p) => toCamera(cam, p.x, p.y, p.z || 0));
  let a = cams[n - 1];
  for (const b of cams) {
    if (a.d >= NEAR !== b.d >= NEAR) {
      const t = (NEAR - a.d) / (b.d - a.d);
      out.push(toScreen(cam, { r: a.r + t * (b.r - a.r), u: a.u + t * (b.u - a.u), d: NEAR }));
    }
    if (b.d >= NEAR) out.push(toScreen(cam, b));
    a = b;
  }
  return out;
}

/** Ordonnée de l'horizon ; une caméra levée (pitch > 0) le fait descendre à l'écran. */
export function horizonY(cam) {
  return cam.cy + cam.f * Math.tan(cam.pitch);
}

/** Focale en pixels pour un champ de fovDeg degrés sur le grand côté de l'image. */
export function focal(longSidePx, fovDeg) {
  return longSidePx / 2 / Math.tan((fovDeg * Math.PI) / 360);
}
