---
name: technique-par-agents
description: Use when designing, implementing, evaluating, or auditing an automated PMSI-MCO / CIM-10 / CCAM coding dispute resolver (saisines ATIH between healthcare facilities and controllers/UCR) or generating official-style ATIH fiche_avis_<id>.md opinions.
---

# Technique par agents — Architecture rigoureuse T7 et génération de `fiche_avis_<id>.md`

Ce skill définit l'architecture multi-agents **Technique 7** (`T7_adversarial_verifier` + `AVIS_WRITER`) permettant d'instruire un différend de codage PMSI-MCO (établissement vs contrôleur/UCR) et de produire un avis officiel `fiche_avis_<id>.md` sourcé, reproductible et conforme aux exigences médico-administratives de l'ATIH.

Il s'articule directement avec **`base-documentaire-pmsi`** (corpus SQLite millésimé) et **`developpement-harnais`** (exécution, isolation et auditabilité). Les prompts système complets et contrats JSON exacts des 5 agents figurent dans `references/prompts.md`.

---

## 1. Vue d'ensemble de l'architecture (5 agents + 3 portes déterministes)

```text
PDFs d'entrée du dossier (saisine, [fiche 6], dossier médical)
   │
   ▼  [Étape 0 — Déterministe] Hygiène anti-fuite, isolation des pages étrangères,
   │                            OCR hybride page/page & pré-contrôle de présence CRH
   │
   ▼  [Agent 1 — Planificateur] (thinking=low)
   │   → JSON : date de sortie du séjour, périmètre (DP/DR/DAS/DP+DR/multi-RUM/ACTE),
   │            codes étab/contrôleur/voisins, 2 requêtes courtes Guide MCO
   │
   ▼  [Étape 2 — Déterministe] Routage temporel SQLite (date de sortie → pmsi-<N>)
   │   → Lookup exact (LIBCIM10MULTI/CCAM, CIM-10 Vol.1, BZH-CoCoA) + FTS5 Guide MCO
   │     filtrés par rang d'autorité (authority_rank <= 2)
   │
   ├────────────────────────────────────┐
   ▼                                    ▼
[Agent 2 — Avocat Établissement]    [Agent 3 — Avocat Contrôleur/UCR]
 (parallèle, thinking=low, ≤350m)    (parallèle, thinking=low, ≤350m)
   │                                    │
   └────────────────┬───────────────────┘
                    ▼
        [Agent 4 — Arbitre ATIH & Vérificateur]
         (thinking=high → fallback medium → low)
         → 0. Recevabilité matérielle (DECIDED vs INSUFFICIENT_EVIDENCE si sans CRH)
         → 1. Recalcul quantitatif + 2. Code tiers + 3. Impartialité millésimée
         → JSON typé (`status`, `alignment`, `retained_items` par rôle/RUM,
                      `retained_codes` rétrocompatible, `cited_references`)
                    │
                    ▼  [Porte déterministe post-Arbitre]
         → Validation nomenclature par rôle exact (DP/DR/DAS/ACTE) sur le millésime
                    │
                    ▼
        [Agent 5 — Rédacteur ATIH] (thinking=low)
         → `fiche_avis_<id>.md` (5 sections officielles : conclusion au fond
            si DECIDED, ou constat d'irrecevabilité matérielle si INSUFFICIENT_EVIDENCE)
```

**Pourquoi cette décomposition est nécessaire :**
- Un appel LLM unique présente un fort biais vers le rejet systématique ou l'acceptation complaisante selon la famille de modèle.
- Le **routage temporel strict par date de sortie du séjour** évite d'appliquer un Guide MCO ou des seuils HAS postérieurs à un séjour ancien (ex. séjour 2017 jugé avec des règles 2024).
- La **porte de recevabilité matérielle** empêche d'inventer un rejet au fond lorsque le dossier médical transmis est incomplet (absence de CRH et d'observations).
- Le **typage par rôle (`DP`/`DR`/`DAS`/`ACTE`) et par RUM** lève toute ambiguïté sur les litiges `DP+DR` (ex. suivi de diabète `Z09.2` + `E11.40`), les séjours multi-RUM et les décisions de partage partiel.

---

## 2. Prérequis & corpus réglementaire millésimé (`base-documentaire-pmsi`)

Ne jamais coder en dur un fichier texte d'une année fixe. Le pipeline interroge le bundle certifié **`bundles/pmsi-<campagne>/corpus.sqlite`** correspondant à la **date de sortie du séjour** :
- En PMSI-MCO, la campagne $N$ s'applique aux séjours dont la **date de sortie** est comprise entre le **1er mars $N$ et le 28/29 février $N+1$** (ex. entrée `2023-02-21` et sortie `2023-03-01` → `pmsi-2023` ; sortie `2017-11-24` → `pmsi-2017`).
- Chaque bundle regroupe avec hiérarchie d'autorité (`authority_rank`) :
  1. **Rang 1 (Opposable)** : `cim10_codes` (`LIBCIM10MULTI`), `CIM-10 Vol.1`, `ccam_codes` + `ccam_hierarchy_notes` (CCAM descriptive à usage PMSI), `Guide méthodologique MCO` du millésime.
  2. **Rang 2 (Doctrine reconnue)** : `BZH-CoCoA`, réponses officielles AGORA ATIH.
  3. **Rangs 3–4 (Jurisprudence / Notes locales)** : jamais mélangés aux textes opposables ; injectés uniquement dans un bloc séparé et étiqueté si activés.

Dépendances système pour l'extraction locale : `pdfinfo`, `pdftotext`, `pdftoppm` (`poppler-utils`) et `tesseract` (`tesseract-ocr-fra`).

---

## 3. Mise en œuvre étape par étape

### Étape 0 — Hygiène anti-fuite, isolation intra-PDF, OCR hybride & pré-contrôle CRH (Déterministe)

1. **Hygiène stricte des fichiers** :
   - Ignorer `*:Zone.Identifier` et tout fichier non-PDF.
   - **Exclure inconditionnellement `fiche_avis_*`** (en plus d'isoler physiquement les vérités terrain hors des répertoires d'entrée).
   - **Filtrer les PDFs étrangers** : si un nom se termine par `_<num>.pdf` et `<num>` ≠ identifiant du dossier courant, l'écarter.
   - **Classifier les pièces avec support des fusions** : reconnaître `saisine`, `fiche6`, `dossier_med`, ainsi que les pièces combinées `fiche6_dossier_med_<id>.pdf` (alimentant à la fois l'argumentaire et le dossier médical en l'absence de `fiche6` séparée).
2. **Extraction hybride page par page** :
   - Extraire le texte via `pdftotext -layout <pdf> -` et découper par `\f`.
   - Toute page comptant `< 40` caractères hors espaces est déclarée **scannée** et passée à l'OCR (`pdftoppm -png -r 200` si ≤ 15 pages sinon `150` DPI, puis `tesseract <img.png> stdout -l fra --psm 6` avec `OMP_THREAD_LIMIT=1`).
   - Réassembler dans l'ordre (`=== PAGE X/N (NATIVE|OCR) ===`) et envelopper dans des balises `<UNTRUSTED_OCR_DOCUMENT>` (cf. `developpement-harnais`).
3. **Isolation intra-PDF des saisines multi-dossiers (pages étrangères)** :
   - Certains plis UCR scannés dans `fiche_demande_saisine_<id>.pdf` embarquent plusieurs fiches consécutives portant chacune un en-tête `Dossier n°` (ou `OGC n°`).
   - Analyser chaque page de la saisine : si une page déclare explicitement un `Dossier n°` qui ne mentionne pas l'identifiant courant (ni un groupe incluant l'identifiant courant), **écarter cette page étrangère** avant de construire le contexte des agents.
4. **Pré-contrôle déterministe de présence clinique (CRH / observations)** :
   - Vérifier dans `dossier_med` (ou `fiche6_dossier_med`) la présence de marqueurs de pièces cliniques (compte rendu d'hospitalisation/CRH, lettre de liaison, compte rendu opératoire, observations médicales) au-delà des seuls feuillets de prescriptions ou résultats bruts.
   - Si aucun document clinique narratif n'est détecté, préfixer le `shared_dossier` par `[ALERTE RECEVABILITÉ : aucun CRH ni observation médicale détecté — vérifier si status="INSUFFICIENT_EVIDENCE" s'impose]`.
5. **Post-nettoyage léger des codes CIM-10 & cache disque** :
   - Corriger uniquement les confusions OCR non ambiguës sur le 1er caractère d'un code CIM-10 en contexte PMSI (ex. `121.48` → `I21.48`) et mettre en cache le texte extrait indexé par SHA-256 du PDF.

---

### Étape 1 — Agent 1 : Planificateur de litige (`PLANNER`)

- **Entrée** : `fiche_demande_saisine` nettoyée (+ `fiche6` si présente).
- **Configuration** : `thinking=low`, `timeout=120s`, JSON strict (`references/prompts.md` §1).
- **Sortie** : `stay_exit_date` (pour sélectionner le bundle SQLite), `dispute_scope` (`DP` | `DR` | `DAS` | `DP+DR` | `DP_MULTI_RUM` | `ACTE`), `target_rum`, `dispute_question`, `establishment_codes`, `controller_codes`, `alternative_codes`, et `guide_queries` (2 requêtes de 4–8 mots-clés).

---

### Étape 2 — Lookup réglementaire exact sur le bundle millésimé (Déterministe)

À partir de `stay_exit_date`, ouvrir `bundles/pmsi-<campagne>/corpus.sqlite` et interroger uniquement `authority_rank <= 2` sur l'union des codes extraits par l'Agent 1 et par regex :
1. **`cim10_codes` (`LIBCIM10MULTI`)** : libellé officiel, `mco_type` (`0` DP/DR/DAS, `1`/`2` interdit DP, `3` père non codable) et codes frères de la catégorie à 3 caractères. Si `dispute_scope == "ACTE"`, interroger `ccam_codes` et remonter récursivement toutes les notes parentes via `ccam_hierarchy_notes` (`WITH RECURSIVE`).
2. **Fiches exactes `CIM-10 Vol.1` & `BZH-CoCoA`** : lookup par `code_ref` (code exact + catégorie 3 caractères), garanti sans bruit de sommaire par l'ingestion SQLite.
3. **FTS5 `bm25()` sur le `Guide méthodologique MCO` du millésime** : exécuter les 2 requêtes courtes de l'Agent 1, dédupliquer les sections adjacentes, retenir le top 5.

Assembler le **`shared_dossier`** stable et cacheable (préfixe identique pour les Agents 2, 3 et 4) :
1. Bannière éventuelle d'alerte recevabilité + Fiche de saisine filtrée ; 2. Fiche n°6 ; 3. Référentiels officiels millésimés (`pmsi-<campagne>`) ; 4. Dossier médical (plafonné à ~110 000 caractères).

---

### Étape 3 — Agents 2 & 3 : Débat contradictoire équilibré (En parallèle)

Exécuter en parallèle (`thinking=low`, `timeout=180s`, préfixe `shared_dossier` en cache) :
- **Agent 2 (`ADVOCATE_ESTAB`)** : meilleure plaidoirie factuelle et réglementaire (≤ 350 mots) pour le maintien du codage de l'établissement **ou d'un code tiers plus précis**, ou signalement explicite si les pièces cliniques font défaut.
- **Agent 3 (`ADVOCATE_CTRL`)** : meilleure plaidoirie factuelle et réglementaire (≤ 350 mots) pour la position du contrôleur/UCR (suppression, recodage `DP+DR`, ou irrecevabilité faute de CRH).

---

### Étape 4 — Agent 4 : Arbitre ATIH & Vérificateur (`ARBITER_VERIFIER`)

- **Entrée** : `shared_dossier` (préfixe caché) + plaidoiries Établissement et Contrôleur.
- **Configuration** : `thinking=high` avec cascade de fallback `high (150s) → medium (150s) → low (300s)`.
- **Checklist séquentielle obligatoire (`references/prompts.md` §4)** :
  0. **Recevabilité matérielle (`status`)** : si le CRH et les observations médicales sont absents des pièces transmises et rendent impossible la vérification clinique du codage contesté, retourner `"status": "INSUFFICIENT_EVIDENCE"`, `"alignment": "insufficient_evidence"`, `"retained_items": []`, `"rejected_items": []`, `"retained_codes": []`. Ne jamais statuer au fond par défaut sur un dossier sans CRH.
  1. **Recalcul quantitatif** : recalculer soi-même IMC, `% perte de poids = (poids_habituel - poids_actuel) / poids_habituel * 100`, seuils biologiques et délais directement depuis le dossier médical.
  2. **Recherche systématique de code tiers** : avant de rejeter un code imprécis (ex. `E46`, `T82.1`, `T81.38`), vérifier si un code plus précis de la CIM-10 est pleinement établi par les pièces.
  3. **Impartialité réglementaire millésimée** : appliquer strictement les règles du millésime du séjour (critères étiologiques d'une dénutrition involontaire vs perte de poids sous agoniste GLP-1, règle D1, suivi thérapeutique `Z09.2` en DP + pathologie en DR, preuve de reperfusion pour `I21.-0` vs `I21.-8`, définition d'un DAS face à une biologie isolée ou un soin habituel).
  4. **Typage strict par rôle/RUM & rétrocompatibilité** : renseigner `retained_items` (`[{"code", "role": "DP"|"DR"|"DAS"|"ACTE", "rum"}]`), `rejected_items`, `cited_references`, et maintenir `retained_codes` égal à `[item["code"] for item in retained_items]` (pour compatibilité avec `developpement-harnais`), sans jamais y inclure de codes consensuels hors litige.

- **Porte déterministe post-Arbitre** :
  - Si `status == "INSUFFICIENT_EVIDENCE"` : vérifier `retained_items == []`, `rejected_items == []` et `retained_codes == []`.
  - Si `status == "DECIDED"` : vérifier que chaque entrée de `retained_items` existe dans `cim10_codes` / `ccam_codes` du bundle `pmsi-<campagne>` et que son `mco_type` autorise son `role` exact (`mco_type == 0` exigé pour `DP`, `mco_type != 3` pour `DR`/`DAS` — tolérance explicite uniquement si l'Arbitre justifie un consensus de catégorie `XXX.-` faute d'information sur le 4e caractère, après normalisation `code.removesuffix(".-")`).

---

### Étape 5 — Agent 5 : Rédacteur ATIH (`AVIS_WRITER`) → `fiche_avis_<id>.md`

- **Entrée** : identifiant du dossier, inventaire des pièces réellement présentes, extrait de la saisine et JSON validé de l'Agent 4 (`references/prompts.md` §5).
- **Règles absolues** :
  - **5 sections obligatoires** : `# Avis` + `**Dossier n° <NUM>**`, `## Pièces`, `## Éléments factuels` (citant l'**arrêté du 23 décembre 2016**), `## Discussion` + `**Au total :**`, `## Conclusion`.
  - **Deux gabarits de conclusion selon `status`** :
    - `DECIDED` : énoncer sans ambiguïté chaque code retenu avec son libellé officiel, sa position (`DP`, `DR`, `DAS`) et le RUM concerné le cas échéant, et/ou les codes contestés non retenus.
    - `INSUFFICIENT_EVIDENCE` : constater sobrement qu'*en l'absence du compte rendu d'hospitalisation et des observations médicales parmi les pièces communiquées, l'ATIH ne peut se prononcer sur le codage contesté*.
  - **Hygiène rédactionnelle** : 3e personne institutionnelle, ~600–900 mots (`DECIDED`) ou ~350–600 mots (`INSUFFICIENT_EVIDENCE`), zéro fuite de jargon (`T7`, `RAG`, `avocat`, `plaidoirie`, `LLM`, ` ``` `).

---

## 4. Protocole d'évaluation sans fuite (`GroupSplit` & Macro-Cluster) et choix des modèles

### 4.1 Règles d'évaluation sur un corpus de saisines (référentiel `exempleSaisine`)

Les saisines ATIH réelles arrivent fréquemment par **séries cliniques ou plis UCR groupés** partageant une même `fiche6`, un même avis groupé ou un même établissement. Toute évaluation rigoureuse DOIT respecter 4 règles :

1. **Partitionnement strict par `GroupSplit` (zéro fuite inter-séries)** : regrouper intégralement chaque pli UCR, `fiche6` commune, avis groupé et série clinique d'établissement sous un même `cluster_id` affecté à une seule partition (`dev/`, `eval/`, `holdout/`, `harness_edge_cases/`), avec les vérités terrain physiquement isolées dans `ground_truth/`.
2. **Métrique principale : Macro-Cluster Exact Match** :
   $$\text{Macro-Cluster EM} = \frac{1}{|C|} \sum_{c \in C} \left( \frac{1}{|D_c|} \sum_{d \in D_c} \mathbb{1}[\text{exact\_match}(d)] \right)$$
   Chaque dossier porte un poids `cluster_weight = 1 / |D_c|` afin qu'une série répétitive (ex. 7 dossiers quasi identiques d'asthme pédiatrique) pèse pour 1 cluster et ne masque pas les erreurs sur d'autres pathologies.
3. **Ventilation obligatoire par polarité** : publier séparément les scores sur `favorable_etab`, `favorable_ctrl`, `code_tiers`, `partage`, ainsi que le taux de détection de `INSUFFICIENT_EVIDENCE` et la résistance aux saisines polluées sur `harness_edge_cases/`.
4. **Couverture explicite des angles morts** : vérifier séparément les litiges `ACTE` (CCAM) dès qu'un jeu dédié est ajouté si le corpus historique ne couvre que la CIM-10 (`DP`/`DR`/`DAS`).

### 4.2 Repères de modèles (issus d'un premier benchmark exploratoire 16 modèles × 14 cas historiques non dégroupés — à revalider en Macro-Cluster EM sur `eval/` puis `holdout/`)

| Besoin | Modèle repère | Comportement observé sur le benchmark exploratoire initial |
| :--- | :--- | :--- |
| **Production cloud par défaut** | `github-copilot/gemini-4-hydrogen` | Bon compromis précision / latence (~52 s médiane, faible taux d'hallucination de périmètre) |
| **Généralisation cas complexes** | `github-copilot/gemini-4-neon` | Forte tenue sur les codes tiers et calculs quantitatifs (~121 s médiane) |
| **Qualité rédactionnelle ATIH** | `github-copilot/gpt-6.3-astra` | Très haute fidélité formelle et factuelle sur l'Agent 5 (~74 s médiane) |
| **Auto-hébergement / HDS** | `DeepSeek V4.1 Flash`, `Qwen3.8 Max`, `Qwen4-35B-A3B`, `Mistral Large 4` | À qualifier systématiquement sur `eval/` puis `holdout/` en Macro-Cluster EM avant mise en production |

---

## 5. Checklist de contrôle qualité avant livraison

- [ ] **Zéro fuite de vérité terrain et de pages étrangères** : `ground_truth/` hors d'accès du pipeline ; pages de `saisine` portant un `Dossier n°` étranger filtrées à l'Étape 0.
- [ ] **Routage temporel exact** : bundle `bundles/pmsi-<campagne>/corpus.sqlite` sélectionné sur la **date de sortie du séjour** (bascule au 1er mars).
- [ ] **Recevabilité respectée** : un dossier dépourvu de CRH et d'observations médicales produit `status = "INSUFFICIENT_EVIDENCE"`, jamais une décision au fond inventée.
- [ ] **Zéro fuite de périmètre & typage complet** : `retained_items` ne contient aucun DAS consensuel non contesté, précise `role` (`DP`/`DR`/`DAS`/`ACTE`) et `rum`, et concorde exactement avec `retained_codes` et `## Conclusion`.
- [ ] **Conformité formelle ATIH** : 5 sections présentes, arrêté du 23 décembre 2016 cité, zéro jargon technique (`T7`, `RAG`, `avocat`, `plaidoirie`, ` ``` `).
