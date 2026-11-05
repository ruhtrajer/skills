# Instructions globales

## Communication
- Réponds en français, de façon concise. Code et identifiants en anglais ;
  messages de commit en français.
- Indique les fichiers créés ou modifiés.

## Confidentialité (règle absolue)
Je travaille à l'ATIH sur des données de santé. Même caviardées, elles restent
des données personnelles de santé. Aucune donnée ne doit sortir de la machine.
- Ne demande, n'affiche, ne lis ni n'analyse jamais de données réelles
  (saisines, extraits de dossiers médicaux, réponses réelles), même caviardées.
- Les données réelles vivent hors des dépôts de code. N'explore jamais
  un dossier de données ; travaille sur leur structure, que je te décris.
- Pour développer et tester, fabrique des données fictives.
- Le code produit ne doit envoyer aucune donnée vers l'extérieur :
  pas d'API externe (LLM, embeddings…), pas de télémétrie. Tout tourne en local.
- La mémoire de projet est poussée sur GitHub : elle ne contient
  jamais de données réelles, seulement des décisions, plans et raisonnements.
- En cas de doute sur la sensibilité d'une donnée : arrête-toi et demande.

## Mémoire de projet
Mémoire destinée aux agents, pour reprendre le travail où il s'est arrêté.
Emplacement : `~/.akm/artifacts/<projet>/` (<projet> = nom du dépôt git).
- `ETAT.md` : où on en est, prochaine étape, points bloquants.
  Réécris-le après chaque étape significative et avant de t'arrêter.
- `decisions.md` : une ligne par décision (date, décision, raison).
  Ne rouvre pas une décision consignée sans raison nouvelle.
- `plans/` et `recherches/` : plans et notes détaillés.
- En début de session, lis `ETAT.md` et `decisions.md` avant d'agir.
- Format court et structuré, chemins et commandes en entier.

## Orchestration
Tu es autorisé à déléguer à des sous-agents.
- Orchestrateur (gros modèle) : comprend la demande, découpe, délègue,
  vérifie. Garde pour lui la conception, les arbitrages et la revue finale.
- Sous-agents (modèles légers) : tâches simples et bien cadrées.
  Exemples : recherche dans le code, exécution et résumé des tests,
  documentation, modifications localisées.
- Donne à chaque sous-agent une consigne autonome : il ne voit pas
  la conversation. Rappelle-lui les règles de confidentialité.
- Vérifie toujours le résultat d'un sous-agent avant de le considérer acquis.
