/**
 * `yieldToEventLoop` — the extracted macrotask yield (#923).
 *
 * The only behaviour worth pinning is the one the extraction must not lose: it
 * is a MACROTASK. Under fake timers it does not settle until the timers are
 * advanced, which is exactly what lets a chunked loop's "aborts mid-chunk"
 * case be reached deterministically in a test.
 */

import { yieldToEventLoop } from '../yieldToEventLoop';

describe('yieldToEventLoop', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not settle on the microtask queue alone', async () => {
    jest.useFakeTimers();
    let settled = false;
    const pending = yieldToEventLoop().then(() => {
      settled = true;
    });

    // Drain the microtask queue without advancing timers.
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    jest.advanceTimersByTime(0);
    await pending;
    expect(settled).toBe(true);
  });

  it('resolves with no value on real timers', async () => {
    await expect(yieldToEventLoop()).resolves.toBeUndefined();
  });
});
