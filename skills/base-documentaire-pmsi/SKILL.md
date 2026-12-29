---
name: base-documentaire-pmsi
description: Concevoir, construire, valider et maintenir une base documentaire réglementaire PMSI-MCO en SQLite (CIM-10, Guide MCO, BZH-CoCoA, CCAM à usage PMSI et sources extensibles) versionnée par millésime pour alimenter un workflow T7 (`technique-par-agents`) et son harnais (`developpement-harnais`). Utiliser ce skill pour créer le corpus, intégrer la CCAM, ajouter de nouvelles sources documentaires ou réaliser une mise à jour annuelle de campagne PMSI.
---

# Base documentaire PMSI — Construction et maintenance du corpus réglementaire (SQLite)

Ce skill complète le triptyque d'industrialisation du traitement automatisé de saisines ATIH :

```text
technique-par-agents (Logique T7)  +  developpement-harnais (Exécution & audit)  +  base-documentaire-pmsi (Corpus certifié)
```

- **`base-documentaire-pmsi`** produit, valide, compare et certifie les bundles réglementaires versionnés.
- **`developpement-harnais`** (Chantier 6) charge le bundle certifié en lecture seule selon la date du séjour et journalise ses empreintes SHA-256.
- **`technique-par-agents`** interroge le corpus (lookup exact par code + BM25 ciblé + validation post-Arbitre).

Le schéma SQLite complet et le squelette Python de build/lecture sont fournis dans `references/schema.sql` et `references/builder_scaffold.py`.

---

## 1. Principes directeurs

1. **Un artefact SQLite immuable par millésime PMSI** (`bundles/pmsi-<année>/corpus.sqlite` + `manifest.json`) :
   - Lookup exact O(1) sur les nomenclatures (`CIM-10`, `CCAM PMSI`), hiérarchie récursive des notes CCAM, validité temporelle, et **FTS5 (`bm25()`)** natif pour le Guide MCO et les textes longs.
   - Empreinte SHA-256 unique permettant de prouver exactement quelle base a fondé un avis ATIH.
2. **Routage temporel strict par date de sortie du séjour** :
   - En PMSI-MCO, la campagne tarifaire et méthodologique $N$ s'applique du **1er mars $N$ au 28/29 février $N+1$**.
   - Le harnais sélectionne le bundle à partir de la **date de sortie du séjour** (ex. séjour sorti le `2025-02-15` → `pmsi-2024` ; sorti le `2025-03-02` → `pmsi-2025`), jamais à partir de la date d'exécution.
3. **Hiérarchie d'autorité explicite (`authority_rank`)** :
   - Chaque source déclarée porte un rang d'autorité de `1` à `4`. Une source de rang inférieur ne peut jamais écraser un texte opposable, et son rang est transmis dans le contexte des agents T7.

| `authority_rank` | Niveau | Exemples de sources |
| :---: | :--- | :--- |
| **1** | Opposable / Officiel | `LIBCIM10MULTI`, `CIM-10 Vol.1`, `CCAM à usage PMSI`, `Guide méthodologique MCO`, arrêtés BO |
| **2** | Doctrine reconnue | `BZH-CoCoA`, réponses officielles forum AGORA ATIH |
| **3** | Jurisprudence | Avis ATIH antérieurs anonymisés |
| **4** | Interne / Local | Notes internes DIM, consignes régionales UCR |

---

## 2. Structure d'un bundle millésimé

```text
bundles/
├── pmsi-2025/
│   ├── raw/                     # Fichiers bruts officiels archivés (PDF, TXT, CSV/XLS)
│   ├── corpus.sqlite            # Base SQLite générée, optimisée (VACUUM) et lecture seule
│   ├── manifest.json            # Empreintes SHA-256, versions, dates de validité, statut
│   └── diff_from_pmsi-2024.md   # Rapport d'évolution généré automatiquement (N-1 → N)
└── pmsi-2026/
    └── ...
```

**Champs obligatoires de `manifest.json`** :
- `campaign`: `"2026"`
- `valid_from` / `valid_to`: `"2026-03-01"` / `"2027-02-28"`
- `schema_version`: `"1.0"`
- `corpus_sha256`: empreinte du fichier `corpus.sqlite`
- `sources`: liste des sources ingérées (`source_id`, `version`, `authority_rank`, `origin_url`, `raw_sha256`)
- `status`: `"draft"` → `"certified"` (uniquement après tests sentinelles + non-régression T7)

---

## 3. Schéma SQLite unifié (4 couches)

Défini en détail dans `references/schema.sql` :

1. **Catalogue des sources (`sources`)** : registre central de toutes les sources ingérées (`source_id`, `kind`, `authority_rank`, `version`, `valid_from`, `valid_to`, `origin_url`, `raw_sha256`, `ingested_at`).
2. **Nomenclatures structurées** :
   - `cim10_codes` : `code`, `label`, `mco_type` (`0` DP/DR/DAS, `1`/`2` interdit DP, `3` père non codable), `category3`, dates de validité.
   - `ccam_codes` : `code` (7 chars, ex. `DDQH009`), `pmsi_ext` (extension PMSI ATIH, ex. `-01`, ou `""` si absence), `label`, `chapter_path`, `activities`, `phases`, `valid_from`, `valid_to`.
   - `ccam_hierarchy_notes` : `node_code` (chapitre, sous-chapitre, paragraphe ou acte), `parent_node`, `note_type` (`inclusion` | `exclusion` | `codage` | `facturation`), `body`.
3. **Documents réglementaires extensibles (`documents` + `documents_fts`)** :
   - `documents` : `doc_id`, `source_id`, `code_ref` (optionnel : code CIM-10 ou CCAM pour lookup exact sur `CIM-10 Vol.1`, `BZH-CoCoA`, AGORA, avis ATIH), `section_path`, `title`, `body`.
   - `documents_fts` : table virtuelle **FTS5** (`unicode61 remove_diacritics 2`) synchronisée par triggers pour les recherches BM25 filtrables par `source_id` ou `authority_rank`.
4. **Métadonnées & audit (`bundle_meta`, `sentinel_results`)** : version du schéma, campagne, et résultats horodatés des tests sentinelles stockés dans la base elle-même.

---

## 4. Spécificités d'intégration de la CCAM à usage PMSI

Lors de l'ingestion annuelle (et des éventuelles mises à jour infra-annuelles Ameli) :

1. **Utiliser la table « CCAM descriptive à usage PMSI » (ATIH)** comme référence principale, et non uniquement la table tarifaire Ameli brute :
   - Conserver impérativement les **extensions PMSI** (`AAAA001-01`, `-02`…), stockées dans `pmsi_ext` (chaîne vide `""` si code sans extension pour garantir l'unicité de clé primaire `(code, pmsi_ext)`).
   - Conserver les **activités** (`1` opérateur, `4` anesthésie…), **phases**, et **dates d'effet / radiation** (`valid_from`, `valid_to`).
2. **Reconstruire l'arbre des notes (`ccam_hierarchy_notes`)** :
   - En litige PMSI, une règle d'exclusion ou d'acte associé figure souvent au niveau du **chapitre** ou du **sous-chapitre**, pas seulement sur la fiche de l'acte.
   - Le lecteur (`CorpusReader.lookup_ccam_with_notes`) utilise une requête `WITH RECURSIVE` pour retourner en un appel : la fiche de l'acte + toutes les notes héritées jusqu'à la racine du chapitre.
3. **Validation programmatique post-Arbitre (litiges `ACTE`)** :
   - Vérifier que tout code CCAM retenu existe dans `ccam_codes`, que son extension PMSI est valide, et que la date du séjour se situe dans `[valid_from, valid_to]` (acte non radié).

---

## 5. Ajout de nouvelles sources (contrat d'adaptateur)

Pour ajouter une source (ex. avis ATIH anonymisés, réponses AGORA, circulaires BO, notes internes DIM) sans modifier le schéma ni le harnais :

1. **Créer un adaptateur implémentant `SourceIngestor`** (`references/builder_scaffold.py`) :
   - Déclare `meta() -> SourceMeta` (`source_id`, `kind`, `authority_rank`, `version`, `valid_from`, `valid_to`, `origin_url`, `raw_path`).
   - Archive le fichier source brut dans `raw/` et vérifie son encodage (conversion stricte en UTF-8).
   - Nettoie le texte avant insertion : suppression des en-têtes/pieds de page répétitifs et **filtrage déterministe des pages de sommaire/index** (règle critique pour éviter les faux positifs de lookup exact).
   - Émet des `DocumentRecord` (avec `code_ref` si rattaché à un code CIM-10/CCAM) ou alimente les tables de nomenclatures.
2. **Déclarer au moins 3 tests sentinelles** propres à la nouvelle source (existence d'un extrait attendu, absence de bruit de sommaire, respect de l'`authority_rank`).
3. **Isolation dans le pipeline T7** :
   - Par défaut, le lookup réglementaire principal interroge `authority_rank <= 2`.
   - Les sources de rang `3` ou `4` (jurisprudence, notes internes) sont injectées dans une section distincte et clairement étiquetée du `shared_dossier`, jamais mélangées aux textes opposables.

---

## 6. Pipeline de création et maintenance annuelle (5 étapes)

Exécuter cet ordre strict à chaque création de bundle ou bascule de campagne PMSI (1er mars) :

### Étape 1 — Collecte & archivage brut
- Télécharger les fichiers officiels dans `bundles/pmsi-<année>/raw/`.
- Calculer immédiatement les empreintes SHA-256 et consigner les URLs/versions exactes.

### Étape 2 — Build SQLite atomique
- Construire dans un fichier temporaire `corpus.sqlite.tmp` à partir de `references/schema.sql`.
- Exécuter tous les `SourceIngestor` enregistrés dans une transaction explicite.
- Lancer `PRAGMA foreign_key_check;`, `PRAGMA integrity_check;`, `INSERT INTO documents_fts(documents_fts) VALUES('optimize');` puis `VACUUM;`.
- Renommer atomiquement `corpus.sqlite.tmp` → `corpus.sqlite` et passer le fichier en lecture seule (`chmod 444`).

### Étape 3 — Suite de tests sentinelles (bloquante)
- Vérifier sur un jeu fixe de requêtes représentatives :
  - **CIM-10** : codes clés (`E43`, `E44.0`, `I21.48`) présents avec `mco_type` valide ; fiches `CIM-10 Vol.1` et `BZH-CoCoA` non vides et sans lignes de sommaire (`..... 123`).
  - **CCAM** : codes sentinelles présents avec extensions PMSI, dates de validité cohérentes, et **notes de chapitre parentes bien remontées** par `WITH RECURSIVE`.
  - **Guide MCO (FTS5 BM25)** : requêtes courtes (ex. `"diagnostic principal"`, `"denutrition"`) retournant des extraits pertinents non tronqués.
  - **Volumétrie** : seuils planchers par table (ex. `cim10_codes >= 40000`, `ccam_codes >= 8000`) pour détecter un parsing silencieux raté.
- Enregistrer les résultats dans `sentinel_results`.

### Étape 4 — Diff inter-millésimes ($N-1 \to N$)
- Exécuter `diff_bundles(old_db, new_db)` pour générer `diff_from_pmsi-<N-1>.md` :
  - Codes CIM-10 et CCAM ajoutés, modifiés (libellé ou `mco_type`/extension) ou radiés.
  - Notes CCAM ou fiches réglementaires modifiées.
- Faire relire le résumé des changements majeurs par un médecin DIM si nécessaire.

### Étape 5 — Gate de non-régression T7 & certification
- Lancer la batterie de dossiers de référence T7 (ex. les 14 dossiers de benchmark) contre le nouveau bundle.
- Si aucune régression inexpliquée : passer `status` de `"draft"` à `"certified"` dans `manifest.json` avec le `corpus_sha256` final.

---

## 7. Anti-patterns à proscrire

- **Pas de base vectorielle / embeddings sur les nomenclatures CIM-10 et CCAM** : introduit du bruit sémantique, complique l'auditabilité et dégrade la précision sur les codes voisins (`E43` vs `E44.0`, `I21.-0` vs `I21.-8`).
- **Pas de modification en place d'un bundle certifié** : toute correction ou mise à jour infra-annuelle (ex. nouvelle version CCAM Ameli en cours d'année) produit un nouveau bundle versionné (`pmsi-2026.1` ou `pmsi-2026-v77`) avec son propre SHA-256.
- **Pas de routage sur la date du jour** : un dossier de 2024 rejugé en 2026 doit toujours charger `pmsi-2024`.
- **Pas d'ingestion sans tests sentinelles** : un changement de mise en page PDF ATIH casse souvent silencieusement l'extraction texte.
- **Pas de mélange d'autorité** : ne jamais injecter une note interne DIM (`authority_rank = 4`) sans étiquette distincte au milieu du Guide MCO (`authority_rank = 1`).

---

## 8. Checklist avant promotion d'un bundle

- [ ] Tous les fichiers sources bruts sont archivés dans `raw/` avec leur SHA-256 dans `manifest.json`.
- [ ] `PRAGMA integrity_check` et `PRAGMA foreign_key_check` sont `ok`.
- [ ] 100 % des tests sentinelles passent (CIM-10, CCAM + notes parentes, Guide MCO FTS5, BZH-CoCoA sans sommaire, sources additionnelles).
- [ ] Le rapport de diff $N-1 \to N$ est généré et vérifié (pas de perte massive de codes).
- [ ] La batterie de non-régression T7 passe sur le nouveau bundle.
- [ ] `corpus.sqlite` est en lecture seule et `manifest.json` porte `status: "certified"` + `corpus_sha256`.
