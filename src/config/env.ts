/**
 * Central environment configuration module.
 *
 * This is the ONLY file in the codebase that imports from react-native-config.
 * All other modules import their config values from here.
 *
 * Validation runs at module load time — if a required value is invalid,
 * the app crashes immediately rather than failing silently later.
 */

import Config from 'react-native-config';

// ============================================================
// Sentry DSN (optional — empty/missing disables Sentry)
// ============================================================

export const SENTRY_DSN: string | undefined =
  Config.SENTRY_DSN?.trim() || undefined;

// ============================================================
// API Base URL (required in production, defaults to localhost in dev)
// ============================================================

const DEFAULT_API_URL = __DEV__ ? 'http://localhost:3000' : '';

const rawApiUrl = (Config.API_URL?.trim() || DEFAULT_API_URL).replace(
  /\/+$/,
  '',
);

// Fail fast in production if no API URL is configured
if (!rawApiUrl) {
  throw new Error(
    '[Config] API_URL is required in production builds. ' +
      'Create a .env file with API_URL=https://your-api-host or set it in CI secrets.',
  );
}

// Validate URL format
try {
  new URL(rawApiUrl); // eslint-disable-line no-new
} catch {
  throw new Error(
    `[Config] API_URL is not a valid URL: "${rawApiUrl}". ` +
      'Must be a full URL including protocol (e.g., https://api.orbitl.org).',
  );
}

// Enforce HTTPS in production
if (!__DEV__ && !rawApiUrl.startsWith('https://')) {
  throw new Error(
    `[Config] API_URL must use HTTPS in production. Got: "${rawApiUrl}".`,
  );
}

export const API_BASE_URL: string = rawApiUrl;

// ============================================================
// WebSocket URL (derived from API base URL)
// ============================================================

export const WS_URL: string =
  API_BASE_URL.replace(/^https:\/\//, 'wss://').replace(
    /^http:\/\//,
    'ws://',
  ) + '/v1/websocket';

// ============================================================
// Local thread prune (#923 §7d) — RAW strings only
// ============================================================

/**
 * The two raw `Config.PRUNE_*` strings, re-exported unvalidated.
 *
 * This file stays the ONLY importer of react-native-config, so the prune's
 * `__DEV__`-only override seam reads them from here rather than reaching for
 * `Config` itself; `src/config/pruneMode.ts` owns the validation, the defaults
 * and the `__DEV__` gate. A `check-security-invariants` clause bans
 * `Config.PRUNE_*` reads anywhere but this file (tracked env files included),
 * so there is exactly one place either value can enter the app.
 *
 * NOT validated here on purpose: an invalid value must fall back to the safe
 * default rather than throw, because these keys are absent in every build that
 * matters and a startup throw on a malformed smoke override would be a far
 * worse failure than ignoring it.
 */
export const RAW_PRUNE_MODE: string | undefined =
  Config.PRUNE_MODE?.trim() || undefined;

export const RAW_PRUNE_QUARANTINE_AGE_MS: string | undefined =
  Config.PRUNE_QUARANTINE_AGE_MS?.trim() || undefined;

// ============================================================
// Dev startup log
// ============================================================

if (__DEV__) {
  console.log('[Config]', {
    API_BASE_URL,
    WS_URL,
    SENTRY_DSN: SENTRY_DSN ? '(set)' : '(not set)',
  });
}
