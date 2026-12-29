---
name: technique-par-agents
description: Architecture multi-agents (Technique 7) pour résoudre des saisines médico-administratives PMSI/CIM-10 (ATIH) et générer une fiche d'avis officielle `fiche_avis_<id>.md`. Utiliser ce skill pour concevoir, implémenter, adapter ou déployer le pipeline complet (extraction OCR hybride, lookup réglementaire exact, débat contradictoire équilibré, arbitre vérificateur quantitatif et rédacteur ATIH).
---

# Technique par agents — Mise en place de la Technique 7 et génération de `fiche_avis_<id>.md`

Ce skill décrit comment mettre en place de bout en bout l'architecture multi-agents **Technique 7** (`T7_adversarial_verifier` + `AVIS_WRITER`) pour arbitrer un différend de codage PMSI-MCO (établissement vs contrôleur/UCR) et produire un document officiel `fiche_avis_<id>.md` pertinent, sourcé et prêt à l'emploi.

Les prompts système complets et les schémas JSON exacts des 5 agents sont regroupés dans `references/prompts.md`.

---

## 1. Vue d'ensemble de l'architecture (5 agents + 2 étapes déterministes)

```text
PDFs du dossier (saisine, fiche 6, dossier médical)
   │
   ▼  [Étape 0 — Déterministe] Extraction OCR hybride page par page + hygiène anti-fuite
   │
   ▼  [Agent 1 — Planificateur] (thinking=low)
   │   → JSON : question de litige, codes candidats/alternatifs, 2 requêtes Guide MCO
   │
   ▼  [Étape 2 — Déterministe] Lookup réglementaire exact
   │   → LIBCIM10MULTI + fiches exactes BZH-CoCoA & CIM-10 Vol.1 + BM25 Guide MCO
   │
   ├────────────────────────────────────┐
   ▼                                    ▼
[Agent 2 — Avocat Établissement]    [Agent 3 — Avocat Contrôleur/UCR]
 (en parallèle, thinking=low,        (en parallèle, thinking=low,
  ≤ 350 mots, strictement factuel)    ≤ 350 mots, strictement factuel)
   │                                    │
   └────────────────┬───────────────────┘
                    ▼
        [Agent 4 — Arbitre ATIH & Vérificateur]
         (thinking=high → fallback medium → low)
         → Checklist : calculs quantitatifs + code tiers + impartialité
         → Validation programmatique LIBCIM10MULTI
         → JSON validé (`retained_codes`, `reasoning`, `quantitative_checks`, ...)
                    │
                    ▼
        [Agent 5 — Rédacteur ATIH] (thinking=low)
         → `fiche_avis_<numéro>.md` (600–900 mots, 5 sections officielles)
```

**Pourquoi cette décomposition fonctionne :**
- Un appel LLM unique souffre d'un fort **biais conservateur vers le rejet** ou d'un **biais permissif** selon la famille de modèle.
- Le **lookup exact par code** remplace un RAG BM25 générique bruité par les tables des matières.
- Le **débat contradictoire parallèle** force l'examen des meilleurs arguments cliniques et réglementaires des deux camps.
- L'**arbitre vérificateur** recalcule explicitement tous les seuils chiffrés et vérifie les codes tiers avant de conclure.
- La séparation **Arbitre (JSON) → Rédacteur (Markdown)** garantit que la mise en forme officielle ne modifie jamais la décision validée.

---

## 2. Prérequis & référentiels officiels

Avant d'exécuter le pipeline, télécharger et convertir en texte local les 4 référentiels officiels PMSI-MCO :

1. **`LIBCIM10MULTI.TXT`** (ATIH) : table officielle des ~42 900 codes CIM-10 FR PMSI, libellés longs et type MCO (`0` autorisé DP/DR/DAS, `1`/`2` interdit en DP, `3` père non codable).
2. **`cim10_vol1.txt`** (ATIH) : CIM-10 Volume 1 à usage PMSI (notes d'inclusion et d'exclusion).
3. **`guide_mco_2024.txt`** (ATIH / BO) : Guide méthodologique de production des informations MCO.
4. **`bzh_cocoa_2026.txt`** (`solimed.fr/cocoa/`) : Vademecum BZH-CoCoA (consignes ATIH et réponses forum AGORA classées par code).

Dépendances système requises pour l'extraction locale : `pdfinfo`, `pdftotext`, `pdftoppm` (`poppler-utils`) et `tesseract` avec le pack français (`tesseract-ocr-fra`).

---

## 3. Mise en place étape par étape

### Étape 0 — Extraction documentaire hybride page par page & hygiène (Déterministe)

1. **Hygiène stricte des fichiers** :
   - Ignorer les fichiers `:Zone.Identifier` et tout fichier non-PDF.
   - **Toujours exclure `fiche_avis_*.pdf`** (ne jamais exposer une vérité terrain au pipeline).
   - **Filtrer les PDFs étrangers** : si le nom de fichier se termine par `_<num>.pdf` et `<num>` ≠ identifiant du dossier courant, l'ignorer.
   - Classifier chaque PDF en `saisine`, `fiche6` ou `dossier_med`.
2. **Extraction hybride page par page** (cruciale pour les PDFs mixtes texte + scan) :
   - Extraire le texte natif via `pdftotext -layout <pdf> -` et découper par `\f`.
   - Une page est déclarée **scannée** si elle compte `< 40` caractères hors espaces.
   - Si 100 % natif → garder `pdftotext`.
   - Si 100 % scanné → convertir en PNG (`pdftoppm -png -r 200` si ≤ 15 pages, `150` DPI si > 15 pages) et lancer `tesseract <img.png> stdout -l fra --psm 6` en parallèle (`ProcessPoolExecutor`, `OMP_THREAD_LIMIT=1`).
   - Si **mixte** → garder le texte natif des pages propres et n'OCRiser que les pages scannées, puis réassembler dans l'ordre (`=== PAGE X/N (OCR) ===`).
3. **Post-nettoyage léger des codes CIM-10** :
   - Corriger les confusions OCR classiques sur le 1er caractère d'un code CIM-10 en contexte PMSI (`1`→`I`, `0`→`O`, `5`→`S`, `8`→`B`, `7`/`2`→`Z`, ex. `121.48` → `I21.48`).
4. **Mise en cache** : stocker le texte extrait sur disque pour garantir reproductibilité et éviter de relancer Tesseract à chaque exécution.

---

### Étape 1 — Agent 1 : Planificateur de litige (`PLANNER`)

- **Entrée** : `fiche_demande_saisine` (+ `fiche6` si présente), nettoyées.
- **Configuration** : `thinking=low`, `timeout=120s`, sortie JSON stricte.
- **Rôle** : extraire la question exacte du litige (DP/DR/DAS/ACTE, RUM concerné), les codes défendus par l'établissement et par le contrôleur, les **codes CIM-10 voisins/alternatifs** à inspecter (ex. autres niveaux de sévérité d'un même bloc), et **2 requêtes courtes** (4–8 mots-clés) pour interroger le Guide MCO.
- *Prompt complet : `references/prompts.md` §1.*

---

### Étape 2 — Lookup réglementaire exact & BM25 ciblé (Déterministe)

Construire un contexte réglementaire compact et à fort signal à partir de l'union des codes de l'Agent 1 + codes détectés par regex dans la saisine :

1. **`LIBCIM10MULTI`** : libellé officiel, type MCO et jusqu'à 15 codes frères de la même catégorie 3 caractères.
2. **Fiches exactes `BZH-CoCoA`** : recherche par en-tête exact sur chaque code (et sa catégorie 3 caractères) en **filtrant les pages de sommaire/index** (fenêtre `-250 / +1600` caractères, max 6 fiches).
3. **Fiches exactes `CIM-10 Vol.1`** : même lookup par en-tête exact (fenêtre `-200 / +1200` caractères, max 5 fiches) pour récupérer les notes d'inclusion/exclusion.
4. **BM25 ciblé sur `Guide méthodologique MCO`** : exécuter uniquement les 2 requêtes courtes de l'Agent 1 (avec boost sur les codes cibles), dédupliquer les paragraphes adjacents, conserver les top 5 extraits.

Assembler le **`shared_dossier`** commun aux Agents 2, 3 et 4 :
1. Fiche de saisine ; 2. Fiche n°6 ; 3. Référentiels officiels ; 4. Dossier médical complet (plafonné à ~110 000 caractères).

---

### Étape 3 — Agents 2 & 3 : Débat contradictoire équilibré (En parallèle)

Lancer en parallèle (`ThreadPoolExecutor(max_workers=2)`, `thinking=low`, `timeout=180s`) :
- **Agent 2 (`ADVOCATE_ESTAB`)** : construit la meilleure plaidoirie factuelle et réglementaire (≤ 350 mots) pour le maintien du code de l'établissement **ou d'un code CIM-10 tiers plus précis**.
- **Agent 3 (`ADVOCATE_CTRL`)** : construit la meilleure plaidoirie factuelle et réglementaire (≤ 350 mots) pour la position du contrôleur / UCR (suppression ou recodage).
- *Prompts complets : `references/prompts.md` §2 et §3.*

---

### Étape 4 — Agent 4 : Arbitre ATIH & Vérificateur (`ARBITER_VERIFIER`)

- **Entrée** : `shared_dossier` + plaidoirie Établissement + plaidoirie Contrôleur.
- **Configuration** : `thinking=high` avec **cascade de fallback automatique `high → medium → low`** en cas de timeout (ex. `150s` sur `high`/`medium`, `300s` sur le dernier niveau).
- **Checklist obligatoire imposée dans le prompt** :
  1. **Recalcul quantitatif** : recalculer soi-même IMC, `% perte de poids = (poids_initial - poids_actuel) / poids_initial * 100`, seuils biologiques et délais depuis le dossier médical.
  2. **Recherche systématique de code tiers** : avant de rejeter un code imprécis (ex. `E46`), vérifier si un code plus précis du même bloc (ex. `E44.0` ou `E43`) est établi.
  3. **Impartialité réglementaire stricte** : appliquer la lettre exacte des textes fournis sans inventer de condition absente, et sans ignorer les conditions présentes (ex. caractère non volontaire d'une perte de poids, preuve de reperfusion pour `I21.-0`, effort de soin pour un DAS).
  4. **Périmètre strict** : `retained_codes` contient **uniquement** les codes tranchant le désaccord (`[]` si rejet sans remplacement) — ne jamais y glisser des DAS consensuels non contestés.
- **Validation programmatique post-LLM** : vérifier chaque code de `retained_codes` contre `LIBCIM10MULTI` (existence + rôle MCO autorisé).
- *Prompt complet : `references/prompts.md` §4.*

---

### Étape 5 — Agent 5 : Rédacteur ATIH (`AVIS_WRITER`) → `fiche_avis_<num>.md`

- **Entrée** : numéro de dossier, liste des fichiers médicaux transmis, extrait de la saisine (~6 000 chars) et **JSON validé de l'Agent 4**.
- **Configuration** : `thinking=low`, `timeout=120s`, sortie Markdown brute (supprimer automatiquement d'éventuelles balises ` ```markdown ` englobantes).
- **Règles absolues de rédaction** :
  - **Fidélité stricte à `retained_codes`** : ne jamais infléchir ni contredire la décision de l'Agent 4.
  - **Fidélité factuelle absolue** : chaque chiffre, date, âge et pièce doit provenir du dossier fourni.
  - **5 sections obligatoires** : `# Avis` + `**Dossier n° <NUM>**` + intro 2 phrases, `## Pièces`, `## Éléments factuels` (incluant obligatoirement l'**arrêté du 23 décembre 2016**), `## Discussion` + `**Au total :**`, `## Conclusion` (*Au vu des pièces communiquées :*).
  - **Hygiène rédactionnelle** : 3e personne neutre, ~600–900 mots, codes CIM-10 avec leur point et leur libellé officiel, **aucune mention** de `T7`, `RAG`, `avocat`, `plaidoirie`, `LLM` ou `arbitre`.
- *Prompt complet et gabarit exact : `references/prompts.md` §5.*

---

## 4. Choix du modèle & paramétrage (issus du benchmark 16 modèles × 14 dossiers)

| Besoin | Modèle recommandé | Profil mesuré sur T7 |
| :--- | :--- | :--- |
| **Production par défaut (Pareto optimal)** | `github-copilot/gemini-4-hydrogen` | **91,4/100**, 13/14 Exact Match, **51,7 s** médiane, 0 fallback, 0 hallucination consensus |
| **Généralisation maximale sur dossiers inédits** | `github-copilot/gemini-4-neon` | **90,0/100**, 13/14 Exact Match, **7/7 sur dossiers inédits**, 121 s médiane |
| **Qualité rédactionnelle / factuelle maximale** | `github-copilot/gpt-6.3-astra` | **87,2/100**, meilleur Axe 2 (**86,6/100**), 100 % forme ATIH, 74 s médiane |
| **Vitesse maximale** | `github-copilot/gpt-6-sol` | **82,0/100**, **36,0 s** médiane, 100 % forme ATIH |
| **Open-weight / auto-hébergement** | `DeepSeek V4.1 Flash`, `Qwen3.8 Max`, `Qwen4-35B-A3B` (léger) ou `Mistral Large 4` (UE/HDS) | Contexte 1M natif ; à valider sur le jeu de test PMSI avant mise en production |

**Isolation des appels LLM** : exécuter les appels en mode texte pur sans outils ni accès fichiers (ex. `pi -p --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp` depuis `/tmp`), et appliquer un **backoff exponentiel sur HTTP 429** (30s/60s/120s/240s) avec un parallélisme modéré (`2–3` dossiers concurrents max).

---

## 5. Pièges courants et checklist de contrôle qualité

Avant de livrer une `fiche_avis_<id>.md` générée par le pipeline, vérifier :
- [ ] **Zéro fuite de périmètre** : `retained_codes` ne contient aucun DAS consensuel non contesté (piège fréquent sur les dossiers multi-codes).
- [ ] **Cohérence interne** : la section `## Conclusion` du Markdown concorde exactement avec `retained_codes` du JSON de l'Agent 4.
- [ ] **Validité nomenclature** : 100 % des codes retenus existent dans `LIBCIM10MULTI` et sont autorisés dans leur position (DP/DR/DAS).
- [ ] **Vérification des critères étiologiques** : ne pas valider une dénutrition sur le seul % de perte de poids si l'amaigrissement est volontaire ou non objectivé.
- [ ] **Conformité formelle ATIH** : 5 sections présentes, arrêté du 23 décembre 2016 cité, longueur 550–1000 mots, zéro fuite de jargon pipeline (`T7`, `RAG`, `avocat`, `plaidoirie`, ` ``` `).
