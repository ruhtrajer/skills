"""
Minimal builder, reader, sentinel verifier, and year-over-year diff scaffold
for versioned PMSI regulatory SQLite bundles (`base-documentaire-pmsi`).

Illustrative scaffold (~210 LoC) to copy and specialize with concrete source
ingestors (LIBCIM10MULTI, CIM-10 Vol.1, Guide MCO, BZH-CoCoA, CCAM PMSI, ...).
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import pathlib
import sqlite3
from dataclasses import dataclass
from typing import Any, Callable, Protocol


# ---- 1. Temporal routing (PMSI campaign: March 1 N -> Feb 28/29 N+1) --------
def select_pmsi_campaign(discharge_date: dt.date) -> str:
    """Return the PMSI campaign year governing a stay based on discharge date."""
    year = discharge_date.year if discharge_date.month >= 3 else discharge_date.year - 1
    return f"pmsi-{year}"


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---- 2. Extensible source ingestor contract ---------------------------------
@dataclass(frozen=True)
class SourceMeta:
    source_id: str
    kind: str            # nomenclature | reglementaire | doctrine | jurisprudence | interne
    authority_rank: int  # 1=opposable, 2=doctrine, 3=jurisprudence, 4=interne
    version: str
    valid_from: str      # YYYY-MM-DD
    valid_to: str        # YYYY-MM-DD
    raw_path: pathlib.Path
    origin_url: str = ""


class SourceIngestor(Protocol):
    def meta(self) -> SourceMeta: ...
    def ingest(self, conn: sqlite3.Connection) -> None: ...


@dataclass(frozen=True)
class SentinelCheck:
    sentinel_id: str
    source_id: str
    check_fn: Callable[[sqlite3.Connection], tuple[bool, str]]


# ---- 3. Atomic SQLite bundle builder ----------------------------------------
def build_bundle(
    bundle_dir: pathlib.Path,
    campaign: str,
    valid_from: str,
    valid_to: str,
    schema_sql_path: pathlib.Path,
    ingestors: list[SourceIngestor],
    sentinels: list[SentinelCheck],
) -> pathlib.Path:
    """Build `corpus.sqlite` atomically, run sentinels, and write `manifest.json`."""
    bundle_dir.mkdir(parents=True, exist_ok=True)
    tmp_db = bundle_dir / "corpus.sqlite.tmp"
    final_db = bundle_dir / "corpus.sqlite"
    if tmp_db.exists():
        tmp_db.unlink()

    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    manifest_sources: list[dict[str, Any]] = []

    conn = sqlite3.connect(tmp_db)
    try:
        conn.executescript(schema_sql_path.read_text(encoding="utf-8"))
        conn.executemany(
            "INSERT INTO bundle_meta(key, value) VALUES (?, ?)",
            [
                ("schema_version", "1.0"),
                ("campaign", campaign),
                ("valid_from", valid_from),
                ("valid_to", valid_to),
                ("built_at", now_iso),
            ],
        )

        for ing in ingestors:
            m = ing.meta()
            raw_hash = sha256_file(m.raw_path)
            conn.execute(
                """
                INSERT INTO sources(
                    source_id, kind, authority_rank, version,
                    valid_from, valid_to, origin_url, raw_filename, raw_sha256, ingested_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    m.source_id, m.kind, m.authority_rank, m.version,
                    m.valid_from, m.valid_to, m.origin_url, m.raw_path.name, raw_hash, now_iso,
                ),
            )
            ing.ingest(conn)
            manifest_sources.append({
                "source_id": m.source_id,
                "kind": m.kind,
                "authority_rank": m.authority_rank,
                "version": m.version,
                "origin_url": m.origin_url,
                "raw_filename": m.raw_path.name,
                "raw_sha256": raw_hash,
            })

        # Run blocking sentinel suite before finalizing
        failures: list[str] = []
        for s in sentinels:
            ok, detail = s.check_fn(conn)
            conn.execute(
                "INSERT INTO sentinel_results(sentinel_id, source_id, passed, detail, checked_at) VALUES (?, ?, ?, ?, ?)",
                (s.sentinel_id, s.source_id, int(ok), detail, now_iso),
            )
            if not ok:
                failures.append(f"{s.sentinel_id}: {detail}")

        conn.execute("INSERT INTO documents_fts(documents_fts) VALUES('optimize')")
        if conn.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Foreign key check failed")
        if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("SQLite integrity_check failed")

        conn.commit()
        conn.execute("VACUUM")
    finally:
        conn.close()

    if failures:
        tmp_db.unlink(missing_ok=True)
        raise RuntimeError(f"Sentinel checks failed: {failures}")

    if final_db.exists():
        os.chmod(final_db, 0o644)
    tmp_db.replace(final_db)
    os.chmod(final_db, 0o444)

    manifest = {
        "campaign": campaign,
        "valid_from": valid_from,
        "valid_to": valid_to,
        "schema_version": "1.0",
        "corpus_sha256": sha256_file(final_db),
        "sources": manifest_sources,
        "status": "draft",  # Promote to "certified" only after T7 regression suite passes
    }
    (bundle_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return final_db


# ---- 4. Read-only corpus reader (for T7 Step 2 & Outer Verification Loop) ---
class CorpusReader:
    def __init__(self, db_path: pathlib.Path) -> None:
        self.conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        self.conn.row_factory = sqlite3.Row

    def close(self) -> None:
        self.conn.close()

    def lookup_cim10(self, code: str, stay_date: str) -> dict[str, Any] | None:
        row = self.conn.execute(
            """
            SELECT code, label, mco_type, category3, valid_from, valid_to
            FROM cim10_codes
            WHERE code = ? AND ? BETWEEN valid_from AND valid_to
            """,
            (code.upper(), stay_date),
        ).fetchone()
        return dict(row) if row else None

    def lookup_ccam_with_notes(
        self, code: str, stay_date: str, pmsi_ext: str = ""
    ) -> dict[str, Any] | None:
        """Return CCAM act metadata plus all inherited chapter/subchapter notes."""
        act = self.conn.execute(
            """
            SELECT code, pmsi_ext, label, chapter_path, activities, phases, valid_from, valid_to
            FROM ccam_codes
            WHERE code = ? AND pmsi_ext = ? AND ? BETWEEN valid_from AND valid_to
            """,
            (code.upper(), pmsi_ext, stay_date),
        ).fetchone()
        if not act:
            return None

        # Walk up the hierarchy from act node to chapter root
        notes = self.conn.execute(
            """
            WITH RECURSIVE ancestors(node_code, parent_node, depth) AS (
                SELECT node_code, parent_node, 0
                FROM ccam_hierarchy_notes
                WHERE node_code = ?
                UNION
                SELECT n.node_code, n.parent_node, a.depth + 1
                FROM ccam_hierarchy_notes n
                JOIN ancestors a ON n.node_code = a.parent_node
                WHERE a.depth < 10
            )
            SELECT DISTINCT n.node_code, n.note_type, n.body, a.depth
            FROM ccam_hierarchy_notes n
            JOIN ancestors a ON n.node_code = a.node_code
            ORDER BY a.depth DESC, n.note_id ASC
            """,
            (act["code"],),
        ).fetchall()
        return {"act": dict(act), "notes": [dict(r) for r in notes]}

    def lookup_code_docs(
        self, code: str, max_authority_rank: int = 2, limit: int = 6
    ) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT d.source_id, s.authority_rank, d.code_ref, d.section_path, d.title, d.body
            FROM documents d
            JOIN sources s ON s.source_id = d.source_id
            WHERE d.code_ref = ? AND s.authority_rank <= ?
            ORDER BY s.authority_rank ASC, d.doc_id ASC
            LIMIT ?
            """,
            (code.upper(), max_authority_rank, limit),
        ).fetchall()
        return [dict(r) for r in rows]

    def search_bm25(
        self,
        query: str,
        *,
        source_ids: tuple[str, ...] | None = None,
        max_authority_rank: int = 2,
        limit: int = 5,
    ) -> list[dict[str, Any]]:
        """Run native SQLite FTS5 BM25 search filtered by source and authority."""
        params: list[Any] = [query, max_authority_rank]
        src_clause = ""
        if source_ids:
            placeholders = ",".join("?" for _ in source_ids)
            src_clause = f"AND d.source_id IN ({placeholders})"
            params.extend(source_ids)
        params.append(limit)

        rows = self.conn.execute(
            f"""
            SELECT d.source_id, s.authority_rank, d.code_ref, d.section_path, d.title, d.body,
                   bm25(documents_fts) AS score
            FROM documents_fts
            JOIN documents d ON d.doc_id = documents_fts.rowid
            JOIN sources s ON s.source_id = d.source_id
            WHERE documents_fts MATCH ? AND s.authority_rank <= ? {src_clause}
            ORDER BY score ASC
            LIMIT ?
            """,
            params,
        ).fetchall()
        return [dict(r) for r in rows]


# ---- 5. Year-over-year SQL diff (N-1 -> N) ----------------------------------
def diff_bundles(old_db: pathlib.Path, new_db: pathlib.Path) -> dict[str, dict[str, int]]:
    """Compute added/removed/changed counts for CIM-10 and CCAM between campaigns."""
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("ATTACH DATABASE ? AS old_b", (str(old_db),))
        conn.execute("ATTACH DATABASE ? AS new_b", (str(new_db),))

        def count(sql: str) -> int:
            return int(conn.execute(sql).fetchone()[0])

        return {
            "cim10": {
                "added": count("SELECT COUNT(*) FROM new_b.cim10_codes n LEFT JOIN old_b.cim10_codes o ON o.code=n.code WHERE o.code IS NULL"),
                "removed": count("SELECT COUNT(*) FROM old_b.cim10_codes o LEFT JOIN new_b.cim10_codes n ON n.code=o.code WHERE n.code IS NULL"),
                "changed": count("SELECT COUNT(*) FROM new_b.cim10_codes n JOIN old_b.cim10_codes o ON o.code=n.code WHERE n.label!=o.label OR n.mco_type!=o.mco_type"),
            },
            "ccam": {
                "added": count("SELECT COUNT(*) FROM new_b.ccam_codes n LEFT JOIN old_b.ccam_codes o ON o.code=n.code AND o.pmsi_ext=n.pmsi_ext WHERE o.code IS NULL"),
                "removed": count("SELECT COUNT(*) FROM old_b.ccam_codes o LEFT JOIN new_b.ccam_codes n ON n.code=o.code AND n.pmsi_ext=o.pmsi_ext WHERE n.code IS NULL"),
                "changed": count("SELECT COUNT(*) FROM new_b.ccam_codes n JOIN old_b.ccam_codes o ON o.code=n.code AND o.pmsi_ext=n.pmsi_ext WHERE n.label!=o.label OR n.valid_to!=o.valid_to"),
            },
        }
    finally:
        conn.close()
