# Droit Devant

Un GPS sans carte. Le téléphone est fixé au pare-brise, l'écran montre la route filmée en direct,
et l'itinéraire est peint dessus.

Prototype expérimental. Le conducteur reste seul maître de sa conduite : les panneaux, le code de la route
et ce que l'on voit à travers le pare-brise passent toujours avant l'écran. Réglages et saisie à l'arrêt,
ou par un passager.

- Aucune image de la route n'est envoyée : elles restent sur le téléphone, et la collecte est désactivée par défaut.
- La recherche de destination passe par Photon et le calcul d'itinéraire par OSRM (serveurs publics de démonstration,
  réservés à un usage non commercial). Ils reçoivent la destination et la position de départ.
- Données cartographiques : © les contributeurs d'OpenStreetMap.

## Limites connues

- Essais en ville uniquement, avec un passager qui tient le téléphone. Pas d'autoroute : une sortie ratée est détectée trop tard.
- Une série de caps GPS faux peut déclencher à tort « Faites demi-tour ».
- Le panneau virtuel peut masquer un piéton sur le trottoir du côté où l'on tourne.
- Jamais testé sur un vrai téléphone avant cette première version.

## Essayer sur un ordinateur

    npm start      # http://localhost:8080
    npm test
