# Droit Devant : consignes de travail

- Projet en français : interface, documentation et commentaires.
- Pour tout développement conséquent, travailler en multi-agent arborescent : l'agent principal
  fixe le contrat (`docs/ARCHITECTURE.md`), délègue des lots indépendants, et ne garde que les conclusions.
- Toujours prévoir au moins un agent testeur qui se met à la place de l'utilisateur, pilote la vraie
  application dans un navigateur, et cherche à contredire les choix faits. Corriger, puis refaire tester.
- Aucune image de la route ne quitte le téléphone tant que le floutage visages/plaques n'existe pas.
- Tests : `npm test`.
