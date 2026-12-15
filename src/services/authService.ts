/**
 * Auth orchestration service.
 *
 * Coordinates between the auth/user API layer, token manager, and app store.
 * Components call these functions instead of touching the API or store directly.
 */

import * as Sentry from '@sentry/react-native';
import * as auth from './api/auth';
import * as users from './api/users';
import { acceptTerms } from './api/terms';
import { tokenManager } from './api/tokenManager';
import { ApiError, AccountSwitchError, ConflictError, NetworkError } from './api/errors';
import type { BlockingOrbit } from './api/errors';
import { TERMS_VERSION } from '../config/termsPolicy';
import { useAppStore } from '../stores/useAppStore';
import {
  generateInitialKeys,
  uploadInitialPreKeyBundle,
  ensureKeysInitialized,
  clearIdentityKeyCache,
  reloadIdentityKeyCacheIfEmpty,
  fullCryptoWipe,
} from './crypto/keyGenerationService';
import { clearGroupKeyCache, clearContentCryptoInflight, persistGroupKey } from './crypto/contentCrypto';
import { closeAllImportKeySessions } from './crypto/importCrypto';
import { clearAllPendingWraps } from './crypto/pendingWrapClock';
import * as inviteCrypto from './crypto/inviteCrypto';
import { arrayBufferToBase64, toArrayBuffer } from './crypto/utils';
import { clearEciesLockState, loadEciesLockState } from './crypto/downgradeProtection';
import { clearProcessedMediaIds } from './threadService';
import { clearAllThreads } from '../database/repositories/threadRepository';
import { clearAllReplies } from '../database/repositories/replyRepository';
import { deleteAllImportJobs } from '../database/repositories/importRepository';
import { clearLinkPreviewCache } from '../hooks/useLinkPreview';
import { clearIdentityInflightState } from './crypto/identityKeyAccess';
import { clearAvatarServiceState, clearAvatarCache } from './avatarService';
import { captureError } from './telemetry';
import { isStagingResidueName } from './media/stagingResidue';
import {
  cancelAllExports,
  clearExportDisclosureCache,
  clearMediaExportStaging,
} from './mediaExportService';
import { abortAllArchiveSessions, releaseAllPersistedParts } from './metaImport/archiveAccess';
import { clearMessageHandlerState } from './websocket/messageHandler';
import { clearThreadListPaging } from './threadListWalk';
import { clearPrunePasses } from './threadPrunePass';
import { clearPruneSession } from './threadPrune';
import { clearMountedThreads } from './mountedThreadDetails';
import { clearQuarantine } from '../database/repositories/threadQuarantineRepository';
import { clearGroupKeyTelemetryState } from './groupKeyTelemetry';
import { execute } from '../database/queryHelpers';
import { isDatabaseInitialized, closeDatabase } from '../database/connection';
import { getItem, setItem } from '../database/repositories/itemRepository';
import { loadConversations, loadDmConversations, fulfillPendingWraps, hydrateContactsFromOrbits, clearConversationServiceState, selfWrapIfNeeded } from './conversationService';
import { websocketManager } from './websocket';
import { deregisterCurrentDevice } from './notificationService';
import {
  DocumentDirectoryPath,
  CachesDirectoryPath,
  unlink,
  readDir,
  exists,
} from '@dr.pogodin/react-native-fs';
import { clearAll as clearSecureStorage } from './secure-storage';
import { syncBlockedUsers } from './blockedUsersSync';
import { resetBulkExportState } from './media/bulkExportRunner';
import { resetImportRunnerState, resumeImportAtLaunch } from './metaImport/importRunner';
import { clearNotificationSyncState, syncNotificationSettings } from './notificationSettingsSync';
import { clearPrefetchState } from './mediaPrefetchService';
import { clearArchiveConfirmState } from './mediaArchiveConfirmService';
import { attemptKeychainIdentityRestore, clearStaleKeychainIdentity } from './crypto/identityRestoreService';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function warnCatch(tag: string) {
  return (e: unknown) => {
    if (__DEV__) console.warn(tag, e instanceof Error ? e.message : e);
  };
}

/**
 * Account-switch guard — REFUSAL semantics.
 *
 * Reads `lastUserId` from the items table (inside a DB-initialized guard so
 * a fresh device always passes). On mismatch, throws AccountSwitchError.
 * On pass (same user or fresh device), writes the new userId as `lastUserId`.
 *
 * Callers: loginUser, signupUser (throw to UI), restoreSession (catch + clear).
 */
export function checkAccountSwitch(newUserId: string): void {
  if (!isDatabaseInitialized()) return; // fresh device — no data to protect
  const lastUserId = getItem('lastUserId');
  if (lastUserId && lastUserId !== newUserId) {
    throw new AccountSwitchError();
  }
  setItem('lastUserId', newUserId);
}

/**
 * Shared post-authentication bootstrap sequence.
 *
 * Called after login, signup, and session restore to hydrate conversations,
 * contacts, pending wraps, and crypto state. Each step is catch-guarded so
 * a single failure never prevents the remaining bootstrap tasks.
 *
 * FIRST awaited step: reloadIdentityKeyCacheIfEmpty() — #999. `localWipe`
 * clears the in-memory identity private key on logout, and nothing else on an
 * in-process re-login puts it back (the restore below returns 'none' as soon
 * as it sees a stored identityKeyPublic, and ensureKeysInitialized skips
 * generation for the same reason). Everything after this line can need the
 * key pair — the group-key unwrap inside loadConversations does, and so does
 * the first createOrbit the user attempts — so the reload has to be awaited
 * here, ahead of all of it, not left to a call-site retry.
 *
 * SECOND awaited step: attemptKeychainIdentityRestore() — on iOS reinstall the Keychain
 * survives but the DB is gone. The restore service probes the server, proves
 * key-match via ECIES round-trip, and writes identityKeyPublic to the DB so
 * ensureKeysInitialized can upload the (idempotent) bundle without a 409. It
 * reads the cache the step above populates, which is why the reload precedes
 * it rather than following it.
 *
 * If restore returns 'deferred' (network flaky), we skip ensureKeysInitialized
 * this round and set a store flag so the UI can show a retry banner.
 *
 * SYNC:postAuthBootstrap — keyRecoveryService.ts step 8 mirrors these steps.
 * If you change one, update the other. Grep for this marker to find both.
 */
async function postAuthBootstrap(): Promise<void> {
  // Blocked-users sync is kicked off first (#896): WS ingest guards read
  // blockedUserIds at message time, and on the post-logout/reinstall path the
  // persisted list is empty until this lands. Running it first NARROWS that
  // window — it cannot close it: the socket connects on isAuthenticated, before
  // bootstrap runs, so a message arriving ahead of the GET is still persisted
  // and counted, then hidden at render. Fire-and-forget — it does not precede
  // the first AWAITED step (the identity key cache reload below).
  syncBlockedUsers().catch(warnCatch('[BlockedUsersSync]'));

  // --- Step 0: identity key cache reload (#999, must run FIRST) ---
  // Awaited, and ahead of every consumer of the key pair.
  //
  // Two outcomes are reported, and NEITHER has an automatic remedy — the
  // Sentry warning is the only signal:
  //
  // - 'mismatch': the cache was deliberately left empty, so this session is
  //   in exactly the key-less state this fix exists to prevent (createOrbit
  //   and every group-key unwrap throw) until the app is restarted. Nothing
  //   recovers it on its own: with identityKeyPublic present and
  //   bundleUploaded set, ensureKeysInitialized skips both generation and
  //   upload, and rotation/replenishment early-return on an empty cache — and
  //   an upload would re-send the STORED public key, which the server answers
  //   200, not 409. No flags are set from here either: a local pair mismatch
  //   is not by itself proof of a server-side identity conflict, and raising
  //   the conflict UI on it would send the user into a key reset they may not
  //   need.
  // - 'unproven-probe-failed': the key was loaded but the mismatch guard
  //   could not run, so a wrong-identity key is not ruled out for this
  //   session.
  try {
    const cacheResult = await reloadIdentityKeyCacheIfEmpty();
    if (cacheResult === 'mismatch') {
      Sentry.captureMessage('Identity key cache reload: stored pair mismatch', {
        level: 'warning',
        tags: { feature: 'key-recovery', outcome: 'cache-reload-mismatch' },
      });
    } else if (cacheResult === 'unproven-probe-failed') {
      Sentry.captureMessage('Identity key cache reload: pair probe failed', {
        level: 'warning',
        tags: { feature: 'key-recovery', outcome: 'cache-reload-probe-failed' },
      });
    }
  } catch (e) {
    // Never block bootstrap: a reload failure leaves the pre-fix behaviour.
    captureError(e, {
      tags: { feature: 'key-recovery', outcome: 'cache-reload-exception' },
    });
  }

  // --- Step 0b: Keychain identity restore ---
  let restoreDeferred = false;
  try {
    const restoreResult = await attemptKeychainIdentityRestore();
    if (restoreResult === 'deferred') {
      restoreDeferred = true;
      useAppStore.getState().setIdentityRestoreDeferred(true);
      Sentry.captureMessage('Identity restore deferred (transient failure)', {
        level: 'warning',
        tags: { feature: 'key-recovery', outcome: 'deferred' },
      });
    } else if (restoreResult !== 'none') {
      // 'restored' or 'cleared' — log the outcome (never log key material)
      Sentry.captureMessage(`Identity restore: ${restoreResult}`, {
        level: restoreResult === 'restored' ? 'info' : 'warning',
        tags: { feature: 'key-recovery', outcome: restoreResult },
      });
    }
  } catch (e) {
    // Treat any unexpected error as deferred — never block bootstrap
    restoreDeferred = true;
    useAppStore.getState().setIdentityRestoreDeferred(true);
    captureError(e, {
      tags: { feature: 'key-recovery', outcome: 'deferred-exception' },
    });
  }

  try {
    loadEciesLockState();
  } catch (e) {
    warnCatch('[EciesLockState]')(e);
  }
  await loadConversations().catch(warnCatch('[ConversationSync]'));
  await loadDmConversations().catch(warnCatch('[DmSync]'));
  hydrateContactsFromOrbits().catch(warnCatch('[ContactHydration]'));
  fulfillPendingWraps().catch(warnCatch('[PendingWraps]'));

  // Skip key initialization if restore was deferred — surviving key must not
  // be overwritten on a flaky network. Retry via deferred-state banner or
  // app-foreground listener.
  if (!restoreDeferred) {
    ensureKeysInitialized().catch((e: unknown) => {
      if (e instanceof ConflictError) {
        // 409 on key upload — this device's identity key conflicts with server.
        // Set the conflict flag so the app gates behind KeyConflictScreen.
        Sentry.captureMessage('Identity key conflict detected at postAuthBootstrap (409)', {
          level: 'warning',
          tags: { feature: 'key-recovery', source: 'login' },
        });
        useAppStore.getState().setIdentityKeyConflict(true);
        useAppStore.getState().setConflictSource('local');
      } else {
        warnCatch('[KeyMaintenance]')(e);
      }
    });
  }

  syncNotificationSettings().catch(warnCatch('[NotificationSettingsSync]'));

  // #926: resume an interrupted Meta import. LAST, and fire-and-forget: the
  // promise resolves only when the whole run SETTLES (it uploads media and
  // submits batches), so awaiting it here would hold `restoreSession` — and
  // with it the first render — open for the length of an import.
  //
  // No gate at this call site on purpose. `resumeImportAtLaunch` returns
  // immediately unless `deriveAuthPhase` says `'authenticated'`, which is the
  // single place that decision belongs: a key conflict, a deferred identity
  // restore or an unaccepted Terms version each replace the whole UI, and an
  // import running behind one of those would have no progress indicator and
  // no cancel. A second gate here would be a second copy to keep in sync.
  resumeImportAtLaunch().catch(warnCatch('[MetaImport]'));
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DeleteAccountResult =
  | { status: 'success' }
  | { status: 'incorrect_password' }
  | { status: 'blocking_orbits'; blockingOrbits: BlockingOrbit[] }
  | { status: 'error'; message: string };

/**
 * Log in with email + password. On success, stores tokens and populates
 * the auth store slice. Throws on any API error.
 */
export async function loginUser(
  email: string,
  password: string,
): Promise<void> {
  const response = await auth.login({ email, password });

  // Account-switch guard — BEFORE persisting anything. On mismatch the thrown
  // AccountSwitchError leaves tokens, store, and lastUserId untouched. The
  // server-issued JWT is simply discarded (it expires naturally).
  checkAccountSwitch(response.userId);

  await tokenManager.setTokens(response.token, undefined);
  // Hydrate user + terms flag in the same synchronous block (before any await)
  // to avoid a render flash where the main app briefly mounts before the gate.
  useAppStore.getState().setUser({
    userId: response.userId,
    username: response.username,
    displayName: response.displayName ?? null,
    avatarPath: response.avatarUrl ?? null,
  });
  useAppStore.getState().setNeedsTermsAcceptance(response.needsTermsAcceptance ?? false);
  useAppStore.getState().updateProfile({
    avatarDigest: response.avatarDigest ?? null,
  });
  // Persist email from the INPUT parameter (LoginResponse has no email field — SEC-L7).
  // Transient (not MMKV-persisted) — needed by key recovery to re-login.
  useAppStore.getState().setEmail(email);

  await postAuthBootstrap();
}

/**
 * Sign up with username, password, email, and invite code.
 * On success, stores tokens and populates the auth store slice.
 * Throws on any API error.
 */
export async function signupUser(
  username: string,
  password: string,
  email: string,
  inviteCode: string,
): Promise<void> {
  const response = await auth.signup({ username, password, email, inviteCode, publicKey: { type: 'placeholder' }, termsVersion: TERMS_VERSION });

  // Account-switch guard — BEFORE persisting anything. See loginUser comment.
  checkAccountSwitch(response.userId);

  await tokenManager.setTokens(response.token, undefined);
  useAppStore.getState().setUser({
    userId: response.userId,
    username: response.username,
    displayName: null,
    avatarPath: null,
  });
  useAppStore.getState().setNeedsTermsAcceptance(response.needsTermsAcceptance ?? false);
  // Persist email from the INPUT parameter. Transient — not MMKV-persisted.
  useAppStore.getState().setEmail(email);

  // Clear any stale Keychain identity key from a previous install/account.
  // New-account signup can never restore — the previous key has no value here.
  // Must clear BOTH Keychain AND in-memory cache to avoid tripping the
  // defense-in-depth invariant in generateInitialKeys.
  await clearStaleKeychainIdentity();

  try {
    await generateInitialKeys();
    await uploadInitialPreKeyBundle();
  } catch (e: unknown) {
    if (e instanceof ConflictError) {
      // 409 on key upload during signup — identity key conflicts with server.
      Sentry.captureMessage('Identity key conflict detected at signup (409)', {
        level: 'warning',
        tags: { feature: 'key-recovery', source: 'signup' },
      });
      useAppStore.getState().setIdentityKeyConflict(true);
      useAppStore.getState().setConflictSource('local');
    } else if (__DEV__) {
      console.warn('[KeyGeneration]', e instanceof Error ? e.message : e);
    }
  }

  // v2 invite key delivery: decrypt group key from invite blob if present
  if (response.inviteEncryptedGroupKey && response.groupId) {
    try {
      const cleanCode = inviteCrypto.stripInviteCode(inviteCode);
      const groupKey = inviteCrypto.decryptGroupKeyFromInvite(
        response.inviteEncryptedGroupKey, cleanCode, response.groupId,
      );
      persistGroupKey(response.groupId, arrayBufferToBase64(toArrayBuffer(groupKey)));
      selfWrapIfNeeded(response.groupId).catch(() => {});
    } catch (e) {
      // Async fallback: sendWrapKeyRequests already fired server-side
      if (__DEV__) console.warn('[signup] v2 invite key decrypt failed, relying on async delivery', e);
    }
  }

  await postAuthBootstrap();
}

/**
 * Attempt to restore a session from a stored access token.
 *
 * Returns true if session was successfully restored, false if there was no
 * token or the token was invalid (tokens cleared on invalid).
 * Re-throws NetworkError so the caller can handle retry.
 */
export async function restoreSession(): Promise<boolean> {
  const token = await tokenManager.getAccessToken();
  if (token === null) return false;

  try {
    const tokenResult = await auth.verifyToken();
    const profile = await users.getMe();

    // Account-switch guard — BEFORE store hydration. On mismatch, clear the
    // stale token and return false (login screen). The store is never dirtied,
    // so clearAuth is unnecessary and isAuthenticated stays false.
    try {
      checkAccountSwitch(profile.id);
    } catch {
      await tokenManager.clearTokens();
      return false;
    }

    // Hydrate user + terms flag in the same synchronous block (before any await)
    // to avoid a render flash where the main app briefly mounts before the gate.
    useAppStore.getState().setUser({
      userId: profile.id,
      username: profile.username,
      displayName: profile.displayName,
      avatarPath: profile.avatarUrl ?? null,
    });
    useAppStore.getState().setNeedsTermsAcceptance(tokenResult.needsTermsAcceptance ?? false);
    useAppStore.getState().updateProfile({
      avatarDigest: profile.avatarDigest ?? null,
    });

    await postAuthBootstrap();
    return true;
  } catch (e) {
    if (e instanceof NetworkError) throw e;
    // AuthError or any other failure — token is invalid, clear it
    await tokenManager.clearTokens();
    return false;
  }
}

/**
 * Accept the current Terms of Service on behalf of the authenticated user.
 *
 * Posts acceptance to the server; on success clears the gate flag so the app
 * navigates past the TermsAcceptanceScreen. Throws on failure — the flag is
 * never cleared without a 2xx from the server.
 */
export async function acceptCurrentTerms(): Promise<void> {
  await acceptTerms();
  useAppStore.getState().setNeedsTermsAcceptance(false);
}

// ---------------------------------------------------------------------------
// localWipe — shared teardown used by both logout and deleteAccount
// ---------------------------------------------------------------------------

/**
 * Local device wipe shared by logout and account deletion.
 *
 * @param preserveIdentity
 *   - `true` (logout): clears sessions/sender-keys but preserves identity keys,
 *     pre-keys, items, and the DB file — the same user can re-login.
 *   - `false` (delete): full crypto wipe, deletes decrypted media, the avatar
 *     cache, the DB file, and all secure storage. The device is left pristine.
 *
 * MEDIA STAGING RESIDUE (#646): the Caches sweep runs unconditionally on BOTH
 * paths and is the LAST step of this function. It has no age guard by design —
 * unlike the 1h bootstrap reaper (`cleanupOrphanedChunks`), a wipe deletes
 * every matching file now. Membership is defined by `isStagingResidueName`.
 * Archived media under `MEDIA_DIR` is deliberately left untouched on logout
 * (the same user re-opens it on re-login) and deleted only on the deletion
 * path, and the avatar cache directory is likewise wiped on deletion only.
 *
 * ORDERING (critical for preserveIdentity=false):
 *   1. fullCryptoWipe (while DB is open — clears signal_* tables + Keychain identity key)
 *   2. closeDatabase() — releases the file handle
 *   3. unlink orbital.db + WAL/SHM files
 *   4. clearSecureStorage (removes DATABASE_ENCRYPTION_KEY last)
 *
 * Each step is wrapped in try/catch — best-effort. A mid-wipe failure must not
 * brick next launch by leaving an unopenable DB (key gone but file remains).
 */
export async function localWipe({ preserveIdentity }: { preserveIdentity: boolean }): Promise<void> {
  // --- Phase 1: Clear tokens and store state (best-effort per-step) ---
  // Each step is isolated so a failure in one (e.g., Keychain op) never
  // aborts the remaining cleanup steps or the destructive wipe that follows.
  //
  // #878: FIRST, and synchronously. An in-flight save is the one thing in the
  // app that copies decrypted media OUT to a destination this wipe cannot
  // reach — the photo library, or a folder the user picked. cancelAllExports()
  // aborts every export controller and bumps an epoch that is re-checked
  // immediately before each native write, so a save that is one microtask from
  // writing cannot complete. It must run before the MEDIA_DIR deletion below,
  // and it must not be awaited: an await here hands control straight back to
  // the export we are trying to stop.
  try { cancelAllExports(); } catch {
    if (__DEV__) console.warn('[LocalWipe] cancelAllExports failed');
  }
  // #920: the OTHER thing in the app that writes decrypted bytes into Caches
  // on a path this wipe is about to sweep. An in-flight archive extract is
  // inflating a plaintext photo into `<uuid>-archive-staging.bin`, so it has
  // to stop before the suffix sweep below, for exactly the reason
  // cancelAllExports() does: synchronous, and NOT awaited, because an await
  // here hands control straight back to the extract we are stopping. It bumps
  // an epoch that makes any staging creation one microtask from starting
  // refuse, and closes every live session (which sets each job's cancel flag
  // and drops Rust's descriptor dups).
  try { abortAllArchiveSessions(); } catch {
    if (__DEV__) console.warn('[LocalWipe] abortAllArchiveSessions failed');
  }
  // The bulk runner's published state is module state and nothing reloads the
  // JS bundle on logout, so without this the next account on this device is
  // shown the previous account's summary card ("Saved 35 items to Photos" for
  // photos it has never seen). Synchronous, for the same reason as above.
  try { resetBulkExportState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] resetBulkExportState failed');
  }
  // #926: the import runner owns aborting its OWN run, and it has to do so
  // here, in phase 1, for three reasons that all point the same way:
  //  - its `AbortController` is what makes each item's `finally` run, and
  //    `archiveAccess`'s `release()` inside that `finally` is the TIMELY
  //    unlink of an extracted plaintext photo. The phase-2 suffix sweep below
  //    is the backstop and does reach `<uuid>-archive-staging.bin`
  //    (`isStagingResidueName` matches any `-staging.bin` name), but it is ONE
  //    non-recursive readDir: an extract still inflating a file when it runs
  //    writes its staging file after the listing was taken, and nothing looks
  //    again. Stopping the run first is what makes that listing the final
  //    state;
  //  - it bumps the run token, which collapses every later verdict to
  //    `cancelled` — so an ordinary logout, where `closeAllImportKeySessions()`
  //    and `abortAllArchiveSessions()` raise the very errors that would
  //    otherwise classify `terminal-for-run`, writes no `failed` row and
  //    reports nothing to Sentry;
  //  - it must land ABOVE `deleteAllImportJobs()`, or the run would still be
  //    writing item rows against a job the wipe has already deleted.
  // Synchronous and NOT awaited, for `resetBulkExportState`'s reason: an await
  // hands control straight back to the extract we are stopping.
  try { resetImportRunnerState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] resetImportRunnerState failed');
  }
  try { await tokenManager.clearTokens(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearTokens failed');
  }
  try { useAppStore.getState().clearAuth(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearAuth failed');
  }
  try {
    const state = useAppStore.getState();
    state.setConversations([]);
    state.setContacts([]);
    state.setViewingConversation(null);
    // #912: the heal-reload counters are per session and per account. Nothing
    // else clears them — `setConversations([])` replaces the rows, not this
    // map — and the next account on this device must not start with a screen
    // that thinks a key was just delivered for one of its groups.
    state.clearGroupKeyGenerations();
  } catch {
    if (__DEV__) console.warn('[LocalWipe] store reset failed');
  }
  try { clearIdentityKeyCache(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearIdentityKeyCache failed');
  }
  try { clearGroupKeyCache(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearGroupKeyCache failed');
  }
  // #924: an import session holds K_import and a COPY of the group key, so
  // `clearGroupKeyCache()` alone does not reach it. The #926 runner owns
  // aborting its own run (its reset is wired in beside `resetBulkExportState`);
  // this is the safety net for a session whose owner never reached its
  // `finally`. Synchronous and right next to the cache clear, so the two
  // copies of the same key material go together.
  try { closeAllImportKeySessions(); } catch {
    if (__DEV__) console.warn('[LocalWipe] closeAllImportKeySessions failed');
  }
  try { clearEciesLockState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearEciesLockState failed');
  }
  try { clearProcessedMediaIds(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearProcessedMediaIds failed');
  }
  try { clearConversationServiceState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearConversationServiceState failed');
  }
  try { clearContentCryptoInflight(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearContentCryptoInflight failed');
  }
  try { clearIdentityInflightState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearIdentityInflightState failed');
  }
  try { clearMessageHandlerState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearMessageHandlerState failed');
  }
  // Beside the other module clears so it runs on logout AND on deletion: a
  // thread-list walk holds server cursors that encode row identity for the
  // account being wiped, plus the paging slots the footer renders from (#923).
  try { clearThreadListPaging(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearThreadListPaging failed');
  }
  // #923 PR B2, beside the walk clear and for the same reason: the pruning
  // pass's premises, the per-session 404 proofs, the mounted-detail registry
  // and the quarantine table are all this account's state. The quarantine rows
  // in particular must not outlive the account whose threads they hide.
  try { clearPrunePasses(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearPrunePasses failed');
  }
  try { clearPruneSession(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearPruneSession failed');
  }
  try { clearMountedThreads(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearMountedThreads failed');
  }
  try { clearQuarantine(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearQuarantine failed');
  }
  // Own line, next to the other per-session budgets: the group-key reporter
  // spends one event per (group, outcome) per session, and the next account on
  // this device must not inherit this one's spent keys (#912).
  try { clearGroupKeyTelemetryState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearGroupKeyTelemetryState failed');
  }
  try { clearLinkPreviewCache(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearLinkPreviewCache failed');
  }
  try { clearAvatarServiceState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearAvatarServiceState failed');
  }
  try { clearPrefetchState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearPrefetchState failed');
  }
  try { clearArchiveConfirmState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearArchiveConfirmState failed');
  }
  try { clearAllThreads(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearAllThreads failed');
  }
  try { clearAllReplies(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearAllReplies failed');
  }
  // #921: the Meta import tables hold the member's own post bodies
  // (plaintext-class, inside SQLCipher), the basenames of their export files
  // and a key-generation stamp. Logout CLEARS all of it, next to the thread
  // and reply caches, rather than keeping it for a resume: per-account content does
  // not outlive a logout (as with threads), and a paused import is cheap to redo —
  // after logging back in the member re-picks and re-parses, keys re-derive
  // identically under the same group key, and already-imported posts come back
  // `duplicate`. Cascades to import_items and import_item_media.
  try { deleteAllImportJobs(); } catch {
    if (__DEV__) console.warn('[LocalWipe] deleteAllImportJobs failed');
  }
  try { useAppStore.getState().resetBlockedUsers(); } catch {
    if (__DEV__) console.warn('[LocalWipe] resetBlockedUsers failed');
  }
  // #678: bump the sync epoch BEFORE the store reset below, so an in-flight
  // mute runner or replay drain aborts instead of writing this account's target
  // ids back into the freshly cleared store.
  try { clearNotificationSyncState(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearNotificationSyncState failed');
  }
  // #449: in-memory Zustand state survives MMKV clearAll() and re-persists,
  // so notification prefs/mutes must be explicitly reset or they leak into
  // the next account on this device.
  try { useAppStore.getState().resetNotificationSettings(); } catch {
    if (__DEV__) console.warn('[LocalWipe] resetNotificationSettings failed');
  }

  // #921 (was #920's deletion-only step 3b): release every persistable SAF
  // grant this app holds on a picked archive part, on BOTH paths. It lives
  // here, above the branch, because logout now CLEARS the import state
  // (deleteAllImportJobs above) — a grant whose job rows are gone is a
  // permission nothing in the UI would ever mention again, and on Android it
  // outlives the session that took it. iOS is a no-op: a security-scoped
  // bookmark holds no system grant.
  //
  // AWAITED, unlike the two synchronous phase-1 teardowns: it is a
  // ContentResolver round-trip, and it must not race `abortAllArchiveSessions`'
  // epoch bump, which has already run above.
  try {
    await releaseAllPersistedParts();
  } catch {
    if (__DEV__) console.warn('[LocalWipe] releaseAllPersistedParts failed');
  }

  if (preserveIdentity) {
    // --- Logout path: clear per-session Signal state only ---
    if (isDatabaseInitialized()) {
      try {
        execute('DELETE FROM signal_sessions');
        execute('DELETE FROM signal_sender_keys');
      } catch {
        if (__DEV__) console.warn('[LocalWipe] Failed to clear session tables');
      }
    }
  } else {
    // --- Deletion path: full destructive wipe ---

    // 1. Full crypto wipe (while DB is still open)
    try {
      await fullCryptoWipe();
    } catch {
      if (__DEV__) console.warn('[LocalWipe] fullCryptoWipe failed');
    }

    // 2. Delete decrypted media directory
    const { MEDIA_DIR: mediaDirPath } = await import('./media/mediaPaths');
    try {
      const mediaExists = await exists(mediaDirPath);
      if (mediaExists) {
        // Recursively delete all files in media dir
        const files = await readDir(mediaDirPath);
        for (const file of files) {
          await unlink(file.path).catch(() => {});
        }
        await unlink(mediaDirPath).catch(() => {});
      }
    } catch {
      if (__DEV__) console.warn('[LocalWipe] Failed to delete media dir');
    }

    // 3. Delete the cached avatar directory (deletion-only: on logout, cached
    //    avatars are archive-like and re-derivable; the privacy-critical case
    //    is account deletion).
    try {
      await clearAvatarCache();
    } catch {
      if (__DEV__) console.warn('[LocalWipe] clearAvatarCache failed');
    }

    // (The SAF grant release that used to be step 3b now runs above the
    //  branch, on both paths — see the #921 note there.)

    // 4. Close DB connection then unlink the file
    try {
      closeDatabase();
    } catch {
      if (__DEV__) console.warn('[LocalWipe] closeDatabase failed');
    }

    const dbPath = `${DocumentDirectoryPath}/orbital.db`;
    try {
      await unlink(dbPath);
    } catch {
      if (__DEV__) console.warn('[LocalWipe] Failed to unlink orbital.db');
    }
    try {
      await unlink(`${dbPath}-wal`);
    } catch {
      // WAL may not exist
    }
    try {
      await unlink(`${dbPath}-shm`);
    } catch {
      // SHM may not exist
    }

    // 5. Clear all Keychain entries (DATABASE_ENCRYPTION_KEY, etc.)
    try {
      await clearSecureStorage();
    } catch {
      if (__DEV__) console.warn('[LocalWipe] clearSecureStorage failed');
    }
  }

  // --- Clear MMKV persistence (both paths) ---
  const { getMMKVInstance } = require('../stores/middleware/persistence');
  try {
    getMMKVInstance().clearAll();
  } catch {
    // MMKV may not be initialized in tests or if bootstrap hasn't run
  }
  // #878: the export-disclosure acknowledgement has an in-memory mirror that
  // clearAll() cannot reach, and logout does not reload the bundle. Drop it
  // AFTER clearAll(), so a read mid-wipe cannot re-cache the old account's
  // acknowledgement — the next account must be asked again.
  try { clearExportDisclosureCache(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearExportDisclosureCache failed');
  }
  // #937: same shape for the pending-wrap clock. It was already cleared with
  // the rest of the crypto state in phase 1, but a group key touched DURING
  // the wipe (a drain, an in-flight fetch) can re-mark it and re-persist the
  // previous account's group ids. Repeating the clear after clearAll() closes
  // that window; it is unconditional and cheap.
  try { clearAllPendingWraps(); } catch {
    if (__DEV__) console.warn('[LocalWipe] clearAllPendingWraps failed');
  }

  // --- Plaintext-adjacent media staging residue in Caches (both paths) ---
  // Runs LAST, after every state-clearing step above, so the window in which
  // an in-flight transfer can recreate a staging file is as small as possible.
  // Residue recreated by a transfer we could not abort still falls back to
  // that transfer's own finally-unlink and, failing that, the 1h bootstrap
  // reaper (`cleanupOrphanedChunks`).
  //
  // Legacy 1.7.x plaintext frame JPEGs lived in Caches/thumbnails; mirror the
  // bootstrap reaper's one-shot directory sweep so a wiped device does not
  // carry them until the next launch.
  try {
    const legacyThumbnailDir = `${CachesDirectoryPath}/thumbnails`;
    if (await exists(legacyThumbnailDir)) {
      await unlink(legacyThumbnailDir).catch(() => {});
    }
  } catch {
    if (__DEV__) console.warn('[LocalWipe] Failed to delete legacy thumbnail dir');
  }
  // #878: the iOS document-export staging directory, Caches/orbital-export/.
  // It is the one media-pipeline residue that lives in a SUBDIRECTORY, so the
  // suffix sweep below — a non-recursive readDir — structurally cannot reach
  // it. Swept whole-directory, same shape as the legacy thumbnail dir above.
  try {
    await clearMediaExportStaging();
  } catch {
    if (__DEV__) console.warn('[LocalWipe] Failed to delete export staging dir');
  }
  try {
    const cacheFiles = await readDir(CachesDirectoryPath);
    for (const file of cacheFiles) {
      // No age guard and no re-stat, unlike the bootstrap reaper: wipe
      // semantics delete everything matching, now.
      if (isStagingResidueName(file.name)) {
        await unlink(file.path).catch(() => {});
      }
    }
  } catch {
    if (__DEV__) console.warn('[LocalWipe] Failed to clean media staging residue');
  }
}

/**
 * Log out the current user.
 *
 * Disconnects WebSocket, deregisters push token (while JWT is still valid),
 * then performs a local wipe preserving identity keys for re-login.
 */
export async function logout(): Promise<void> {
  // Disconnect WebSocket BEFORE clearing tokens to prevent reconnect attempts
  // with stale JWT during the cleanup window.
  websocketManager.disconnect();
  // Deregister device from push notifications while we still have a valid JWT.
  // Best-effort — errors are swallowed so they never block logout.
  await deregisterCurrentDevice();
  await localWipe({ preserveIdentity: true });
}

/**
 * Permanently delete the user's account. Remote-first, then local wipe.
 *
 * Flow:
 * 1. Disconnect WebSocket (prevent stale reconnects during deletion)
 * 2. Call DELETE /api/users/:userId with password confirmation
 * 3. On success: full local wipe (preserveIdentity: false)
 * 4. On failure: nothing is wiped; error surfaced to caller
 *
 * Returns a discriminated result so the UI can react appropriately:
 * - 'success': account deleted, local state wiped, app navigates to login
 * - 'incorrect_password': 403, inline error in modal
 * - 'blocking_orbits': 409, user must transfer/dissolve orbits first
 * - 'error': network or unexpected error
 */
export async function deleteAccount(password: string): Promise<DeleteAccountResult> {
  const userId = useAppStore.getState().userId;
  if (!userId) {
    return { status: 'error', message: 'Not authenticated' };
  }

  // Disconnect WS before the API call — token will be dead after deletion
  websocketManager.disconnect();

  try {
    await users.deleteAccount(userId, password);
  } catch (e: unknown) {
    // On ANY failure, do NOT wipe. Reconnect WS so user remains logged in.
    websocketManager.connect();

    if (e instanceof ConflictError) {
      return { status: 'blocking_orbits', blockingOrbits: e.blockingOrbits };
    }
    if (e instanceof ApiError) {
      if (e.statusCode === 403) {
        return { status: 'incorrect_password' };
      }
      if (e instanceof NetworkError) {
        return { status: 'error', message: 'Network error — please check your connection' };
      }
      return { status: 'error', message: e.message };
    }
    return { status: 'error', message: e instanceof Error ? e.message : 'Unknown error' };
  }

  // Success — the account IS gone server-side. Perform full local wipe best-effort.
  // Even if the wipe partially fails, we must return success and ensure the app
  // navigates to login (clearAuth/clearTokens must run).
  try {
    await localWipe({ preserveIdentity: false });
  } catch {
    // Best-effort: ensure clearAuth/clearTokens ran so auth gate navigates to login
    try { await tokenManager.clearTokens(); } catch { /* swallow */ }
    try { useAppStore.getState().clearAuth(); } catch { /* swallow */ }
  }
  return { status: 'success' };
}

/**
 * Request a password reset code be sent to the given email.
 * The backend always returns a generic success to prevent email enumeration.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  await auth.forgotPassword(email);
}

/**
 * Reset the user's password using a code received via email.
 * On success the user must log in again with the new password.
 */
export async function resetPassword(
  email: string,
  code: string,
  newPassword: string,
): Promise<void> {
  await auth.resetPasswordWithCode(email, code, newPassword);
}

/**
 * Lower-level login for the key recovery orchestrator.
 *
 * Performs the API call, persists tokens, hydrates user + terms flag,
 * and writes lastUserId — but does NOT run postAuthBootstrap.
 * This prevents ensureKeysInitialized from double-firing and its warnCatch
 * from swallowing a second 409 that the recovery service needs to observe.
 *
 * Also propagates needsTermsAcceptance (API-M1) and sets lastUserId via
 * checkAccountSwitch so that subsequent session restores work correctly.
 */
export async function loginForRecovery(
  email: string,
  password: string,
): Promise<void> {
  const response = await auth.login({ email, password });

  // checkAccountSwitch writes lastUserId — required for session restore.
  // After fullCryptoWipe the items table is empty, so this always passes.
  checkAccountSwitch(response.userId);

  await tokenManager.setTokens(response.token, undefined);
  useAppStore.getState().setUser({
    userId: response.userId,
    username: response.username,
    displayName: response.displayName ?? null,
    avatarPath: response.avatarUrl ?? null,
  });
  useAppStore.getState().setNeedsTermsAcceptance(response.needsTermsAcceptance ?? false);
  useAppStore.getState().updateProfile({
    avatarDigest: response.avatarDigest ?? null,
  });
  useAppStore.getState().setEmail(email);
}
