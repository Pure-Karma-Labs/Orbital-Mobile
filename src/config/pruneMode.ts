/**
 * The local thread prune's mode gate and its budgets (#923 §7d).
 *
 * The prune destroys local content, so WHETHER it may destroy anything is a
 * COMPILE-TIME CONSTANT in git, not a release-time env var:
 *
 * - react-native-config bakes env values at build time, so an env var buys no
 *   remote control — flipping the mode needs a build either way;
 * - a constant is reviewable and diffable, tied to a release in one-line PR,
 *   and it cannot drift across the five build paths (local, CI, TestFlight,
 *   Play, smoke), where "a missing env file is an empty config, not a build
 *   error" would silently leave a store build on whatever default it found.
 *
 * 1.7.8 ships `'dry-run'`: the whole pipeline runs, including the per-thread
 * 404 proof, and reports counts — nothing is hidden, quarantined or deleted.
 *
 * THE ONE SEAM: under `__DEV__` only, `Config.PRUNE_MODE` and
 * `Config.PRUNE_QUARANTINE_AGE_MS` may override the two values below, so a
 * smoke build can exercise `'on'` and a 60 s age gate from an untracked
 * `.env.prune.local`. `__DEV__` is the ONLY test in each of those two
 * expressions — no runtime value can reach a Release build — and
 * `check-security-invariants` pins the shape of the `PRUNE_MODE` line plus the
 * rule that `src/config/env.ts` is the only reader of `Config.PRUNE_*`.
 */

import { RAW_PRUNE_MODE, RAW_PRUNE_QUARANTINE_AGE_MS } from './env';

/**
 * - `'off'` — the kill switch: `runPrune` returns at once. No snapshot, no
 *   requests, no writes.
 * - `'dry-run'` — everything runs INCLUDING the 404 requests (the 200-vs-404
 *   split is the evidence); nothing is hidden, quarantined or deleted.
 * - `'on'` — the quarantine and hard-delete stages take effect.
 */
export type PruneMode = 'off' | 'dry-run' | 'on';

const PRUNE_MODES: readonly string[] = ['off', 'dry-run', 'on'];

/**
 * The `__DEV__`-only override, validated.
 *
 * Anything that is not EXACTLY one of the three union members (after trimming
 * the whitespace an env file leaves behind) falls back to `'dry-run'`: a typo
 * must never be able to resolve to a more destructive mode than the default,
 * and `'dry-run'` is already the safe end of the range this build ships.
 * Matching is case-sensitive on purpose — being strict here costs a smoke
 * operator one retry and buys an unambiguous rule.
 */
function devPruneMode(): PruneMode {
  const raw = RAW_PRUNE_MODE?.trim();
  if (raw !== undefined && PRUNE_MODES.includes(raw)) return raw as PruneMode;
  return 'dry-run';
}

export const PRUNE_MODE: PruneMode = __DEV__ ? devPruneMode() : 'dry-run';

/** 24 h — the quarantine age a hard delete has to clear (§7c). */
const PRUNE_QUARANTINE_AGE_DEFAULT_MS = 24 * 60 * 60 * 1000;

/**
 * The `__DEV__`-only age override, validated: a finite integer of at least
 * 1 ms and at most the 24 h default. Bounded ABOVE by the default so the
 * override can only ever shorten the window a smoke has to wait through, and
 * never lengthen the one a release ships with.
 */
function devQuarantineAgeMs(): number {
  const raw = RAW_PRUNE_QUARANTINE_AGE_MS?.trim();
  if (raw === undefined || raw === '') return PRUNE_QUARANTINE_AGE_DEFAULT_MS;
  const parsed = Number(raw);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > PRUNE_QUARANTINE_AGE_DEFAULT_MS
  ) {
    return PRUNE_QUARANTINE_AGE_DEFAULT_MS;
  }
  return parsed;
}

export const PRUNE_QUARANTINE_AGE_MS: number = __DEV__
  ? devQuarantineAgeMs()
  : PRUNE_QUARANTINE_AGE_DEFAULT_MS;

/**
 * Per-pass ceiling on 404-proof requests: 15 in `dry-run`, 50 in `on`.
 *
 * `generalLimiter` is 500 req / IP / 15 min, SHARED with media and with every
 * other member behind the same IP. Dry-run is lower because it buys only
 * evidence: coverage comes from sampling new ids across many visits (the
 * cooldown below), not from re-asking the same slice harder.
 */
export const PRUNE_CONFIRM_CAP: number = PRUNE_MODE === 'on' ? 50 : 15;

/**
 * Per-SESSION ceiling on 404-proof requests, on top of the per-pass cap, so a
 * pull-to-refresh loop cannot spend the whole rate-limit budget.
 */
export const PRUNE_CONFIRM_SESSION_CAP = 100;

/**
 * How long before an already-checked id may be asked about again (6 h).
 *
 * This is what makes successive visits sample NEW ids instead of re-asking the
 * newest slice — the reason dry-run evidence is worth anything at all.
 */
export const PRUNE_RECHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * The range-proof margin: 12 h + 1 s (§2 P8).
 *
 * Per-row derivation. The server sorts a `created_desc` page by
 * `C = LEAST(KEY, created_at)` (Backend `utils/threadSortKey.js`), and
 * migration 046's `threads_original_created_at_range` CHECK bounds
 * `original_created_at` at today UTC. A noon-UTC import key can therefore run
 * at most 12 h AHEAD of the insert instant, so every served row satisfies
 * `C >= K - 12h`; every row on an applied page has `K >= K_boundary`, hence
 * `min C >= K_boundary - 12h` — which is what licenses bounding a candidate
 * against the page MINIMUM.
 *
 * BOTH Backend premises are pinned by existing Backend tests, named here so a
 * change on that side has somewhere to land:
 * `migration046ImportSchema.test.js` case 2b ("UTC tomorrow rejected") for the
 * CHECK, and `importsBatch.test.js` / `importReadPath.test.js` for the
 * `LEAST(KEY, created_at)` sort key.
 *
 * The comparison that uses this margin must be STRICT (`>`): the server's
 * keyset is the tuple `(KEY, t.id)`, so `K_cand == K_boundary` with a lower id
 * is NOT covered by the page. The extra second absorbs µs-to-ms truncation of
 * both operands, which would otherwise soften that strictness.
 */
export const PRUNE_RANGE_MARGIN_MS = 12 * 60 * 60 * 1000 + 1000;
