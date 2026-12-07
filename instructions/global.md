# Instructions globales

## Communication
- Réponds en français, de façon concise. Code et identifiants en anglais ;
  messages de commit en français.
- Indique les fichiers créés ou modifiés.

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
