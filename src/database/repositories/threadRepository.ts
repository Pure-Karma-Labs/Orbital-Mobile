/**
 * Thread persistence repository — CRUD operations on orbital_threads.
 *
 * Stores decrypted thread data (title, body, author_username) for local
 * hydration and offline viewing. Encrypted blob columns are left NULL;
 * decryption happens in the service layer before data reaches here.
 *
 * Timestamps: epoch MILLISECONDS in both the DB and the store since #844
 * (orbital_replies made the same move in #821). Rows written before that hold
 * epoch seconds and persist indefinitely (no migration; only server-returned
 * threads are rewritten); mapRowToThread reads either via toMillis (see
 * ../timestampUnits). Never add a WHERE / LIMIT / OFFSET range predicate on
 * these columns without a backfill migration first.
 */

import { queryOne, queryMany, execute } from '../queryHelpers';
import { getDatabase } from '../connection';
import { isDatabaseInitialized } from '../connection';
import { SECONDS_CEILING, toMillis } from '../timestampUnits';
import { getQuarantinedIdSet } from './threadQuarantineRepository';
import type { Thread } from '../../types/store';

// ============================================================
// Write operations
// ============================================================

/**
 * The exact statement {@link saveThread} binds.
 *
 * Exported for ONE reason: `migrations.ddl.test.ts` executes it against the
 * real migration chain on `node:sqlite`, and a hand copy there could drift out
 * of the rowid coupling it exists to prove. Nothing else may use it — every
 * writer of orbital_threads goes through `saveThread`.
 *
 * The three import-display columns (migration 010, #927) are APPENDED at
 * positions 14-16, after sync_status — the order every existing column sits in
 * is load-bearing for the positional params `saveThread` builds.
 */
export const SAVE_THREAD_SQL = `INSERT INTO orbital_threads
    (id, conversation_id, author_id, title, body, author_username,
     content_type, pinned, reply_count, last_reply_at,
     created_at, updated_at, sync_status,
     is_import, import_source, media_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      conversation_id = excluded.conversation_id,
      author_id = excluded.author_id,
      title = excluded.title,
      body = excluded.body,
      author_username = excluded.author_username,
      content_type = excluded.content_type,
      pinned = excluded.pinned,
      reply_count = excluded.reply_count,
      last_reply_at = excluded.last_reply_at,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      sync_status = excluded.sync_status,
      is_import = excluded.is_import,
      import_source = excluded.import_source,
      media_count = excluded.media_count,
      title_encrypted = NULL,
      title_iv = NULL,
      body_encrypted = NULL,
      body_iv = NULL`;

/**
 * Insert or update a thread row. Writes plaintext columns only;
 * encrypted blob columns are explicitly NULLed.
 *
 * UPSERT, never `INSERT OR REPLACE` (#923 migration 011). The FTS5 index is
 * keyed on this row's **rowid**: REPLACE deletes the row and inserts a new one,
 * taking a new rowid, which orphans the old `thread_fts` row PERMANENTLY —
 * nothing can delete a rowid that no longer exists. `ON CONFLICT(id) DO UPDATE`
 * keeps the rowid and fires `thread_fts_au`, so the index stays one row per
 * thread. A `check-security-invariants` clause bans the REPLACE form here.
 *
 * The `DO UPDATE SET` must list EVERY non-id column, and must keep NULLing
 * `title_encrypted`/`title_iv`/`body_encrypted`/`body_iv`: that is what makes
 * it byte-equivalent to the REPLACE it replaced (REPLACE left unlisted columns
 * at their defaults). A column added to this table without a line here would
 * silently keep its old value on the next server page.
 */
export function saveThread(thread: Thread): void {
  if (!isDatabaseInitialized()) return;

  const params = [
    thread.id,
    thread.conversationId,
    thread.authorId,
    thread.title ?? null,
    thread.body ?? null,
    thread.authorUsername,
    // THE THREE NOT NULL-WITH-DEFAULT COLUMNS ARE COALESCED AT THE BIND, to
    // their own schema defaults (#1040 review advisory, measured on node:sqlite
    // against migration 004's real column definitions).
    //
    // `INSERT OR REPLACE` resolved a NULL in a NOT NULL column by substituting
    // that column's DEFAULT — so a server or WS payload missing one of these
    // fields self-healed silently. The UPSERT ABORTS instead, on both the
    // insert and the DO UPDATE half. That abort propagates out of
    // `saveThreadBatch`'s `BEGIN IMMEDIATE` and the caller catches it per page,
    // so ONE malformed thread cost the WHOLE page its local cache, invisibly.
    //
    // These are the schema's own defaults, restoring exactly what REPLACE did
    // rather than inventing a new policy: `content_type` 'text',
    // `reply_count` 0, `sync_status` 'synced'. `??`, never `||`: an empty-string
    // `syncStatus` must stay '' and NOT become 'synced', because the prune path
    // treats anything other than 'synced' as a shield (getThreadPruneFacts), and
    // `||` would quietly un-shield it.
    //
    // `created_at`/`updated_at` are NOT NULL with NO default, so a NaN date
    // still aborts — pre-existing, unchanged by #923, documented in
    // ../timestampUnits.ts. `pinned` and `is_import` are booleans and cannot be
    // null.
    thread.contentType ?? 'text',
    thread.pinned ? 1 : 0,
    thread.replyCount ?? 0,
    thread.lastReplyAt != null ? Math.floor(thread.lastReplyAt) : null,
    Math.floor(thread.createdAt),
    Math.floor(thread.updatedAt),
    thread.syncStatus ?? 'synced',
    thread.isImport ? 1 : 0,
    thread.importSource ?? null,
    thread.mediaCount != null ? Math.floor(thread.mediaCount) : null,
  ];

  execute(SAVE_THREAD_SQL, params);
}

/**
 * Batch-insert threads in a single transaction.
 * Uses BEGIN IMMEDIATE / COMMIT with ROLLBACK on error.
 */
export function saveThreadBatch(conversationId: string, threads: Thread[]): void {
  if (!isDatabaseInitialized() || threads.length === 0) return;

  const db = getDatabase();
  db.executeSync('BEGIN IMMEDIATE');
  try {
    for (const thread of threads) {
      // Ensure all threads in the batch belong to the declared conversation
      const t = thread.conversationId === conversationId ? thread : { ...thread, conversationId };
      saveThread(t);
    }
    db.executeSync('COMMIT');
  } catch (error) {
    db.executeSync('ROLLBACK');
    throw error;
  }
}

// ============================================================
// Read operations
// ============================================================

interface ThreadRow {
  id: string;
  conversation_id: string;
  author_id: string;
  title: string | null;
  body: string | null;
  author_username: string | null;
  content_type: string;
  pinned: number;
  reply_count: number;
  /** Epoch ms since #844; legacy rows hold seconds — read via toMillis. */
  last_reply_at: number | null;
  /** Epoch ms since #844; legacy rows hold seconds — read via toMillis. */
  created_at: number;
  /** Epoch ms since #844; legacy rows hold seconds — read via toMillis. */
  updated_at: number;
  sync_status: string;
  /** Migration 010; absent on a row read from a pre-010 cache. */
  is_import?: number | null;
  /** Migration 010; 'facebook' | 'instagram', else unknown. */
  import_source?: string | null;
  /** Migration 010; NULL = unknown count. */
  media_count?: number | null;
}

/** The two values {@link Thread.importSource} may hold. Anything else is NULL. */
const IMPORT_SOURCES: readonly string[] = ['facebook', 'instagram'];

/**
 * How many ids one `IN (…)` statement in this module binds.
 *
 * SQLite's compile-time `SQLITE_MAX_VARIABLE_NUMBER` is 999 on the older
 * builds this app has shipped against; 200 keeps a wide margin and keeps each
 * statement's string short enough to parse cheaply.
 */
const ID_CHUNK_SIZE = 200;

function mapRowToThread(row: ThreadRow): Thread {
  // Validate on READ rather than with a CHECK constraint (see migration 010).
  // A pre-010 row has none of these columns at all, so every branch has to
  // survive `undefined` as well as a junk value: such a row hydrates as
  // non-import with an unknown count and corrects on the next fetch.
  const mediaCount =
    typeof row.media_count === 'number' &&
    Number.isInteger(row.media_count) &&
    row.media_count >= 0
      ? row.media_count
      : null;

  return {
    id: row.id,
    conversationId: row.conversation_id,
    authorId: row.author_id,
    authorUsername: row.author_username ?? '',
    title: row.title,
    body: row.body,
    contentType: (row.content_type as Thread['contentType']) || 'text',
    pinned: row.pinned === 1,
    replyCount: row.reply_count,
    lastReplyAt: row.last_reply_at != null ? toMillis(row.last_reply_at) : null,
    createdAt: toMillis(row.created_at),
    updatedAt: toMillis(row.updated_at),
    syncStatus: (row.sync_status as Thread['syncStatus']) || 'synced',
    isImport: row.is_import === 1,
    importSource:
      typeof row.import_source === 'string' && IMPORT_SOURCES.includes(row.import_source)
        ? (row.import_source as Thread['importSource'])
        : null,
    mediaCount,
  };
}

/**
 * EVERY cached thread id in a conversation — ids only, no decrypt, no mapping
 * (#923 PR B2).
 *
 * THE NO-LIMIT RULE LIVES HERE. This is the read a DECISION is taken on: the
 * prune pass reconciles the local cache against what the server served, so a
 * row it never saw is a row it never considered. Do NOT add a `LIMIT`, an
 * `OFFSET` or any range `WHERE` to this statement. Two separate reasons:
 *  - a bound would silently shrink what "cached" means, and the pass treats
 *    "not served by the server" as evidence — bounding the local side makes
 *    that comparison a comparison between two different sets;
 *  - `created_at` is MIXED-UNIT (#844: rows written before it hold epoch
 *    seconds, ~1000x smaller), so a range predicate on that column is not even
 *    meaningful without a backfill migration first.
 * The bounded read is {@link getRecentThreadsForConversation}, and it is a
 * PAINT, not a decision — see its docstring for why a LIMIT is safe there and
 * nowhere else.
 *
 * EXCLUSION-FREE BY CONTRACT: this read must see quarantined (hidden) rows.
 * The prune's own reads are the one place where a hidden row still has to be
 * visible — it is exactly the row being reasoned about, and filtering it here
 * would make a hidden thread invisible to the stage that would eventually
 * either restore or delete it.
 *
 * Cost at 10k rows: one column, ~400 KB, no decrypt. Skipped entirely by the
 * caller when the conversation has no cached rows.
 *
 * Returns empty array if database is not initialized.
 */
export function getThreadIdsForConversation(conversationId: string): string[] {
  if (!isDatabaseInitialized()) return [];

  const rows = queryMany<{ id: string }>(
    'SELECT id FROM orbital_threads WHERE conversation_id = ?',
    [conversationId],
  );

  return rows.map((r) => r.id);
}

/**
 * The four facts the prune conjunction needs about a thread (#923 PR B2).
 *
 * Hydrated LATE and for the survivors of the cheap set predicates only, so a
 * healthy orbit's per-page cost is set membership and nothing else — normally
 * this is called with an empty list and issues no statement at all.
 */
export interface ThreadPruneFacts {
  id: string;
  /**
   * Epoch MS, normalised through `toMillis` in JS (#844): the column mixes
   * legacy seconds with ms, and the range proof compares this value against a
   * server-derived millisecond boundary. Comparing a raw seconds row against
   * that boundary would make it look ~55 years old and clear every lower
   * bound. A non-finite stored value maps to 0, which `isValidTimestamp`
   * rejects — so a junk row fails the conjunction instead of passing it.
   */
  createdAt: number;
  authorId: string;
  /**
   * The RAW `sync_status` column, deliberately NOT defaulted to `'synced'` the
   * way `mapRowToThread` defaults it for display. On the decision path the
   * fallback is the dangerous direction: an absent or junk value would read as
   * "fully synced, safe to consider" when what it actually means is "unknown".
   * The caller tests `=== 'synced'`, so anything else — including `undefined` —
   * shields the thread.
   *
   * `| undefined` is in the type on purpose, and is not decoration: a row from
   * a partial cache can come back without the column at all, and a caller that
   * reached for `.startsWith(…)` or `.toLowerCase()` would throw INSIDE the
   * prune pass. Compare it, never call methods on it.
   */
  syncStatus: string | undefined;
}

/**
 * Read {@link ThreadPruneFacts} for a set of ids, in chunks of
 * {@link ID_CHUNK_SIZE}.
 *
 * Ids are de-duplicated; unknown ids are simply absent from the result, which
 * is never longer than `ids`. Order is NOT guaranteed — callers index by id.
 *
 * EXCLUSION-FREE BY CONTRACT, for the same reason as
 * {@link getThreadIdsForConversation}: these are the prune's own reads.
 *
 * Returns empty array if database is not initialized.
 */
export function getThreadPruneFacts(ids: readonly string[]): ThreadPruneFacts[] {
  if (!isDatabaseInitialized()) return [];

  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];

  const out: ThreadPruneFacts[] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryMany<{
      id: string;
      author_id: string;
      created_at: number;
      /** Absent on a partial row — see {@link ThreadPruneFacts.syncStatus}. */
      sync_status: string | undefined;
    }>(
      `SELECT id, author_id, created_at, sync_status
         FROM orbital_threads WHERE id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      out.push({
        id: row.id,
        createdAt: toMillis(row.created_at),
        authorId: row.author_id,
        syncStatus: row.sync_status,
      });
    }
  }

  return out;
}

/**
 * Both thread lists order by ACTIVITY, so a bounded read of them must too
 * (`utils/threadActivity`: `threadActivityAt` is the newer of `created_at` and
 * `last_reply_at`). Ordering the LIMIT by `created_at` alone cut an old thread
 * replied to today out of the placeholder although it renders first — and
 * offline, where nothing replaces the placeholder, it never appeared at all.
 *
 * NORMALISED INLINE, because this is a bounded read over a MIXED-UNIT column:
 * rows written before #844 hold epoch seconds (see `../timestampUnits`), which
 * are ~1000x smaller than ms. Comparing the two columns raw would rank a
 * legacy row's seconds against a current row's ms and make the MAX meaningless;
 * the ceiling is bound as a parameter (never interpolated) and multiplies a
 * seconds value up, exactly as `toMillis` does on the way out.
 *
 * `last_reply_at` is nullable, and SQLite's scalar `MAX` returns NULL if ANY
 * argument is NULL — which would sort every thread with no reply last. Hence
 * the explicit NULL branch to 0 rather than `COALESCE` around the whole thing.
 *
 * Ties keep `created_at DESC` after the activity key, mirroring
 * `compareThreadsByActivityDesc`, so the cut is stable between two rows last
 * active in the same millisecond.
 */
const RECENT_THREADS_ACTIVITY_ORDER = `ORDER BY MAX(
      CASE WHEN created_at < ? THEN created_at * 1000 ELSE created_at END,
      CASE
        WHEN last_reply_at IS NULL THEN 0
        WHEN last_reply_at < ? THEN last_reply_at * 1000
        ELSE last_reply_at
      END
    ) DESC,
    CASE WHEN created_at < ? THEN created_at * 1000 ELSE created_at END DESC`;

/**
 * The most recent `limit` threads for a conversation — the PRE-NETWORK
 * placeholder `hydrateThreadsFromLocal` paints before the list request lands
 * (#923).
 *
 * "Most recent" means most recently ACTIVE, the order both lists render in:
 * see {@link RECENT_THREADS_ACTIVITY_ORDER} for the expression and for why the
 * units are normalised inside it.
 *
 * WHY A `LIMIT` IS SAFE HERE AND NOWHERE ELSE. The file-level rule (and the
 * one on {@link getThreadIdsForConversation}) forbids LIMIT/OFFSET/WHERE on
 * these columns because rows written before #844 hold epoch SECONDS, so the
 * raw SQL order is a hint rather than the mapped order. This read answers that
 * by normalising both columns in the ORDER BY, so its cut is taken on the same
 * value the screen sorts by — and it is still a read whose entire output is
 * replaced by the server's own page a moment later. Nothing is reconciled,
 * deleted or counted from this result; it exists so the screen is not blank.
 *
 * There is still NO range predicate (`WHERE`) on either column, and adding one
 * needs a backfill migration first — a `WHERE` decides what exists, where a
 * LIMIT only decides what is painted early.
 *
 * Any read that DECIDES something (pruning, reconciliation, export) must keep
 * using the unbounded one and bound itself on the mapped ms value.
 *
 * QUARANTINED ROWS ARE EXCLUDED (#923 PR B2). This is a list PAINT, and a
 * thread the app has hidden must not reappear in the placeholder a moment
 * before the server's own page replaces it. The filter is a JS membership test
 * over the session Set — never a SQL subquery — so it costs nothing when
 * nothing is quarantined (the normal case) and FAILS OPEN: an unreadable
 * quarantine table hides nothing. It runs AFTER the `LIMIT`, so a hidden row
 * costs one slot of the placeholder rather than changing what the statement
 * means; the bounded read is replaced by the network page regardless.
 *
 * Returns empty array if database is not initialized.
 */
export function getRecentThreadsForConversation(
  conversationId: string,
  limit: number,
): Thread[] {
  if (!isDatabaseInitialized()) return [];
  // A non-positive or non-finite limit would otherwise become `LIMIT -1`
  // (SQLite: no limit at all), silently restoring the unbounded read.
  if (!Number.isFinite(limit) || limit <= 0) return [];

  const rows = queryMany<ThreadRow>(
    `SELECT * FROM orbital_threads WHERE conversation_id = ?
    ${RECENT_THREADS_ACTIVITY_ORDER}
    LIMIT ?`,
    [conversationId, SECONDS_CEILING, SECONDS_CEILING, SECONDS_CEILING, Math.floor(limit)],
  );

  const hidden = getQuarantinedIdSet();
  const visible = hidden.size === 0 ? rows : rows.filter((r) => !hidden.has(r.id));

  return visible.map(mapRowToThread);
}

/**
 * Read a set of threads by id, in chunks (#923).
 *
 * Two callers, both batching a read that used to be per-row: the thread-list
 * page pipeline's recency fallback (one query per page instead of one per row
 * that is not already in the store) and the search path, which has to reach
 * rows the entity map no longer holds after a trim.
 *
 * Ids are de-duplicated; unknown ids are simply absent from the result, which
 * is never longer than `ids`. Order is NOT guaranteed — callers index the
 * result by id.
 *
 * NOT FILTERED by the quarantine (#923 PR B2), deliberately. A shared batch
 * read must not silently drop rows for every caller: the exclusion is an
 * explicit opt-in at the call site that wants it (`ensureThreadEntitiesCached`),
 * so that a caller which needs the row — an export, a direct open, a
 * reconciliation — still gets it. Filtering here would have put the decision in
 * the one place no caller can see it.
 */
export function getThreadsByIds(ids: readonly string[]): Thread[] {
  if (!isDatabaseInitialized()) return [];

  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];

  const out: Thread[] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryMany<ThreadRow>(
      `SELECT * FROM orbital_threads WHERE id IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) out.push(mapRowToThread(row));
  }

  return out;
}

/**
 * Get a single thread by ID.
 *
 * NOT FILTERED by the quarantine (#923 PR B2), deliberately: a direct open by
 * id, a deep link or the #927 cold-open carry-forward must still find the row.
 * A hidden thread that is actually opened resolves through the normal 200/404
 * paths — a 200 restores it, a 404 is the proof the quarantine was waiting for.
 * `threadService.safeDbGetThread` is this read, and it stays unexcluded.
 *
 * Returns null if not found or database is not initialized.
 */
export function getThread(id: string): Thread | null {
  if (!isDatabaseInitialized()) return null;

  const row = queryOne<ThreadRow>(
    'SELECT * FROM orbital_threads WHERE id = ?',
    [id],
  );

  return row ? mapRowToThread(row) : null;
}

/**
 * Get distinct conversation IDs that have at least one persisted thread.
 * Used for reconciliation (detecting dissolved groups).
 */
export function getConversationIdsWithThreads(): string[] {
  if (!isDatabaseInitialized()) return [];

  const rows = queryMany<{ conversation_id: string }>(
    'SELECT DISTINCT conversation_id FROM orbital_threads',
  );

  return rows.map((r) => r.conversation_id);
}

// ============================================================
// Delete operations
// ============================================================

export function deleteThread(id: string): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_threads WHERE id = ?', [id]);
}

/**
 * Delete a SET of threads and every reply beneath them, in ONE transaction
 * (#923 §4 — the local prune's only destructive DB write).
 *
 * REPLIES BEFORE THREADS, inside a single `BEGIN IMMEDIATE`. Both halves have
 * to commit together: a reply whose thread row is gone is unreachable by every
 * read path (they all start from a thread) and nothing local would ever reap
 * it, while a thread whose replies are gone renders as an empty conversation
 * the member cannot repair. Either residue is worse than the whole chunk
 * failing, so the transaction is the unit and a throw ROLLS BACK and RETHROWS —
 * the caller must be able to tell a chunk apart that was NOT deleted, because
 * it is the store write for exactly those ids that it then has to skip.
 *
 * FTS is handled by the migration-011 triggers (`thread_fts_ad`/`reply_fts_ad`,
 * keyed on the parent's rowid), so these two statements also clear the search
 * index. That is what makes the delete affordable at all — under the pre-011
 * UNINDEXED-column triggers this same work measured 42.9 s for 1k threads.
 *
 * Reply media is NOT touched here: resolving it needs `orbital_replies` rows
 * that this call destroys, so the caller collects the media ids BEFORE calling
 * and tears them down after (`mediaTeardown.teardownMediaIds`).
 *
 * The ids are sub-chunked at {@link ID_CHUNK_SIZE} inside the transaction, so
 * the parameter bound holds whatever the caller passes; the caller's own
 * chunking is about yielding to the UI and pairing media with rows, not about
 * SQLite's limits.
 *
 * @returns the rows actually affected, for the telemetry counts (§6). Counts
 *   only ever leave this app as numbers — never an id.
 */
export function deleteThreadsWithReplies(ids: readonly string[]): {
  threads: number;
  replies: number;
} {
  if (!isDatabaseInitialized()) return { threads: 0, replies: 0 };
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { threads: 0, replies: 0 };

  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    chunks.push(unique.slice(i, i + ID_CHUNK_SIZE));
  }

  let threads = 0;
  let replies = 0;

  const db = getDatabase();
  db.executeSync('BEGIN IMMEDIATE');
  try {
    for (const chunk of chunks) {
      const placeholders = chunk.map(() => '?').join(', ');
      replies += execute(
        `DELETE FROM orbital_replies WHERE thread_id IN (${placeholders})`,
        chunk,
      ).rowsAffected;
    }
    for (const chunk of chunks) {
      const placeholders = chunk.map(() => '?').join(', ');
      threads += execute(
        `DELETE FROM orbital_threads WHERE id IN (${placeholders})`,
        chunk,
      ).rowsAffected;
    }
    db.executeSync('COMMIT');
  } catch (error) {
    db.executeSync('ROLLBACK');
    throw error;
  }

  return { threads, replies };
}

export function deleteThreadsForConversation(conversationId: string): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_threads WHERE conversation_id = ?', [conversationId]);
}

export function clearAllThreads(): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_threads');
}
