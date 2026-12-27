// Projection perspective. Caméra {x, y, h, yaw, pitch, roll, f, cx, cy} ; écran : y vers le bas.
// roll (facultatif) positif quand l'horizon penche vers le bas à droite de l'écran.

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
  const r = dx * cy - dy * sy;
  const u = dz * cp - forward * sp;
  const d = forward * cp + dz * sp;
  if (!cam.roll) return { r, u, d };
  const cr = Math.cos(cam.roll);
  const sr = Math.sin(cam.roll);
  return { r: r * cr + u * sr, u: u * cr - r * sr, d };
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

/** Ordonnée de l'horizon à l'abscisse x (centre par défaut) ; une caméra levée (pitch > 0) le fait descendre à l'écran. */
export function horizonY(cam, x = cam.cx) {
  const roll = cam.roll || 0;
  return cam.cy + (cam.f * Math.tan(cam.pitch)) / Math.cos(roll) + (x - cam.cx) * Math.tan(roll);
}

/** Point de fuite d'une route droite et plate vue avec un lacet yaw (caméra vers la droite de la route : positif). */
export function vanishingPoint(cam, yaw = cam.yaw) {
  const roll = cam.roll || 0;
  const d = Math.cos(yaw) * Math.cos(cam.pitch);
  const r = -Math.sin(yaw) / d;
  const u = -Math.tan(cam.pitch);
  return {
    x: cam.cx + cam.f * (r * Math.cos(roll) + u * Math.sin(roll)),
    y: cam.cy - cam.f * (u * Math.cos(roll) - r * Math.sin(roll)),
  };
}

/** Inverse de vanishingPoint : {pitch, yaw} de la caméra d'après le point de fuite de la route et le roulis. */
export function poseFromVanishing(cam, x, y, roll = 0) {
  const a = (x - cam.cx) / cam.f;
  const b = (cam.cy - y) / cam.f;
  const r = a * Math.cos(roll) - b * Math.sin(roll);
  const u = a * Math.sin(roll) + b * Math.cos(roll);
  const pitch = Math.atan(-u);
  return { pitch, yaw: -Math.atan(r * Math.cos(pitch)) };
}

/** Focale en pixels pour un champ de fovDeg degrés sur le grand côté de l'image. */
export function focal(longSidePx, fovDeg) {
  return longSidePx / 2 / Math.tan((fovDeg * Math.PI) / 360);
}
