export const VERSION = 12;

// Migration 012: the thread-prune quarantine table (#923 PR B2)
//
// One CREATE TABLE and one CREATE INDEX. It touches no existing table, no
// existing row and no trigger, so the runner sets no `disableForeignKeys` (no
// rebuild, no FK to re-check) and migration 011's FTS rowid coupling is
// untouched — see 011_fts_rowid_keyed.ts before adding any migration that
// rebuilds or VACUUMs orbital_threads/orbital_replies.
//
// ---------------------------------------------------------------------------
// WHAT THE TABLE IS FOR
// ---------------------------------------------------------------------------
//
// A thread the client believes was deleted server-side is never destroyed on
// the evidence of inference. It is first QUARANTINED: hidden from the lists and
// from search while every byte stays on disk (thread row, replies, FTS rows,
// media files). Destruction needs a LATER app session, ≥ 24 h and a SECOND
// explicit 404 from `GET /api/threads/:threadId`. This table is where that
// proof lives, so a crash or a relaunch cannot lose it — and so the whole
// feature can be disabled or reversed by writing to this table alone, which
// touches no content. There are two reversals, neither of them destructive:
// `UPDATE … SET first_404_at_ms = NULL, confirmations = 0`
// (`unhideAllQuarantined`), which bootstrap runs on every `dry-run` launch and
// which keeps the cooldown and coverage bookkeeping (#1042), and `DELETE FROM
// thread_prune_quarantine` (`clearQuarantine`), the kill switch, which bootstrap
// runs only when the mode is `off` and which a local wipe, a key recovery and an
// orbit dissolve also run.
//
// ---------------------------------------------------------------------------
// ONE TABLE, TWO KINDS OF ROW
// ---------------------------------------------------------------------------
//
//  - `first_404_at_ms IS NULL` — a BOOKKEEPING row. It remembers only
//    `last_checked_at_ms` / `last_outcome`, so the confirmation stage can order
//    candidates (due, then never-checked, then least-recently-checked), honour
//    a per-id cooldown, and report how many distinct ids an install has ever
//    checked. It has NO read-path effect whatsoever: nothing is hidden by it.
//    This is the only row shape the shipped dry-run mode ever writes.
//  - `first_404_at_ms IS NOT NULL` — an actual QUARANTINE. This is the only
//    predicate the exclusion Set and the hard-delete gate read.
//
// One table rather than two keeps an id's history in one place and makes
// "hide it now" an UPDATE instead of a cross-table move; the alternative buys
// nothing but a join.
//
// ---------------------------------------------------------------------------
// WHY A TABLE AND NOT COLUMNS ON orbital_threads
// ---------------------------------------------------------------------------
//
//  (i)   `SAVE_THREAD_SQL`'s `DO UPDATE SET` lists every non-id column by
//        design (migration 011), so a quarantine column would either be
//        clobbered by the next server page or need a carve-out in the exact
//        statement that exists to avoid carve-outs.
//  (ii)  A server page rewriting a thread row must never silently un-hide or
//        re-hide it. A separate table makes that a deliberate call.
//  (iii) One UPDATE over this table un-hides everything, and `DELETE FROM
//        thread_prune_quarantine` disables the whole feature — either reversal
//        without touching a byte of content.
//  (iv)  The lifecycles differ: thread rows are server-owned and rewritten
//        constantly; these rows are client-only session evidence.
//
// ---------------------------------------------------------------------------
// COLUMNS
// ---------------------------------------------------------------------------
//
//  thread_id          TEXT PRIMARY KEY. No FK to orbital_threads: migration 003
//                     dropped the media FKs for the same reason — a row here
//                     must survive its thread being deleted by the hard-delete
//                     pass, which deletes the thread row first and clears this
//                     row afterwards. An orphan here is inert (it hides a row
//                     that no longer exists) and is cleared by
//                     `deleteQuarantineRows` after that pass, or by the next
//                     `clearQuarantine` — a wipe, a key recovery, an orbit
//                     dissolve or an `off` launch, no longer every launch
//                     (#1042; orphan hygiene is #1044).
//  conversation_id    TEXT NOT NULL, indexed. The dissolved-orbit reconcile and
//                     the per-orbit pass both read by it, and it must be
//                     readable WITHOUT joining a thread row that may be gone.
//  first_404_at_ms    INTEGER, NULL = bookkeeping only (see above). Set once, at
//                     the first 404 that is allowed to hide; a second 404 bumps
//                     `confirmations` and leaves this value alone, because the
//                     24 h age gate measures from the FIRST one.
//  last_checked_at_ms INTEGER NOT NULL — every row has been checked at least
//                     once by construction, which is what makes `COUNT(*)` the
//                     coverage number.
//  last_outcome       TEXT NOT NULL — the classifier's verdict ('404', '200',
//                     'other'). Reported, never read as a gate.
//  confirmations      INTEGER NOT NULL DEFAULT 0 — how many explicit 404s have
//                     been recorded. The hard-delete gate needs a second one.
//
// EVERY timestamp in this table is epoch MILLISECONDS written only from
// `Date.now()`. The `_ms` suffix is the unit note: unlike orbital_threads'
// mixed-unit columns (#844), no legacy seconds value can exist in a column this
// migration creates, so no `toMillis` tolerance is needed or wanted here.
//
// No CHECK constraints, matching 001-011: the repository is the only writer and
// a CHECK would force a table rebuild under forward-only migrations if the
// outcome vocabulary ever grew.

export const SQL = `
CREATE TABLE IF NOT EXISTS thread_prune_quarantine (
  thread_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  first_404_at_ms INTEGER,
  last_checked_at_ms INTEGER NOT NULL,
  last_outcome TEXT NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_thread_prune_quarantine_conversation
  ON thread_prune_quarantine(conversation_id);
`;
