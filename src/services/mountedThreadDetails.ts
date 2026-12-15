/**
 * Which thread detail screens are MOUNTED right now (#923 §2 P7).
 *
 * A leaf module on purpose: it imports nothing at all, so the prune pass, the
 * confirmation loop and ThreadDetailScreen can each read or write it without
 * creating a cycle through `threadService`.
 *
 * WHY A REF-COUNT AND NOT `activeThreadId`. `activeThreadId` is a single
 * scalar, and thread details stack: opening B from A leaves A mounted
 * underneath, and A's screen is the one that will clear the scalar when it
 * eventually unmounts. A prune that trusted the scalar alone could therefore
 * destroy the row a mounted-but-not-topmost screen is still rendering. The
 * count also survives a params-in-place switch (navigating A -> B on the same
 * screen instance): the `[threadId]` effect releases A and retains B in the
 * same commit, so the map moves rather than empties.
 *
 * The registry is P7's PRIMARY guard; `activeThreadId` stays as the backup
 * (the conjunction requires both), because a screen that mounted before this
 * module existed — or a future renderer of a thread that never calls in — is
 * still covered by the scalar.
 *
 * It is deliberately NOT part of the store: it is view-tree bookkeeping, it
 * must never trigger a render, and a persisted copy would outlive the screens
 * it describes and shield rows forever.
 */

/** threadId -> how many mounted screens are currently showing it. */
const mountedCounts = new Map<string, number>();

/**
 * One more mounted screen is showing `threadId`.
 *
 * Call it from the screen's `[threadId]` effect, paired with
 * {@link releaseMountedThread} in that effect's cleanup — never from a render
 * body, which React may run without ever committing.
 */
export function retainMountedThread(threadId: string): void {
  if (threadId === '') return;
  mountedCounts.set(threadId, (mountedCounts.get(threadId) ?? 0) + 1);
}

/**
 * One fewer mounted screen is showing `threadId`.
 *
 * NEVER goes below zero, and the key is deleted at zero rather than left at
 * `0`: an unbalanced release (a double cleanup, a cleanup for a thread that
 * was never retained) is a bug in the caller, but the shape it must not
 * produce here is a NEGATIVE count, which a later retain would bring back to
 * `0` and make {@link isThreadMounted} answer `false` for a thread that is on
 * screen. Dropping the key makes an over-release idempotent instead.
 */
export function releaseMountedThread(threadId: string): void {
  const count = mountedCounts.get(threadId);
  if (count === undefined) return;
  if (count <= 1) {
    mountedCounts.delete(threadId);
    return;
  }
  mountedCounts.set(threadId, count - 1);
}

/**
 * Is any mounted screen showing this thread?
 *
 * Read by the prune pass's P7 and re-read after every await in the
 * confirmation loop — a screen that mounts mid-pass must shield its thread
 * immediately.
 */
export function isThreadMounted(threadId: string): boolean {
  return (mountedCounts.get(threadId) ?? 0) > 0;
}

/**
 * The raw count, for tests and for the ref-counting assertions only.
 *
 * Production code asks {@link isThreadMounted}: a decision that depended on
 * HOW MANY screens were mounted would be a bug.
 */
export function peekMountedThreadCount(threadId: string): number {
  return mountedCounts.get(threadId) ?? 0;
}

/**
 * Forget every mounted thread.
 *
 * For tests (a suite that unmounted its screens by discarding the renderer)
 * and for a local wipe, where no screen can be showing a thread any more.
 * Production screens balance their own retain/release.
 */
export function clearMountedThreads(): void {
  mountedCounts.clear();
}
