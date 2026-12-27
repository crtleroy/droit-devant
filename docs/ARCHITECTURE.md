# Architecture de Droit Devant

GPS sans carte : le téléphone est fixé au pare-brise, l'écran montre la route filmée en direct et
l'itinéraire est peint dessus. Application web statique, modules ES, aucune dépendance, aucun build.

## Principes

1. **Le recalage vient de l'itinéraire, pas du GPS brut.** Un GPS de téléphone se trompe de plusieurs
   mètres de côté : dessiné tel quel, le tracé sauterait d'un trottoir à l'autre. On projette donc la position
   sur l'itinéraire, on avance à l'estime entre deux points GPS (1 Hz), et le cap fusionne gyroscope,
   cap GPS et direction de la route.
2. **La démo passe par la même chaîne que le réel.** Le simulateur fabrique une réponse au format OSRM,
   des points GPS bruités à 1 Hz et un gyroscope. Le tracé de la démo a donc les défauts du vrai.
3. **Rien ne doit cacher la route.** Tapis translucide, aucun panneau au centre de l'écran.
4. **Aucune image n'est envoyée.** Collecte désactivée par défaut, stockée sur le téléphone, effaçable.

## Unités et repères

Mètres, secondes, m/s. Cap en radians, 0 = nord, positif dans le sens horaire. Repère local : x = est, y = nord, z = haut.
Caméra : `{x, y, h, yaw, pitch, f, cx, cy}` ; `pitch` positif vers le haut, `f` en pixels CSS.

## Contrat des modules

`js/geo.js` (pur)
- `distance(a, b)` haversine, points `{lat, lon}` ; `angleDiff(a, b)` = a - b ramené dans [-π, π]
- `toLocal(origin, p) -> {x, y}` ; `toLatLon(origin, {x, y}) -> {lat, lon}`

`js/route.js` (pur)
- `parseOsrm(json) -> Route` (premier itinéraire OSRM, `geometries=geojson`, `steps=true`, `overview=full`)
- `Route` : `length`, `duration`, `steps[]`, `destination {lat, lon}`, polyligne densifiée (~2 m) et lissée (~±9 m) aux angles
  - `pointAt(s) -> {lat, lon, heading}`
  - `snap({lat, lon}, sHint?) -> {s, lateral}` : recherche locale autour de sHint, globale sans lui ; lateral en m, positif à droite
  - `ahead(s, dist, laneOffset) -> [{x, y, s}]` : repère local centré sur le véhicule (point en s, décalé de laneOffset à droite)
- `steps[i] = {s, kind: 'turn'|'fork'|'merge'|'roundabout'|'arrive', angle, exit?, name, text, voice}` ; `angle` en radians
  (0 tout droit, positif à droite, ±π demi-tour). `text` court (« À droite »), `voice` phrase complète sans la distance.
  Les étapes sans décision (depart, new name / continue tout droit) sont omises.
- `formatDistance(m)` (« 120 m », « 1,4 km »), `speakDistance(m)` (« 200 mètres »)

`js/tracker.js` (pur)
- `new Tracker(route)` ; `.fix({lat, lon, accuracy, speed, heading})` (speed/heading peuvent être null ; heading en radians)
- `.rotate(dYaw)` incrément de cap du gyroscope ; `.predict(dt)` ; état : `s, speed, heading, offRoute, arrived`
- `.next() -> {step, distance} | null` ; `.remaining() -> {distance, duration}`
- `.doubt` : deux points GPS de suite que l'itinéraire n'explique pas (virage raté, mauvaise rue) ; `.suspect` dès le premier ;
  `.wrongWay` : contresens confirmé ; `.gap` : distance du dernier point au tracé. En cas de doute, l'interface n'affiche ni n'annonce rien
- offRoute seulement après 3 points consécutifs trop loin (max(35 m, 2 x précision))

`js/projection.js` (pur)
- `project(cam, x, y, z) -> {x, y, depth} | null` ; `projectPolygon(cam, pts3d) -> pts2d[]` avec découpe au plan proche (0,3 m)
- `horizonY(cam)` ; `focal(longSidePx, fovDeg)`

`js/overlay.js`
- `drawOverlay(ctx, {cam, tracker, laneOffset, width, height, time})` : tapis presque transparent à bords blancs doublés de bleu, chevrons espacés
  posé sur la chaussée, estompé environ 25 m après la prochaine manœuvre (sinon il passe à travers les immeubles) ; à la manœuvre,
  balise française type J4 (panneau bleu, chevrons blancs dans le sens du virage) dressée dans la scène ; repère de destination.

`js/sim.js`
- `new Sim(seed?)` : ville fictive en damier, parcours avec virages gauche et droite, ~1 km, conduite à droite (décalage 1,9 m)
- `.osrm` réponse au format OSRM ; `.step(dt)` ; `.pose {x, y, yaw, speed}` ; `.takeFix()` point GPS bruité à 1 Hz ou null ;
  `.takeRotation()` incrément gyro depuis le dernier appel ; `.done` ; `.reset()`
- `.draw(ctx, cam, width, height)` : rue de ville crédible, de jour, 60 i/s visés sur téléphone ; cam prend x, y, yaw de `.pose`
- la logique (hors draw) fonctionne sous Node

`js/services.js` : `searchPlaces(texte, près?) -> [{label, detail, lat, lon}]` (Photon) ; `fetchRoute(de, vers) -> json` (OSRM public ; en roulant, impose le sens de départ via `bearings`,
  puis réessaie sans si OSRM refuse)
`js/sensors.js` : caméra arrière, GPS, orientation (cap relatif et tangage), wake lock ; permissions iOS demandées dans le geste
`js/collect.js` : `shouldCapture` (pur : tous les 25 m, en mouvement), stockage IndexedDB plafonné avec repli mémoire, lister, tout effacer
`js/app.js`, `index.html`, `css/style.css` : écrans, HUD, réglages, voix
`fonts/` : Overpass servie localement (OFL), aucun appel à un tiers
`js/config.js` : `DEMO_ONLY`
