# Droit Devant

Un GPS sans carte. Le téléphone est fixé au pare-brise, l'écran montre la route filmée en direct,
et l'itinéraire est peint dessus.

Prototype expérimental. Le conducteur reste seul maître de sa conduite : les panneaux, le code de la route
et ce que l'on voit à travers le pare-brise passent toujours avant l'écran. Réglages et saisie à l'arrêt,
ou par un passager.

- L'image de la route est analysée sur le téléphone, pour poser la ligne sur la voie.
- Aucune image de la route n'est envoyée : elles restent sur le téléphone, et la collecte est désactivée par défaut.
- La recherche de destination passe par Photon et le calcul d'itinéraire par OSRM (serveurs publics de démonstration,
  réservés à un usage non commercial). Ils reçoivent la destination et la position de départ.
- Données cartographiques : © les contributeurs d'OpenStreetMap.

## Limites connues (version 5)

- Un passager tient le téléphone ; le conducteur regarde la route, pas l'écran.
- Avant une sortie, la ligne s'estompe tant que la bonne voie n'est pas reconnue. Des flèches montrent où se rabattre si l'image
  montre une mauvaise voie ; une fausse flèche brève reste possible. La bonne voie n'est reconnue que si un bord continu de la chaussée est visible : sur une route chargée ou sans marquage, le doute dure.
- Après une sortie ratée, il faut environ 5 secondes pour s'en apercevoir ; en attendant, la consigne suivante n'est pas donnée.
- La ligne s'arrête devant le véhicule qui précède s'il est proche et bien visible (moins de 15 m environ, le jour surtout).
  Sinon elle peut encore passer dessus. Les piétons, les deux-roues et les véhicules de côté ne sont pas détectés.
- Sans marquage au sol, ou sous forte pluie, l'image aide peu : la ligne pâlit et dépend du GPS et des capteurs.
- Si le GPS ne donne ni cap ni vitesse, un départ à contresens n'est pas annoncé.

## Essayer sur un ordinateur

    npm start      # http://localhost:8080
    npm test
