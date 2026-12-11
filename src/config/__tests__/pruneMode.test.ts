/**
 * The prune mode gate (#923 §7d).
 *
 * The two legs that matter for safety are "a Release build ignores the
 * override" and "an unrecognised override is not more destructive than the
 * default". Everything else here pins the budgets the confirm loop binds.
 */

import { withPruneMode } from '../../testUtils/withPruneMode';

const HOURS_24_MS = 24 * 60 * 60 * 1000;

describe('PRUNE_MODE', () => {
  it('is dry-run with no override present', async () => {
    await withPruneMode({}, ({ PRUNE_MODE }) => {
      expect(PRUNE_MODE).toBe('dry-run');
    });
  });

  it('ignores the __DEV__ override when __DEV__ is false', async () => {
    // The whole reason the mode is a constant: no runtime value may reach a
    // Release build. `__DEV__` is the only test in that expression.
    await withPruneMode(
      { dev: false, rawMode: 'on', rawQuarantineAgeMs: '60000' },
      ({ PRUNE_MODE, PRUNE_QUARANTINE_AGE_MS, PRUNE_CONFIRM_CAP }) => {
        expect(PRUNE_MODE).toBe('dry-run');
        expect(PRUNE_QUARANTINE_AGE_MS).toBe(HOURS_24_MS);
        expect(PRUNE_CONFIRM_CAP).toBe(15);
      },
    );
  });

  it.each([
    ['ON', 'a case variant'],
    ['dryrun', 'a missing hyphen'],
    ['delete', 'a word that is not in the union'],
    ['', 'an empty string'],
    ['  ', 'whitespace only'],
    ['on;off', 'two values'],
  ])('falls back to dry-run for %p (%s)', async (rawMode) => {
    await withPruneMode({ rawMode }, ({ PRUNE_MODE, PRUNE_CONFIRM_CAP }) => {
      expect(PRUNE_MODE).toBe('dry-run');
      expect(PRUNE_CONFIRM_CAP).toBe(15);
    });
  });

  it.each(['off', 'dry-run', 'on'] as const)(
    'accepts the exact union member %p under __DEV__',
    async (rawMode) => {
      await withPruneMode({ rawMode }, ({ PRUNE_MODE }) => {
        expect(PRUNE_MODE).toBe(rawMode);
      });
    },
  );

  it('tolerates the trailing whitespace an env file leaves behind', async () => {
    await withPruneMode({ rawMode: 'on\n' }, ({ PRUNE_MODE }) => {
      expect(PRUNE_MODE).toBe('on');
    });
  });
});

describe('PRUNE_QUARANTINE_AGE_MS', () => {
  it('defaults to 24 h', async () => {
    await withPruneMode({}, ({ PRUNE_QUARANTINE_AGE_MS }) => {
      expect(PRUNE_QUARANTINE_AGE_MS).toBe(HOURS_24_MS);
    });
  });

  it('accepts a shorter dev override (the smoke gate)', async () => {
    await withPruneMode(
      { rawQuarantineAgeMs: '60000' },
      ({ PRUNE_QUARANTINE_AGE_MS }) => {
        expect(PRUNE_QUARANTINE_AGE_MS).toBe(60_000);
      },
    );
  });

  it.each([
    ['0', 'zero'],
    ['-1', 'negative'],
    ['1.5', 'fractional'],
    ['abc', 'not a number'],
    [String(HOURS_24_MS + 1), 'longer than the shipped default'],
  ])('falls back to 24 h for %p (%s)', async (rawQuarantineAgeMs) => {
    await withPruneMode(
      { rawQuarantineAgeMs },
      ({ PRUNE_QUARANTINE_AGE_MS }) => {
        expect(PRUNE_QUARANTINE_AGE_MS).toBe(HOURS_24_MS);
      },
    );
  });
});

describe('prune budgets', () => {
  it('caps confirmations at 15 per pass in dry-run and 50 in on', async () => {
    await withPruneMode({ rawMode: 'dry-run' }, ({ PRUNE_CONFIRM_CAP }) => {
      expect(PRUNE_CONFIRM_CAP).toBe(15);
    });
    await withPruneMode({ rawMode: 'off' }, ({ PRUNE_CONFIRM_CAP }) => {
      expect(PRUNE_CONFIRM_CAP).toBe(15);
    });
    await withPruneMode({ rawMode: 'on' }, ({ PRUNE_CONFIRM_CAP }) => {
      expect(PRUNE_CONFIRM_CAP).toBe(50);
    });
  });

  it('pins the session cap, the cooldown and the range margin', async () => {
    await withPruneMode(
      {},
      ({
        PRUNE_CONFIRM_SESSION_CAP,
        PRUNE_RECHECK_COOLDOWN_MS,
        PRUNE_RANGE_MARGIN_MS,
      }) => {
        expect(PRUNE_CONFIRM_SESSION_CAP).toBe(100);
        expect(PRUNE_RECHECK_COOLDOWN_MS).toBe(6 * 60 * 60 * 1000);
        // 12 h plus one second of truncation slop, never a bare 12 h: the
        // comparison it feeds is strict, and µs->ms truncation of both
        // operands would otherwise soften that strictness.
        expect(PRUNE_RANGE_MARGIN_MS).toBe(12 * 60 * 60 * 1000 + 1000);
      },
    );
  });
});
