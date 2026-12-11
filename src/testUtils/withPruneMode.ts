/**
 * Run a body against a freshly-loaded `src/config/pruneMode` (#923 §7d).
 *
 * `PRUNE_MODE` and `PRUNE_QUARANTINE_AGE_MS` are module-load-time constants —
 * that is the point of them — so a suite cannot change the mode by assigning
 * to anything. It has to reset the module registry, set `__DEV__`, mock the
 * raw env re-exports and require the module again. ONE helper does that, so
 * the later prune suites do not each grow their own copy of the ritual (and so
 * a mis-copied one cannot quietly test the default while claiming to test
 * `'on'`).
 *
 * The `raw*` fields are the strings `react-native-config` would have handed
 * `env.ts`, not the parsed values: the validation and the fallbacks ARE the
 * thing under test, so a test must be able to pass junk.
 *
 * ```ts
 * await withPruneMode({ rawMode: 'on' }, ({ PRUNE_MODE, PRUNE_CONFIRM_CAP }) => {
 *   expect(PRUNE_MODE).toBe('on');
 *   expect(PRUNE_CONFIRM_CAP).toBe(50);
 * });
 * ```
 *
 * Restores `__DEV__` and the module registry in a `finally`, so a throwing
 * body cannot leak either into the next test.
 */

export interface PruneModeOverrides {
  /** Defaults to `true` — the override seam only exists under `__DEV__`. */
  dev?: boolean;
  /** The raw PRUNE_MODE string. Omit for "no override present". */
  rawMode?: string;
  /** The raw PRUNE_QUARANTINE_AGE_MS string, or omit it. */
  rawQuarantineAgeMs?: string;
}

type PruneModeModule = typeof import('../config/pruneMode');

export async function withPruneMode<T>(
  overrides: PruneModeOverrides,
  body: (config: PruneModeModule) => T | Promise<T>,
): Promise<T> {
  const globalWithDev = global as unknown as { __DEV__: boolean };
  const previousDev = globalWithDev.__DEV__;
  globalWithDev.__DEV__ = overrides.dev ?? true;

  jest.resetModules();
  // Only the two raw strings are mocked: `pruneMode` imports nothing else from
  // `env`, and a narrow factory keeps this helper from having to track every
  // future export of that module.
  jest.doMock('../config/env', () => ({
    RAW_PRUNE_MODE: overrides.rawMode,
    RAW_PRUNE_QUARANTINE_AGE_MS: overrides.rawQuarantineAgeMs,
  }));

  try {
    // A fresh `require` IS the mechanism here: an `import` would be hoisted
    // above `jest.doMock` and bind the real module once, for every test.
    const config = require('../config/pruneMode') as PruneModeModule;
    return await body(config);
  } finally {
    jest.dontMock('../config/env');
    jest.resetModules();
    globalWithDev.__DEV__ = previousDev;
  }
}
