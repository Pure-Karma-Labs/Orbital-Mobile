/**
 * Give the JS thread a turn.
 *
 * `setTimeout(resolve, 0)`, NOT a resolved promise: a microtask does not let
 * the UI run, and letting the UI run is the entire point of slicing a long
 * synchronous loop into chunks. `await Promise.resolve()` would keep the same
 * task on the stack and the frame would still be dropped.
 *
 * Extracted (#923) from the two byte-identical copies that already existed in
 * `metaImport/jsonSafety.ts` and `metaImport/mediaPrePass.ts`; the chunked
 * local prune is the third caller. A LEAF module on purpose — it imports
 * nothing, so every chunked loop in the app can depend on it without a cycle.
 *
 * Under jest fake timers this does not settle until the timers are advanced,
 * which is what makes "aborts mid-chunk" reachable in a test.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}
