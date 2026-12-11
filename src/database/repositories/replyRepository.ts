/**
 * Reply persistence repository — CRUD operations on orbital_replies.
 *
 * Stores decrypted reply data (body, author_username, depth) for local
 * hydration and offline viewing. Encrypted blob columns are left NULL;
 * decryption happens in the service layer before data reaches here.
 *
 * Timestamps: epoch MILLISECONDS in both the DB and the store since #821.
 * Rows written before that hold epoch seconds; mapRowToReply reads either
 * (see ../timestampUnits). No migration: the tolerant read covers old rows,
 * and any row the server still returns is rewritten in ms on the next load.
 */

import { queryMany, execute } from '../queryHelpers';
import { getDatabase } from '../connection';
import { isDatabaseInitialized } from '../connection';
import { toMillis } from '../timestampUnits';
import type { Reply } from '../../types/store';

// ============================================================
// Write operations
// ============================================================

/**
 * The exact statement {@link saveReply} binds.
 *
 * Exported for ONE reason: `migrations.ddl.test.ts` executes it against the
 * real migration chain on `node:sqlite`, and a hand copy there could drift out
 * of the rowid coupling it exists to prove. Nothing else may use it — every
 * writer of orbital_replies goes through `saveReply`.
 */
export const SAVE_REPLY_SQL = `INSERT INTO orbital_replies
    (id, thread_id, author_id, body, author_username,
     parent_reply_id, depth, created_at, updated_at, sync_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      thread_id = excluded.thread_id,
      author_id = excluded.author_id,
      body = excluded.body,
      author_username = excluded.author_username,
      parent_reply_id = excluded.parent_reply_id,
      depth = excluded.depth,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      sync_status = excluded.sync_status,
      body_encrypted = NULL,
      body_iv = NULL`;

/**
 * Insert or update a reply row. Writes plaintext columns only;
 * encrypted blob columns are explicitly NULLed.
 *
 * UPSERT, never `INSERT OR REPLACE` (#923 migration 011). The FTS5 index is
 * keyed on this row's **rowid**: REPLACE deletes the row and inserts a new one,
 * taking a new rowid, which orphans the old `reply_fts` row PERMANENTLY —
 * nothing can delete a rowid that no longer exists. `ON CONFLICT(id) DO UPDATE`
 * keeps the rowid and fires `reply_fts_au`, so the index stays one row per
 * reply. A `check-security-invariants` clause bans the REPLACE form here.
 *
 * The `DO UPDATE SET` must list EVERY non-id column, and must keep NULLing
 * `body_encrypted`/`body_iv`: that is what makes it byte-equivalent to the
 * REPLACE it replaced (REPLACE left unlisted columns at their defaults). A
 * column added to this table without a line here would silently keep its old
 * value on the next server page.
 */
export function saveReply(reply: Reply): void {
  if (!isDatabaseInitialized()) return;

  const params = [
    reply.id,
    reply.threadId,
    reply.authorId,
    reply.body ?? null,
    reply.authorUsername,
    reply.parentReplyId ?? null,
    // The two NOT NULL-with-default columns are coalesced at the bind, to their
    // own schema defaults (migration 004: `depth INTEGER NOT NULL DEFAULT 0`,
    // `sync_status TEXT NOT NULL DEFAULT 'synced'`). See the matching block in
    // threadRepository.saveThread: `INSERT OR REPLACE` substituted the column
    // default for a NULL here, the #923 UPSERT ABORTS, and the abort propagates
    // out of `saveReplyBatch`'s transaction — so one malformed reply cost a
    // whole thread's replies their local cache. `??`, never `||`, so an
    // empty-string syncStatus stays unsynced (it shields its thread from the
    // prune; see replyRepository.getThreadIdsWithUnsyncedReplies).
    reply.depth ?? 0,
    Math.floor(reply.createdAt),
    Math.floor(reply.updatedAt),
    reply.syncStatus ?? 'synced',
  ];

  execute(SAVE_REPLY_SQL, params);
}

/**
 * Batch-insert replies in a single transaction.
 * Uses BEGIN IMMEDIATE / COMMIT with ROLLBACK on error.
 */
export function saveReplyBatch(threadId: string, replies: Reply[]): void {
  if (!isDatabaseInitialized() || replies.length === 0) return;

  const db = getDatabase();
  db.executeSync('BEGIN IMMEDIATE');
  try {
    for (const reply of replies) {
      // Ensure all replies in the batch belong to the declared thread
      const r = reply.threadId === threadId ? reply : { ...reply, threadId };
      saveReply(r);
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

interface ReplyRow {
  id: string;
  thread_id: string;
  author_id: string;
  body: string | null;
  author_username: string | null;
  parent_reply_id: string | null;
  depth: number;
  /** Epoch ms since #821; legacy rows hold seconds — read via toMillis. */
  created_at: number;
  /** Epoch ms since #821; legacy rows hold seconds — read via toMillis. */
  updated_at: number;
  sync_status: string;
}

function mapRowToReply(row: ReplyRow): Reply {
  return {
    id: row.id,
    threadId: row.thread_id,
    authorId: row.author_id,
    authorUsername: row.author_username ?? '',
    body: row.body,
    parentReplyId: row.parent_reply_id,
    depth: row.depth,
    createdAt: toMillis(row.created_at),
    updatedAt: toMillis(row.updated_at),
    syncStatus: (row.sync_status as Reply['syncStatus']) || 'synced',
  };
}

/**
 * Get all replies for a thread.
 *
 * Rows may mix legacy epoch-seconds with ms (#821), so this SQL order is only
 * a hint — callers re-sort by the mapped ms value (replyTree). Do NOT add
 * LIMIT/OFFSET or any WHERE on created_at here without normalising the unit
 * first.
 *
 * Returns empty array if database is not initialized.
 */
export function getRepliesForThread(threadId: string): Reply[] {
  if (!isDatabaseInitialized()) return [];

  const rows = queryMany<ReplyRow>(
    'SELECT * FROM orbital_replies WHERE thread_id = ? ORDER BY created_at ASC',
    [threadId],
  );

  return rows.map(mapRowToReply);
}

/**
 * How many ids one `IN (…)` statement binds. Same bound and same reason as
 * `threadRepository.ID_CHUNK_SIZE` (`SQLITE_MAX_VARIABLE_NUMBER` is 999 on the
 * older builds this app has shipped against).
 */
const ID_CHUNK_SIZE = 200;

/**
 * Of the given thread ids, those that hold at least one reply which is NOT
 * `'synced'` (#923 PR B2, predicate P9).
 *
 * One set query per chunk rather than a read per thread, and ids only — the
 * bodies are plaintext and never leave the DB for this question.
 *
 * ANY hit SHIELDS the thread from the prune. An unsynced reply is content the
 * member wrote that the server has never acknowledged: it cannot be re-created
 * from anywhere, it can never send (the thread is gone server-side, which is
 * the hypothesis under test), and keeping a stale local row is the recoverable
 * direction while deleting an unsent reply is not.
 *
 * `!= 'synced'` rather than an enumeration of the pending states, so a sync
 * status added later shields by default instead of needing to be remembered
 * here. The one shape this predicate cannot see is a NULL (SQL's `!=` is never
 * true against one) — which is why it is sound: the column is
 * `TEXT NOT NULL DEFAULT 'synced'` (migration 004), so a NULL cannot exist in
 * it, and the thread's own `sync_status` is checked separately by P3.
 *
 * Returns empty array if database is not initialized.
 */
export function getThreadIdsWithUnsyncedReplies(ids: readonly string[]): string[] {
  if (!isDatabaseInitialized()) return [];

  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];

  const out = new Set<string>();
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryMany<{ thread_id: string }>(
      `SELECT DISTINCT thread_id FROM orbital_replies
        WHERE thread_id IN (${placeholders}) AND sync_status != 'synced'`,
      chunk,
    );
    for (const row of rows) out.add(row.thread_id);
  }

  return [...out];
}

// ============================================================
// Delete operations
// ============================================================

export function deleteReply(id: string): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_replies WHERE id = ?', [id]);
}

export function deleteRepliesForThread(threadId: string): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_replies WHERE thread_id = ?', [threadId]);
}

/**
 * Delete all replies whose parent thread belongs to the given conversation.
 * Uses a subquery since replies reference thread_id, not conversation_id directly.
 * Used for group dissolution cleanup.
 */
export function deleteRepliesForConversation(conversationId: string): void {
  if (!isDatabaseInitialized()) return;
  execute(
    'DELETE FROM orbital_replies WHERE thread_id IN (SELECT id FROM orbital_threads WHERE conversation_id = ?)',
    [conversationId],
  );
}

export function clearAllReplies(): void {
  if (!isDatabaseInitialized()) return;
  execute('DELETE FROM orbital_replies');
}
