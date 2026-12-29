-- Unified SQLite schema for a versioned PMSI regulatory bundle (`corpus.sqlite`).
-- Designed for read-only consumption by the T7 workflow and its enterprise harness.

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- ---------------------------------------------------------------------------
-- 1. Bundle metadata & extensible source registry
-- ---------------------------------------------------------------------------
CREATE TABLE bundle_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE sources (
    source_id      TEXT PRIMARY KEY,          -- e.g. 'libcim10multi', 'ccam_pmsi', 'guide_mco', 'bzh_cocoa', 'avis_atih'
    kind           TEXT NOT NULL CHECK (kind IN ('nomenclature', 'reglementaire', 'doctrine', 'jurisprudence', 'interne')),
    authority_rank INTEGER NOT NULL CHECK (authority_rank BETWEEN 1 AND 4),
    version        TEXT NOT NULL,             -- e.g. '2026', 'V76-PMSI-2026'
    valid_from     TEXT NOT NULL,             -- ISO date YYYY-MM-DD
    valid_to       TEXT NOT NULL,             -- ISO date YYYY-MM-DD
    origin_url     TEXT NOT NULL DEFAULT '',
    raw_filename   TEXT NOT NULL,
    raw_sha256     TEXT NOT NULL,
    ingested_at    TEXT NOT NULL              -- ISO UTC timestamp
);

-- ---------------------------------------------------------------------------
-- 2. Structured nomenclatures (exact O(1) lookup + post-Arbiter validation)
-- ---------------------------------------------------------------------------
CREATE TABLE cim10_codes (
    code        TEXT PRIMARY KEY,             -- Normalized with dot if >=4 chars, e.g. 'I21.48', 'E43'
    label       TEXT NOT NULL,
    mco_type    INTEGER NOT NULL CHECK (mco_type IN (0, 1, 2, 3)),
    category3   TEXT NOT NULL,                -- 3-char parent category, e.g. 'I21', 'E43'
    valid_from  TEXT NOT NULL,
    valid_to    TEXT NOT NULL,
    source_id   TEXT NOT NULL REFERENCES sources(source_id)
);

CREATE INDEX idx_cim10_category3 ON cim10_codes(category3);

CREATE TABLE ccam_codes (
    code         TEXT NOT NULL,               -- 7-char CCAM code, e.g. 'DDQH009'
    pmsi_ext     TEXT NOT NULL DEFAULT '',    -- ATIH PMSI extension, e.g. '-01', or '' if none
    label        TEXT NOT NULL,
    chapter_path TEXT NOT NULL,               -- Hierarchical node path, e.g. '04/04.01/04.01.03'
    activities   TEXT NOT NULL DEFAULT '1',   -- Comma-separated allowed activities, e.g. '1,4'
    phases       TEXT NOT NULL DEFAULT '0',   -- Comma-separated allowed phases, e.g. '0'
    valid_from   TEXT NOT NULL,
    valid_to     TEXT NOT NULL,
    source_id    TEXT NOT NULL REFERENCES sources(source_id),
    PRIMARY KEY (code, pmsi_ext)
);

CREATE INDEX idx_ccam_code ON ccam_codes(code);
CREATE INDEX idx_ccam_chapter ON ccam_codes(chapter_path);

CREATE TABLE ccam_hierarchy_notes (
    note_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    node_code   TEXT NOT NULL,                -- Chapter/subchapter/paragraph code OR 7-char CCAM code
    parent_node TEXT,                         -- NULL for top-level chapter
    note_type   TEXT NOT NULL CHECK (note_type IN ('inclusion', 'exclusion', 'codage', 'facturation', 'autre')),
    body        TEXT NOT NULL,
    source_id   TEXT NOT NULL REFERENCES sources(source_id)
);

CREATE INDEX idx_ccam_notes_node ON ccam_hierarchy_notes(node_code);
CREATE INDEX idx_ccam_notes_parent ON ccam_hierarchy_notes(parent_node);

-- ---------------------------------------------------------------------------
-- 3. Extensible regulatory documents + native FTS5 (BM25)
-- ---------------------------------------------------------------------------
CREATE TABLE documents (
    doc_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id    TEXT NOT NULL REFERENCES sources(source_id),
    code_ref     TEXT,                        -- Optional CIM-10 or CCAM code for exact lookup (NULL for narrative guides)
    section_path TEXT NOT NULL DEFAULT '',
    title        TEXT NOT NULL DEFAULT '',
    body         TEXT NOT NULL
);

CREATE INDEX idx_documents_source_code ON documents(source_id, code_ref);
CREATE INDEX idx_documents_code_ref ON documents(code_ref);

CREATE VIRTUAL TABLE documents_fts USING fts5(
    title,
    body,
    code_ref,
    content='documents',
    content_rowid='doc_id',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER documents_ai AFTER INSERT ON documents BEGIN
    INSERT INTO documents_fts(rowid, title, body, code_ref)
    VALUES (new.doc_id, new.title, new.body, COALESCE(new.code_ref, ''));
END;

CREATE TRIGGER documents_ad AFTER DELETE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, body, code_ref)
    VALUES ('delete', old.doc_id, old.title, old.body, COALESCE(old.code_ref, ''));
END;

CREATE TRIGGER documents_au AFTER UPDATE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, body, code_ref)
    VALUES ('delete', old.doc_id, old.title, old.body, COALESCE(old.code_ref, ''));
    INSERT INTO documents_fts(rowid, title, body, code_ref)
    VALUES (new.doc_id, new.title, new.body, COALESCE(new.code_ref, ''));
END;

-- ---------------------------------------------------------------------------
-- 4. Embedded sentinel verification audit trail
-- ---------------------------------------------------------------------------
CREATE TABLE sentinel_results (
    sentinel_id TEXT PRIMARY KEY,
    source_id   TEXT NOT NULL REFERENCES sources(source_id),
    passed      INTEGER NOT NULL CHECK (passed IN (0, 1)),
    detail      TEXT NOT NULL DEFAULT '',
    checked_at  TEXT NOT NULL
);
