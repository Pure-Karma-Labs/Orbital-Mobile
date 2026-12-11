export const VERSION = 11;

// Migration 011: rowid-keyed FTS5 triggers (#923 PR B1)
//
// IRREVERSIBLE, and it rewrites DERIVED content only. It drops and recreates
// both FTS5 tables and all six 005 triggers; it touches no row of
// orbital_threads or orbital_replies, and no timestamp column (so
// threadRepository's mixed-unit note is unaffected).
//
// ---------------------------------------------------------------------------
// THE INVARIANT THIS MIGRATION ESTABLISHES
// ---------------------------------------------------------------------------
//
//   An FTS row's rowid IS its parent row's rowid.
//
//   thread_fts.rowid == orbital_threads.rowid
//   reply_fts.rowid  == orbital_replies.rowid
//
// Two consequences, both load-bearing:
//
//  1. NEVER rebuild (the 12-step table-rebuild pattern 003/004 use) or VACUUM
//     orbital_threads / orbital_replies without rebuilding FTS in the same
//     migration. Both tables have a TEXT PRIMARY KEY, so their rowid is an
//     implicit one: SQLite is free to renumber it on a VACUUM, and a rebuild
//     assigns fresh rowids outright. Either one silently de-couples every FTS
//     row from its parent — searches then return other members' threads and a
//     delete clears the wrong row. Nothing in this app runs VACUUM today
//     (verified by grep over src/, #923); a future migration that rebuilds
//     either table must re-run this migration's rebuild block.
//  2. `saveThread`/`saveReply` must never go back to `INSERT OR REPLACE`.
//     REPLACE deletes the row and inserts a new one, which assigns a NEW
//     rowid, so the old FTS row is orphaned PERMANENTLY — nothing can delete a
//     rowid that no longer exists. They use `INSERT … ON CONFLICT(id) DO
//     UPDATE SET …`, which preserves the rowid and fires the `_au` trigger.
//     A `check-security-invariants` clause bans the REPLACE form in src/, and
//     a `migrations.ddl.test.ts` leg documents the orphan it would create.
//
// ---------------------------------------------------------------------------
// WHY
// ---------------------------------------------------------------------------
//
// The 005 triggers delete FTS rows by the UNINDEXED columns `thread_id` /
// `reply_id` (005:63-69). An UNINDEXED FTS5 column has no index, so each
// delete is a full scan of the FTS table: measured on node:sqlite, deleting
// 1 000 threads and 5 000 replies out of a 10 000-thread cache took 42 867 ms.
// Keyed on rowid — FTS5's only real key — the same work takes 46.7 ms.
//
// Worse, `recursive_triggers` is OFF (connection.ts), so `INSERT OR REPLACE`
// never fired `_ad` but did fire `_ai`: three re-saves of one thread left four
// thread_fts rows. `searchAll` dedupes by thread_id in JS, so that was
// invisible to members, but the index grew on every refresh. The rebuild
// below collapses every duplicate accumulated to date.
//
// Rejected: `PRAGMA recursive_triggers = ON`. It fixes the duplicates but
// makes every re-save pay a full FTS scan, moving the cost onto the hot path.
//
// ---------------------------------------------------------------------------
// ORPHAN TOLERANCE
// ---------------------------------------------------------------------------
//
// The runner has no newer-DB guard, so a build with migrations up to 010 can
// open a v11 database: its 005-shaped triggers would write FTS rows that this
// build's rowid-keyed `_ad` cannot reach, leaving a stray row at a rowid a
// later INSERT may reuse. Inserting a duplicate rowid into an FTS5 table is a
// constraint error, which would abort the PARENT write — a thread that can
// never be cached again. So `_ai` and `_au` both run
// `DELETE FROM <fts> WHERE rowid = new.rowid` FIRST, unconditionally, and only
// then insert. A stray row can therefore cost a stale search hit until its
// rowid is next written, never a failed write.
//
// The delete half of `_au` is unconditional for a second reason: it is the
// NULL-body arm. 005 guarded the whole trigger with
// `WHEN new.body IS NOT NULL`, so a body that was cleared left its old
// plaintext in the FTS index forever. Here the guard sits on the re-insert
// (`INSERT … SELECT … WHERE new.body IS NOT NULL`) instead, so clearing a body
// removes its FTS row.
//
// `AFTER UPDATE OF <cols>` is kept from 005: the triggers must not fire on a
// reply_count or pinned update, which cannot change indexed content. The
// UPSERT's `DO UPDATE SET` names title/body/author_username, so it always
// fires `_au`.
//
// The reply rebuild keeps 005's INNER JOIN onto orbital_threads: a reply whose
// thread row is absent (WS arrival out of order) is indexed by the trigger with
// a NULL conversation_id, and `searchAll` filters `conversation_id = ?`, so
// such a row was never reachable by any search. Dropping it here is consistent
// with 005's own backfill, and the next save of that reply re-indexes it.
//
// Exactly six triggers exist after this migration, the same six names 005
// created — `reply_fts_au` already existed at 005:53 and is REPLACED, not
// added. The runner does NOT set `disableForeignKeys`: nothing here rebuilds a
// parent table, so there is no FK to re-check.

export const SQL = `
-- ============================================================
-- Drop all six 005 triggers by name, then both virtual tables
-- ============================================================

DROP TRIGGER IF EXISTS thread_fts_ai;
DROP TRIGGER IF EXISTS thread_fts_au;
DROP TRIGGER IF EXISTS thread_fts_ad;
DROP TRIGGER IF EXISTS reply_fts_ai;
DROP TRIGGER IF EXISTS reply_fts_au;
DROP TRIGGER IF EXISTS reply_fts_ad;

DROP TABLE IF EXISTS thread_fts;
DROP TABLE IF EXISTS reply_fts;

-- ============================================================
-- Recreate both FTS5 tables (same columns as 005)
-- ============================================================

CREATE VIRTUAL TABLE thread_fts USING fts5(
  thread_id UNINDEXED,
  conversation_id UNINDEXED,
  title,
  body,
  author_username
);

CREATE VIRTUAL TABLE reply_fts USING fts5(
  reply_id UNINDEXED,
  thread_id UNINDEXED,
  conversation_id UNINDEXED,
  body,
  author_username
);

-- ============================================================
-- Auto-sync triggers: INSERT (orphan-tolerant)
-- ============================================================

CREATE TRIGGER thread_fts_ai AFTER INSERT ON orbital_threads BEGIN
  DELETE FROM thread_fts WHERE rowid = new.rowid;
  INSERT INTO thread_fts(rowid, thread_id, conversation_id, title, body, author_username)
    SELECT new.rowid, new.id, new.conversation_id, new.title, new.body, new.author_username
    WHERE new.body IS NOT NULL;
END;

CREATE TRIGGER reply_fts_ai AFTER INSERT ON orbital_replies BEGIN
  DELETE FROM reply_fts WHERE rowid = new.rowid;
  INSERT INTO reply_fts(rowid, reply_id, thread_id, conversation_id, body, author_username)
    SELECT new.rowid, new.id, new.thread_id,
      (SELECT conversation_id FROM orbital_threads WHERE id = new.thread_id),
      new.body, new.author_username
    WHERE new.body IS NOT NULL;
END;

-- ============================================================
-- Auto-sync triggers: UPDATE (unconditional delete, guarded re-insert)
-- ============================================================

CREATE TRIGGER thread_fts_au AFTER UPDATE OF title, body, author_username ON orbital_threads BEGIN
  DELETE FROM thread_fts WHERE rowid = new.rowid;
  INSERT INTO thread_fts(rowid, thread_id, conversation_id, title, body, author_username)
    SELECT new.rowid, new.id, new.conversation_id, new.title, new.body, new.author_username
    WHERE new.body IS NOT NULL;
END;

CREATE TRIGGER reply_fts_au AFTER UPDATE OF body, author_username ON orbital_replies BEGIN
  DELETE FROM reply_fts WHERE rowid = new.rowid;
  INSERT INTO reply_fts(rowid, reply_id, thread_id, conversation_id, body, author_username)
    SELECT new.rowid, new.id, new.thread_id,
      (SELECT conversation_id FROM orbital_threads WHERE id = new.thread_id),
      new.body, new.author_username
    WHERE new.body IS NOT NULL;
END;

-- ============================================================
-- Auto-sync triggers: DELETE (rowid-keyed — the point of 011)
-- ============================================================

CREATE TRIGGER thread_fts_ad AFTER DELETE ON orbital_threads BEGIN
  DELETE FROM thread_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER reply_fts_ad AFTER DELETE ON orbital_replies BEGIN
  DELETE FROM reply_fts WHERE rowid = old.rowid;
END;

-- ============================================================
-- Rebuild both tables from the source rows, rowid = parent rowid.
-- Also collapses every duplicate the pre-011 REPLACE path accumulated.
-- ============================================================

INSERT INTO thread_fts(rowid, thread_id, conversation_id, title, body, author_username)
  SELECT rowid, id, conversation_id, title, body, author_username
  FROM orbital_threads WHERE body IS NOT NULL;

INSERT INTO reply_fts(rowid, reply_id, thread_id, conversation_id, body, author_username)
  SELECT r.rowid, r.id, r.thread_id, t.conversation_id, r.body, r.author_username
  FROM orbital_replies r
  JOIN orbital_threads t ON r.thread_id = t.id
  WHERE r.body IS NOT NULL;
`;
