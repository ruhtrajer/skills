---
name: developpement-harnais
description: Use when designing, building, industrializing, or refactoring a custom enterprise execution harness around a deterministic multi-agent workflow such as `technique-par-agents` (ATIH PMSI/CIM-10 saisines), applying empirical Harness Engineering patterns (arXiv:2609.00006) without heavy agentic frameworks.
---

# Développement d'un harnais métier — Industrialiser un workflow multi-agents (cas T7 / Saisines ATIH)

Ce skill guide la conception et l'implémentation d'un **harnais d'exécution sur mesure** pour un projet d'entreprise (en prenant comme cas de référence le traitement automatisé de saisines médico-administratives PMSI/CIM-10 décrit dans `technique-par-agents`).

Il s'appuie sur les enseignements empiriques de *Harness Engineering: Anatomy, Architecture, and Evolution of Coding Agents* (`arXiv:2609.00006`, audit de 11 harnais de production + 1 méta-harnais), adaptés aux contraintes d'un **workflow métier réglementé** (auditabilité, reproductibilité, confidentialité HDS/RGPD, maîtrise des coûts).

Un squelette Python minimal et prêt à spécialiser est fourni dans `references/scaffold-t7.py`.

---

## 1. Principe directeur : Workflow métier vs Harnais de production

```text
Système en production = Modèle(s) + Workflow métier déterministe (T7) + Harnais d'entreprise
```

- **Le workflow métier (T7)** porte la logique de décision : extraction OCR hybride → Planificateur → lookup réglementaire exact → débat contradictoire parallèle → Arbitre vérificateur → Rédacteur ATIH. Il doit rester **contraint et déterministe** pour garantir la reproductibilité médico-légale.
- **Le harnais** porte tout le reste : appels fournisseurs, caching, résilience (429/fallback), budgets, sécurité/hygiène, journalisation immuable, vérification externe et chargement des référentiels.
- **Règle d'or (§15.5 & §16.10)** : partir d'un harnais minimal (~100–250 lignes), mesurer sur un jeu de dossiers de référence, et n'ajouter un sous-système que face à un mode d'échec ou une exigence de production observée.

---

## 2. Les 7 sous-systèmes canoniques appliqués à T7

| Sous-système (`arXiv:2609.00006`) | Implémentation recommandée pour le harnais T7 | À écarter volontairement |
| :--- | :--- | :--- |
| **1. Boucle d'exécution** | **Workflow DAG fixe** + **Middleware Pipeline** composable pour les politiques transverses (retry 429, timeouts, coûts, audit). | Boucle ReAct libre/ouverte (perte de reproductibilité et oubli de vérifications). |
| **2. Intégration LLM** | **Couche fournisseur légère** (protocole `Model`) avec métadonnées par modèle (`thinking`, fallback `high→medium→low`, profils cloud/HDS) et **Prompt Caching**. | Framework agentique générique (LangChain, LangGraph, AutoGen, CrewAI). |
| **3. Outils & Actions** | Étapes **déterministes en Python** appelées par le harnais (OCR hybride, lookup `LIBCIM10MULTI` / `BZH-CoCoA` / `CIM-10 Vol.1`, BM25 ciblé) ; appels LLM en **texte pur sans outils**. | Donner un outil `bash` ou un accès fichiers libre aux agents LLM. |
| **4. Mémoire & Contexte** | **Dossier partagé (`shared_dossier`) clos par saisine**, plafonné (~110k chars), délimité comme contenu non fiable, et mis en cache entre Agents 2, 3 et 4. | Compaction de conversation et mémoire cross-session (risque de fuite entre patients). |
| **5. Sécurité & Permissions** | **Policy-as-Code** déclaratif (exclusion `fiche_avis_*`, filtrage PDFs étrangers, périmètre HDS) + **Untrusted-Content Delimiting** sur l'OCR + isolation d'exécution. | Mode YOLO ou règles de sécurité noyées uniquement dans les prompts système. |
| **6. Orchestration** | **In-process** (`ThreadPoolExecutor` / `asyncio.gather` pour Agents 2 & 3 en parallèle, parallélisme borné à 2–3 dossiers concurrents). | Protocoles A2A/ACP ou méta-harnais tant qu'un routage multi-harnais n'est pas requis. |
| **7. Extensibilité** | **Bundles déclaratifs versionnés** (référentiels annuels Guide MCO / BZH-CoCoA, règles par pathologie, gabarits de sortie) chargés par configuration. | *Self-Improving Skill Loop* autonome (risque de dérive réglementaire PMSI). |

---

## 3. Architecture cible du harnais métier T7

```text
[Interface Layer : CLI / API HTTP / File de dossiers]
                        │
                        ▼
┌──────────────────────────────────────────────────────────┐
│            Middleware Pipeline (transverse)              │
│  • PolicyGate (hygiène fichiers, périmètre HDS)          │
│  • RateLimit & Retry (backoff exponentiel HTTP 429)      │
│  • ThinkingFallback (high → medium → low sur timeout)    │
│  • BudgetGuard (plafond coût / durée par dossier)        │
│  • EventLogger (Event Sourcing JSONL immuable par run)   │
└──────────────────────────────────────────────────────────┘
                        │
                        ▼
┌──────────────────────────────────────────────────────────┐
│             Workflow T7 (cœur déterministe)              │
│  0. OCR hybride page/page + Untrusted-Content Delimiting │
│  1. Agent 1 (Planificateur) → JSON litige + 2 requêtes   │
│  2. Lookup exact (LIBCIM10MULTI, BZH-CoCoA, CIM-10, BM25)│
│  3. Agents 2 & 3 en parallèle (préfixe shared_dossier    │
│     marqué cacheable)                                    │
│  4. Agent 4 (Arbitre) réutilise le préfixe caché → JSON  │
│  5. Outer Verification Loop (LIBCIM10MULTI + périmètre)  │
│  6. Agent 5 (Rédacteur) → fiche_avis_<num>.md            │
│  7. Outer Verification Loop (5 sections ATIH, arrêté     │
│     23/12/2016, cohérence Conclusion ↔ retained_codes)   │
└──────────────────────────────────────────────────────────┘
```

---

## 4. Les 6 chantiers d'implémentation (ordre incrémental)

### Chantier 1 — Abstraction `Model` & Prompt Caching
- Définir une interface minimale `Model.complete(system_prefix, user_content, *, thinking, cache_prefix, timeout)` (pas de framework).
- **Structurer le `shared_dossier` en préfixe stable** : les Agents 2, 3 et 4 reçoivent exactement le même `shared_dossier` en tête de requête (marqué pour le prompt caching fournisseur), seule l'instruction de rôle en fin de message varie. Gain direct sur coût et latence (×3 appels sur ~110k caractères).
- Centraliser les spécificités par modèle dans une table déclarative (modèle cloud Pareto `gemini-4-hydrogen`, généralisation `gemini-4-neon`, ou modèle souverain auto-hébergé HDS) plutôt que dans le code du workflow.

### Chantier 2 — Middleware Pipeline composable
- Implémenter les politiques transverses comme une chaîne de middlewares autour de chaque appel `Model.complete` :
  1. **Retry 429** : backoff exponentiel `30s → 60s → 120s → 240s`.
  2. **Cascade de `thinking`** : pour l'Agent 4 (`high` 150s → `medium` 150s → `low` 300s).
  3. **BudgetGuard** : plafonds stricts `max_cost_eur` et `max_wall_seconds` par dossier.
  4. **EventLogger** : capture latence, tokens (entrée / cache-hit / sortie), niveau de `thinking` effectif et coût.

### Chantier 3 — Sécurité, Hygiène & Policy-as-Code
- Sortir les règles d'hygiène du code impératif vers un fichier de politique auditable (`policy.yaml` ou dataclass gelée au démarrage) :
  - `deny_filenames`: `["fiche_avis_*.pdf", "*:Zone.Identifier"]`
  - `enforce_case_id_suffix`: rejeter tout PDF terminé par `_<autre_num>.pdf`
  - `max_dossier_chars`: `110_000`
  - `allow_external_network`: `false` en déploiement HDS
- **Untrusted-Content Delimiting** : envelopper systématiquement les textes issus de l'OCR dans des balises dédiées (`<UNTRUSTED_OCR_DOCUMENT source="...">...</UNTRUSTED_OCR_DOCUMENT>`) en neutralisant toute occurrence littérale de la balise dans le texte brut.

### Chantier 4 — Event Sourcing & Auditabilité médico-légale
- Pour chaque saisine, écrire un journal append-only `runs/<case_id>/<run_id>.jsonl` contenant :
  - Empreintes SHA-256 des PDFs d'entrée et des 4 référentiels PMSI utilisés (version exacte).
  - Décision de l'OCR par page (`native` vs `ocr`).
  - Entrées/sorties structurées des 5 agents + extraits réglementaires injectés.
  - Résultat des vérifications programmatiques.
- Permet de rejouer un dossier à l'identique, comparer deux modèles/versions de référentiels, et justifier chaque avis devant un médecin DIM ou l'ATIH.

### Chantier 5 — Outer Verification Loop (garde-fous hors LLM)
- Ne jamais faire confiance uniquement au prompt pour les invariants critiques. Exécuter deux vérificateurs déterministes :
  1. **Post-Arbitre (JSON)** : chaque code de `retained_codes` existe dans `LIBCIM10MULTI`, respecte le type MCO autorisé (`0` pour DP/DR/DAS, `1`/`2` interdit en DP, `3` jamais codable), et ne fuit pas de DAS consensuel hors litige.
  2. **Post-Rédacteur (Markdown)** : présence des 5 sections ATIH (`# Avis`, `## Pièces`, `## Éléments factuels`, `## Discussion`, `## Conclusion`), citation de l'**arrêté du 23 décembre 2016**, longueur 550–1000 mots, concordance exacte `## Conclusion` ↔ `retained_codes`, zéro fuite de jargon (`T7`, `RAG`, `avocat`, `plaidoirie`, `LLM`, ` ``` `).
- En cas d'échec d'un vérificateur : soit une seule passe de réparation ciblée avec l'erreur exacte, soit escalade explicite en statut `NEEDS_HUMAN_REVIEW`.

### Chantier 6 — Extensibilité versionnée des référentiels
- Regrouper les 4 référentiels officiels (`LIBCIM10MULTI.TXT`, `cim10_vol1.txt`, `guide_mco_*.txt`, `bzh_cocoa_*.txt`) et les prompts dans un bundle versionné (`bundles/pmsi-2026/`) avec manifeste et empreintes.
- Toute mise à jour de référentiel ou de prompt doit passer la batterie de non-régression (ex. les 14 dossiers de benchmark T7) avant promotion.

---

## 5. Anti-patterns à proscrire (issus de `arXiv:2609.00006` §16.9 & contexte santé)

- **Pas de framework agentique lourd** (LangChain, LangGraph, AutoGen, CrewAI, LlamaIndex, ADK) : masque les prompts, complique le cache et le débogage.
- **Pas de RAG vectoriel sur la nomenclature CIM-10 / CoCoA** : le lookup exact par code + BM25 ciblé sur le Guide MCO est plus fidèle, moins cher et sans dérive d'index.
- **Pas de mémoire persistante entre dossiers** : chaque saisine est strictement isolée (zéro fuite de données patient).
- **Pas d'auto-modification autonome des règles** (*Self-Improving Skill Loop*) : toute évolution réglementaire exige une validation humaine.
- **Pas de sur-ingénierie d'orchestration** (ACP, A2A, méta-harnais type Omnigent) tant qu'un seul harnais interne suffit.

---

## 6. Arbitrage Build vs SDK & Checklist de mise en production

- **Construire un harnais maison (~200–400 lignes Python, voir `references/scaffold-t7.py`)** : **recommandé par défaut** pour T7. Le workflow est déjà figé, sans boucle d'édition de code ni sandbox OS complexe ; un code maison offre transparence totale, zéro dépendance opaque et compatibilité immédiate avec un déploiement HDS/auto-hébergé.
- **Adopter un SDK de harnais** (ex. Claude Agent SDK, Codex SDK, OpenHands SDK) : uniquement si le besoin évolue vers un assistant interactif multi-tours avec outils dynamiques ou un pilotage multi-fournisseurs gouverné.

### Checklist avant mise en production
- [ ] Préfixe `shared_dossier` identique et cacheable entre Agents 2, 3 et 4 (taux de cache-hit mesuré).
- [ ] Politiques d'hygiène (`fiche_avis_*`, PDFs étrangers) déclarées en Policy-as-Code et testées unitairement.
- [ ] Textes OCR enveloppés par `Untrusted-Content Delimiting`.
- [ ] Journal d'audit JSONL immuable généré par dossier avec hash des PDFs et version des référentiels.
- [ ] Double *Outer Verification Loop* active (post-Arbitre `LIBCIM10MULTI` + post-Rédacteur conformité ATIH).
- [ ] Batterie de non-régression exécutable en une commande avant tout changement de modèle, prompt ou référentiel.
