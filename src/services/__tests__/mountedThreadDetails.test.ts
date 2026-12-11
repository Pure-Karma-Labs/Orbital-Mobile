/**
 * Tests for the mounted-thread-detail registry (#923 §2 P7).
 *
 * The module is a leaf with no imports, so there is nothing to mock: these are
 * the semantics the prune's P7 guard depends on, and the A->B switch case is
 * the stacked-screens scenario the plan names.
 */

import {
  clearMountedThreads,
  isThreadMounted,
  peekMountedThreadCount,
  releaseMountedThread,
  retainMountedThread,
} from '../mountedThreadDetails';

const A = 'thread-a';
const B = 'thread-b';

beforeEach(() => {
  clearMountedThreads();
});

describe('mountedThreadDetails', () => {
  it('nothing is mounted until a screen retains it', () => {
    expect(isThreadMounted(A)).toBe(false);
    expect(peekMountedThreadCount(A)).toBe(0);

    retainMountedThread(A);

    expect(isThreadMounted(A)).toBe(true);
    expect(peekMountedThreadCount(A)).toBe(1);
  });

  it('ref-counts two screens showing the same thread', () => {
    retainMountedThread(A);
    retainMountedThread(A);
    expect(peekMountedThreadCount(A)).toBe(2);

    // The top screen pops: the one underneath still shows the thread.
    releaseMountedThread(A);
    expect(isThreadMounted(A)).toBe(true);
    expect(peekMountedThreadCount(A)).toBe(1);

    releaseMountedThread(A);
    expect(isThreadMounted(A)).toBe(false);
    expect(peekMountedThreadCount(A)).toBe(0);
  });

  it('an A->B params switch plus a second instance unmounting leaves B held', () => {
    // Two stacked detail screens, both on A.
    retainMountedThread(A);
    retainMountedThread(A);

    // The top one switches its params in place: its `[threadId]` effect
    // cleans up A and retains B in the same commit.
    releaseMountedThread(A);
    retainMountedThread(B);

    // The second instance unmounts. A is free; B must NOT be.
    releaseMountedThread(A);

    expect(isThreadMounted(A)).toBe(false);
    expect(isThreadMounted(B)).toBe(true);
    expect(peekMountedThreadCount(B)).toBe(1);
  });

  it('release never goes below zero, so a later retain still counts', () => {
    // An unbalanced cleanup — a double release, or one for a thread that was
    // never retained. A negative count would make the NEXT retain land on 0.
    releaseMountedThread(A);
    releaseMountedThread(A);
    expect(peekMountedThreadCount(A)).toBe(0);

    retainMountedThread(A);

    expect(isThreadMounted(A)).toBe(true);
    expect(peekMountedThreadCount(A)).toBe(1);
  });

  it('counts are per thread id', () => {
    retainMountedThread(A);
    expect(isThreadMounted(B)).toBe(false);

    retainMountedThread(B);
    releaseMountedThread(A);

    expect(isThreadMounted(A)).toBe(false);
    expect(isThreadMounted(B)).toBe(true);
  });

  it('an empty id is never retained', () => {
    retainMountedThread('');
    expect(isThreadMounted('')).toBe(false);
  });

  it('clearMountedThreads forgets everything', () => {
    retainMountedThread(A);
    retainMountedThread(A);
    retainMountedThread(B);

    clearMountedThreads();

    expect(isThreadMounted(A)).toBe(false);
    expect(isThreadMounted(B)).toBe(false);
  });
});
