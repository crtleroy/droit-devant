# Architecture de Droit Devant

GPS sans carte : le téléphone est fixé au pare-brise, l'écran montre la route filmée en direct et
l'itinéraire est peint dessus. Application web statique, modules ES, aucune dépendance, aucun build.

## Principes

0. **L'image commande, les capteurs secondent** (à partir de la version 4). Premier essai réel, téléphone tenu en main sur
   autoroute : le tracé flottait au-dessus ou au-dessous de la route. La position de la route à l'écran vient donc de l'analyse
   de l'image ; les capteurs font le lien entre deux analyses ; l'itinéraire dit seulement où aller.
1. **La position le long du trajet vient de l'itinéraire, pas du GPS brut.** Un GPS de téléphone se trompe de plusieurs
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
- Carrefours : `steps[i].lanes` = voies de gauche à droite `{valid, indications}` ou null ; `branches` = angles des autres sorties
  permises, par rapport au sens d'arrivée ; `out` = angle de la nôtre ; `clearance` = distance au carrefour voisin. Données OSM,
  souvent absentes, toujours indicatives. `lanePhrase`, `speakLanes`, `approachDistance(vitesse)` (120 m en ville, 800 m sur voie rapide)
- `formatDistance(m)` (« 120 m », « 1,4 km »), `speakDistance(m)` (« 200 mètres »)

`js/tracker.js` (pur)
- `new Tracker(route)` ; `.fix({lat, lon, accuracy, speed, heading})` (speed/heading peuvent être null ; heading en radians)
- `.rotate(dYaw)` incrément de cap du gyroscope ; `.predict(dt)` ; état : `s, speed, heading, offRoute, arrived`
- `.next() -> {step, distance} | null` ; `.remaining() -> {distance, duration}`
- `.doubt` : deux points GPS de suite que l'itinéraire n'explique pas (virage raté, mauvaise rue) ; `.suspect` dès le premier ;
  `.wrongWay` : contresens confirmé ; `.gap` : distance du dernier point au tracé. En cas de doute, l'interface n'affiche ni n'annonce rien
- `.pending` : fourche ou bretelle franchie dont la branche n'est pas confirmée (cap GPS, puis écart de position), au plus 350 m
- offRoute seulement après 3 points consécutifs trop loin (max(35 m, 2 x précision))

`js/projection.js` (pur)
- `project(cam, x, y, z) -> {x, y, depth} | null` ; `projectPolygon(cam, pts3d) -> pts2d[]` avec découpe au plan proche (0,3 m)
- `horizonY(cam)` ; `focal(longSidePx, fovDeg)`

`js/overlay.js`
- `drawOverlay(ctx, {cam, tracker, laneOffset, width, height, time, pose?, accuracy?, top?, tools?, guide?, pending?, ahead?, heading?, mask?})` : ligne lumineuse posée au sol
  (voir plus bas), autres branches du carrefour en gris barré, balise type J4 dressée dans la scène, repère de destination.
  `pose` = `PoseFuser.current` (parfaite par défaut), `accuracy` = précision du GPS, `top` = bas du bandeau, `mask` = `{canvas, matrix}`
- `buildPath`, `branchCertainty`, `roadHeading` : purs, testés

`js/sim.js`
- `new Sim(seed?)` : ville fictive en damier, parcours avec virages gauche et droite, ~1 km, conduite à droite (décalage 1,9 m)
- `.osrm` réponse au format OSRM ; `.step(dt)` ; `.pose {x, y, yaw, speed}` ; `.takeFix()` point GPS bruité à 1 Hz ou null ;
  `.takeRotation()` incrément gyro depuis le dernier appel ; `.done` ; `.reset()`
- `.draw(ctx, cam, width, height)` : rue de ville crédible, de jour, 60 i/s visés sur téléphone ; cam prend x, y, yaw de `.pose`
- la logique (hors draw) fonctionne sous Node

`js/services.js` : `searchPlaces(texte, près?) -> [{label, detail, lat, lon}]` (Photon) ; `fetchRoute(de, vers) -> json` (OSRM public ; en roulant, impose le sens de départ via `bearings`,
  puis réessaie sans si OSRM refuse)
`js/sensors.js` : caméra arrière (avec l'instant de prise de vue), GPS, orientation brute, wake lock ; permissions iOS demandées dans le geste
`js/collect.js` : `shouldCapture` (pur : tous les 25 m, en mouvement), stockage IndexedDB plafonné avec repli mémoire, lister, tout effacer
`js/app.js`, `index.html`, `css/style.css` : écrans, HUD, réglages, voix
`fonts/` : Overpass servie localement (OFL), aucun appel à un tiers
`js/config.js` : `DEMO_ONLY`

## Réalité augmentée (depuis la version 4)

Caméra : `{x, y, h, yaw, pitch, roll, f, cx, cy}` ; `roll` en radians, positif quand l'horizon penche vers le bas à droite de l'écran.
Tout le calcul d'image se fait sur le téléphone. Aucune image ne sort.

`js/vision.js` (pur, testable sous Node) et `js/vision-worker.js` (Web Worker, ne bloque jamais l'affichage)
- `new RoadVision()` ; `.analyze({data, width, height}, prior) -> RoadView`, image RGBA réduite de la zone VISIBLE à l'écran ;
  `prior = {horizonY, vanishX, roll, f}` en pixels de cette image, issu des capteurs (peut être faux de plusieurs degrés)
- `RoadView = {t, confidence, horizonY, vanishX, roll, lane, curvature, mask?}`, pixels de l'image analysée, `null` si inconnu
  - `confidence` 0..1 ; en dessous de 0,4 l'affichage ignore le résultat
  - `lane = {left, right, confidence}` : bords de la voie du véhicule au sol, mètres à droite de l'axe caméra
    (left < 0 < right en général) pour une hauteur de caméra de 1,3 m ; un seul bord peut être connu
  - `curvature` en 1/m, positive à droite, valable sur ~10-50 m
  - `edges = {fromLeft, fromRight, confidence}` : rang de la voie depuis chaque bord continu de la chaussée, null si ce bord n'est pas vu
  - `ahead = {distance, confidence}` : arrière du véhicule qui précède (ombre sous la caisse et flancs verticaux), ou null
  - `mask = {data: Uint8Array, width, height}` facultatif : 255 = chaussée visible, 0 = autre (véhicule, piéton, capot)
- worker : reçoit `{id, bitmap, prior}`, répond `{id, view, ms}` ; une seule image en vol ; cadence visée 10 à 15 Hz

`js/pose.js` (pur)
- `devicePose(alpha, beta, gamma, screenAngle) -> {heading, pitch, roll}` instantané, téléphone tenu en main compris
- `.mark(t, {f, cx, cy})` fige capteurs et route à la prise de vue ; `.prior(mark)` = attente des capteurs SEULS (l'analyse retient
  elle-même son écart avec eux ; lui donner la pose corrigée le compterait deux fois) ; `.expected(mark)` = tout compris ;
  `.road({heading, turning, moving}, t)` à chaque image ; `.shift` = retard de la vidéo, mesuré en marche
- Le téléphone étant en main, sa rotation n'alimente jamais le `Tracker` en réel (en démo, si : gyroscope de voiture simulé)
- `new PoseFuser()` ; `.sensors(pose, t)` ; `.vision(view, camAuMomentDeLImage, t)` ; `.current(t) -> {pitch, roll, yawToRoad, laneCenter, laneWidth, curvature, quality}`
  L'image corrige l'écart entre capteurs et route ; elle est comparée à la pose de l'instant de la capture, pas à celle de l'arrivée du résultat.

`js/vision-loop.js` : `new VisionLoop({onView})` ; `.tick(...)` à chaque image ; une image en vol, cadence adaptée à la durée du calcul,
après trois pannes de suite, pause de 30 s puis nouvel essai : entre-temps le guidage continue sur les capteurs. Tous les imports et le worker portent le même `?v=`.

`js/lanes.js` (pur) : `new LaneGuide()` ; `.view(roadView, t)` ; `.update({step, distance, speed}, t) -> {state, side, fast}`
- `state` : `free` (rien à vérifier), `good`, `doubt`, `bad`, `late` (plus le temps de se rabattre). `side` : côté où se rabattre
- Sur voie rapide (`fast`), la bretelle n'est peinte que dans l'état `good` ; sinon la ligne pâlit, reste dans sa voie et s'arrête
  avant la séparation. `late` affiche et dit « Continuez, on recalcule ». En ville, jamais de flèche vers la gauche (voies d'en face)
- Après la fourche, `Tracker.pending` garde la ligne pâle et la consigne suivante en attente

Téléphone baissé puis relevé : `PoseFuser.current().lost` et `quality = 0` jusqu'à relecture de la route (6 s au plus), rien n'est peint.
La courbure vue dans l'image est bornée autour de celle de l'itinéraire, d'autant plus près que l'on roule vite.

Carrefour : la branche n'est désignée au sol que si les branches et les carrefours voisins sont plus écartés que la précision du GPS ;
sinon elle s'estompe, le panneau et les voies restent. On ne dit jamais dans quelle voie se trouve la voiture ; on montre seulement de quel côté aller.

Tracé : une ligne posée au sol comme dans un jeu vidéo, centrée sur la voie détectée, qui suit la courbure vue dans l'image
puis rejoint la forme de l'itinéraire au loin ; elle commence devant le capot, s'arrête à l'horizon, et passe derrière les véhicules
si un masque existe. Si l'image est illisible, elle s'affine et s'estompe au lieu d'affirmer une position fausse.
