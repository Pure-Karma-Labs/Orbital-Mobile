import { queryMany } from '../queryHelpers';
import { isDatabaseInitialized } from '../connection';
import { getQuarantinedIdSet } from './threadQuarantineRepository';

const FTS5_RESERVED = new Set(['NOT', 'AND', 'OR', 'NEAR']);

/**
 * Sanitize user input for FTS5 MATCH with prefix support on the last token.
 */
export function sanitizeFtsQuery(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) return '""';

  const cleaned = trimmed.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .filter(t => t.length > 0 && !FTS5_RESERVED.has(t.toUpperCase()));

  if (tokens.length === 0) return '""';
  if (tokens.length === 1 && tokens[0].length < 2) return '""';

  return tokens
    .map((t, i) => (i === tokens.length - 1 ? `"${t}"*` : `"${t}"`))
    .join(' ');
}

/**
 * Search threads and replies within a conversation.
 * Returns deduplicated thread IDs ranked by relevance.
 * Reply matches surface their parent thread ID.
 *
 * QUARANTINED THREAD IDS ARE DROPPED FROM THE RESULT (#923 PR B2) — in JS, over
 * the session Set, after both MATCHes. FTS IS DELIBERATELY UNTOUCHED: a hidden
 * thread keeps its index rows (hiding writes nothing to disk, so a restore is
 * free), and pushing the exclusion into the FTS statement would mean either a
 * subquery that cannot fail open or a second index to keep in step with the 011
 * triggers. Dropping ids here costs one membership test per hit and nothing at
 * all when nothing is quarantined, which is the normal case.
 */
export function searchAll(conversationId: string, query: string): string[] {
  if (!isDatabaseInitialized()) return [];
  if (query.trim().length === 0) return [];

  const sanitized = sanitizeFtsQuery(query);
  if (sanitized === '""') return [];

  // Search thread content
  const threadMatches = queryMany<{ thread_id: string; rank: number }>(
    `SELECT thread_id, rank
     FROM thread_fts
     WHERE thread_fts MATCH ? AND conversation_id = ?
     ORDER BY rank`,
    [sanitized, conversationId],
  );

  // Search reply content -- return parent thread IDs
  const replyMatches = queryMany<{ thread_id: string; rank: number }>(
    `SELECT thread_id, MIN(rank) as rank
     FROM reply_fts
     WHERE reply_fts MATCH ? AND conversation_id = ?
     GROUP BY thread_id
     ORDER BY rank`,
    [sanitized, conversationId],
  );

  // Deduplicate: thread matches first, then reply-surfaced threads.
  // `hidden` is the quarantine Set (empty, and free, in the normal case; empty
  // too if the quarantine table cannot be read — the exclusion fails open).
  const hidden = getQuarantinedIdSet();
  const seen = new Set<string>();
  const result: string[] = [];

  for (const m of threadMatches) {
    if (!seen.has(m.thread_id) && !hidden.has(m.thread_id)) {
      seen.add(m.thread_id);
      result.push(m.thread_id);
    }
  }
  for (const m of replyMatches) {
    if (!seen.has(m.thread_id) && !hidden.has(m.thread_id)) {
      seen.add(m.thread_id);
      result.push(m.thread_id);
    }
  }

  return result;
}
