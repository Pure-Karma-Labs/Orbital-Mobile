# iOS Dependency Delivery

How prebuilt native SDKs reach the iOS build, which versions are pinned where,
and what keeps `Podfile.lock` reproducible across machines.

---

## Sentry

### Delivery mechanism

`@sentry/react-native` ships a Ruby helper (`scripts/sentry_utils.rb`) that
`RNSentry.podspec` requires. During `pod install` the podspec calls two functions:

1. **`ensure_sentry_xcframework`** — downloads
   `Sentry.xcframework.zip` from the sentry-cocoa GitHub Release into
   `~/Library/Caches/sentry-react-native/xcframeworks/<ver>/` and verifies the
   SHA256 against `SENTRY_COCOA_XCFRAMEWORK_CHECKSUMS` in `sentry_utils.rb`.
   Verification runs on the **first download only** — `sentry_utils.rb:116`
   returns early when `Info.plist` already exists in the cache directory.

2. **`stage_sentry_xcframework_in_pods`** — creates a symlink at
   `ios/Pods/sentry-xcframeworks/<ver>/Sentry.xcframework` pointing into the
   cache directory above. Returns `"$(PODS_ROOT)/sentry-xcframeworks/<ver>/Sentry.xcframework"`.

3. **Podspec xcconfig injection** — writes
   `$(PODS_ROOT)/sentry-xcframeworks/<ver>/Sentry.xcframework/<slice>` into
   ten per-SDK `FRAMEWORK_SEARCH_PATHS` keys (both `pod_target_xcconfig` and
   `user_target_xcconfig` for the RNSentry and OrbitalMobile targets).

Because the path written into `Pods/Local Podspecs/RNSentry.podspec.json` uses
`$(PODS_ROOT)` — a CocoaPods build variable, not a `$HOME`-relative literal —
the RNSentry **SPEC CHECKSUM** is now machine-independent and `Podfile.lock` is
reproducible. `Sentry (x.y.z)` no longer appears as a resolved pod in
`Podfile.lock`; only `RNSentry (x.y.z)` does.

The xcframework is consumed through `FRAMEWORK_SEARCH_PATHS` plus, since
`@sentry/react-native` 8.23, an `OTHER_LDFLAGS` `-force_load` of the static
`Sentry` archive (no pod dependency, no `vendored_frameworks`), so CocoaPods
copies **no Sentry resource bundle** into the app. The podspec routes the
`-force_load` by `ENV['USE_FRAMEWORKS']`: `dynamic` (set by RN's
`use_react_native!` from our `use_frameworks! :linkage => :dynamic`) puts it on
the **RNSentry pod target's** xcconfig; anything else puts it on the app target.
Both at once would link a second copy of Sentry into the app, and CI cannot see
the placement — see the re-check trigger below. The source pod used to ship `Sentry.bundle/PrivacyInfo.xcprivacy`;
after #768, `ios/OrbitalMobile/PrivacyInfo.xcprivacy` is the **sole carrier** of
Sentry's required-reason API declarations (it already declares a superset), and
Sentry's collected-data rows (`PerformanceData`, `OtherDiagnosticData`) appear
nowhere in the bundle — adding them to the app manifest is a store-compliance
decision, not a build one.

### Version record

| What | Value | Where it lives |
|---|---|---|
| `@sentry/react-native` | 8.37.0 | `package.json` / `package-lock.json`; `RNSentry (8.37.0)` in `ios/Podfile.lock` |
| sentry-cocoa | 9.36.0 | **Enforced:** `expected_sentry_cocoa` in the Issue #768 guard in `ios/Podfile` (pod install fails if the staged version differs). Upstream source: `sentry_cocoa_version` in `node_modules/@sentry/react-native/RNSentry.podspec` |
| `Sentry.xcframework.zip` SHA256 | `a449c2594ae1cd89a607e126029543237dc074621c305ae82a4d0f53567c4628` | `SENTRY_COCOA_XCFRAMEWORK_CHECKSUMS['9.36.0']['Sentry']` in `sentry_utils.rb`; independently matched against sentry-cocoa's `Package.swift` binary-target checksum at tag 9.36.0 |
| Local cache | `~/Library/Caches/sentry-react-native/xcframeworks/9.36.0/` | Build machine; CI cache key `sentry-xcframework-<os>-<hash of podspec + sentry_utils.rb>` |
| sentry-android (Android native SDK) | 8.66.0 | **Recorded only, not enforced.** Upstream source: `sentryAndroidVersion` in `node_modules/@sentry/react-native/android/build.gradle`. There is no Android equivalent of the #768 guard: the applied groovy `sentry.gradle` carries no version assertion, and Dependabot's gradle ecosystem does not cover `/android`. This row is the only control |

**Note:** nothing verifies the SHA256 row against `node_modules` at install
time; the Podfile literal enforces the version row. Any bump must update this
table, the Podfile literal (`expected_sentry_cocoa`), and re-do the
`Package.swift` comparison.

### Provenance policy (decided 2026-09-15)

**Accept-and-name.** Rely on the upstream SHA256 at first download and record
it here; no per-install re-verification, no ephemeral cache dir, no committed
digest. All development and production (App Store) builds are produced on
Alex's Mac mini, so that one cache directory is the provenance boundary.

CI's `actions/cache` copy (key `sentry-xcframework-*`) is restored **without**
re-verification and is never on the release path. Shipping any artifact built
on a runner would make that cache a supply-chain input.

**Re-verify:** `rm -rf ~/Library/Caches/sentry-react-native && (cd ios && pod install)`

---

## Guards (Sentry)

| Guard | Where it runs | What it checks |
|---|---|---|
| Issue #768 `post_install` in `ios/Podfile` | Every machine, every `pod install` | Staged version set equals `expected_sentry_cocoa`; symlink exists and `Info.plist` is reachable through it; `$(PODS_ROOT)` reference present in `RNSentry.podspec.json`; then runs `scripts/assert-no-absolute-pod-paths.sh` |
| `scripts/assert-no-absolute-pod-paths.sh` | From the Podfile hook on every machine; `ci.yml` after `pod install --deployment` (incl. after a failed `--deployment`); `build.yml` after bare `pod install` | The leak pattern and required-file list defined in the script (single home) over every podspec JSON and xcconfig under `ios/Pods` |
| `pod install --deployment` + tree-clean diff | `ci.yml` | Lock drift — fails if `Podfile.lock` changes after a deployment install |

**Never set `SENTRY_USE_XCFRAMEWORK=0`** (in `ios/Podfile` or your shell). The
Podfile opt-out was removed in #768; `@sentry/react-native` ≥ 8.23 raises on
it, and the Issue #768 `post_install` guard fails without the staged xcframework.

---

## Re-check trigger (Sentry)

Any `@sentry/react-native` bump:

1. Confirm `stage_sentry_xcframework_in_pods` still returns a
   `$(PODS_ROOT)/sentry-xcframeworks/...` path.
2. Confirm the checksum table in `sentry_utils.rb` has the new version.
3. Bump `expected_sentry_cocoa` in `ios/Podfile`.
4. Run `pod install` from the **main checkout** (not a worktree — worktree
   installs poison the ReactCodegen SPEC CHECKSUM).
5. Update the Version record table above.
6. Confirm `ios/OrbitalMobile/PrivacyInfo.xcprivacy` still covers the SDK's
   `NSPrivacyAccessedAPITypes` (the app manifest is the only carrier now).
7. Stale staged versions under `ios/Pods/sentry-xcframeworks` are pruned
   upstream, **conditionally**. Since `@sentry/react-native` **8.22.0**
   (getsentry/sentry-react-native PR **6534**, undocumented in Sentry's
   changelog; we are on 8.37.0), `stage_sentry_xcframework_in_pods` deletes
   every directory under the staging root whose basename is not the current
   sentry-cocoa version — `node_modules/@sentry/react-native/scripts/sentry_utils.rb:229-230`.
   It runs during **podspec evaluation**, i.e. before the Issue #768
   `post_install` guard, so the old CI failure mode is pre-empted: CI's
   `Cache CocoaPods` step has `restore-keys: pods-<os>-`, so when
   `Podfile.lock`/`Podfile` change the exact key misses and the prefix key
   restores an OLD `ios/Pods` that still holds `sentry-xcframeworks/<old>`
   beside the new one — the prune removes it before the guard counts versions.
   No workflow step exists (or is needed) for this.

   Treat the prune as conditional, not guaranteed: the method returns `nil`
   without pruning behind an early `podfile_path` guard, and its blanket
   `rescue StandardError, NotImplementedError` only warns. So the `post_install`
   guard — which fails on two staged versions — remains the fail-closed
   detector, and this is an upstream-contract item to re-check on **every**
   Sentry bump, by reading the file named rather than the release notes.

   Probe (2026-10-05, main checkout): seeded a fake
   `ios/Pods/sentry-xcframeworks/9.19.1/marker` beside the real `9.29.0`, ran
   `pod install` → exit 0, `Pod installation complete! … 96 total pods`, and the
   directory afterwards held only `9.29.0`; `git status --porcelain` was clean.
   A fake directory is a faithful stand-in because the prune `rm_rf`s every
   non-current entry regardless of contents.

   If the guard does fail on two versions: locally `rm -rf ios/Pods/sentry-xcframeworks`
   and re-run `pod install`. In CI, delete the stale cache entries before
   pushing the bump — `actions/cache` never saves on a failed job, so the same
   failure repeats on every re-run:
   `gh cache list --repo Pure-Karma-Labs/Orbital-Mobile --key pods-macOS-` →
   `gh cache delete <key>` for each.
8. Check the `-force_load` placement after `pod install`, before committing.
   CocoaPods emits the flags as per-SDK `OTHER_LDFLAGS[sdk=...]` lines, one per
   xcframework slice (e.g. `ios-arm64_arm64e` for `iphoneos*`), so check for
   placement, not for a literal slice path:
   `grep -c force_load "Pods/Target Support Files/RNSentry/RNSentry.release.xcconfig"`
   (and `.debug.xcconfig`) must be non-zero and every match must reference
   `sentry-xcframeworks/<ver>/Sentry.xcframework`; `grep -c force_load
   "Pods/Target Support Files/Pods-OrbitalMobile/Pods-OrbitalMobile.release.xcconfig"`
   (and `.debug.xcconfig`) must be 0. The wrong branch means a second Sentry
   copy in the app binary; nothing in CI detects it.
9. Read the `@sentry/react-native` CHANGELOG for the crossed versions for new
   privacy-relevant native options (8.26 added `enableMemoryIntrospection`,
   pinned to `false` in `src/sentryInit.ts`) and for grouping changes that
   regroup existing issues (8.27: iOS native crashes set `mechanism.synthetic`).
   8.28 typed `enableNetworkBreadcrumbs` and added `reportAccessibilityIdentifier`
   (default `true`, ignores `sendDefaultPii`; inert while `attachViewHierarchy`
   stays at its `false` default) and `enableMetricKitRawPayload` (default `false`).
   8.29 changed `-force_load` emission to a private `SENTRY_FORCE_LOAD_LDFLAGS[sdk=…]`
   var plus a plain `OTHER_LDFLAGS`; item 8's greps still hold (the var's value
   carries the `-force_load` literal).
   8.30 added cellular network generation (`4g`/`5g`) to `device.connection_effective_type`
   on Android and iOS — a system string, not PII; no pin needed. Also changed how
   JS callback options (`beforeSend`, `beforeBreadcrumb`, etc.) are stripped before
   native SDK init: the explicit deny-list destructure was replaced by
   `withoutFunctionValues` (strips any function-valued key) at `wrapper.js:26-37`;
   the effective behaviour is unchanged but items 10–11 below update their line refs.
   No new default-on native options.
   8.31 added `applicationKey` / `moduleMetadata` for Expo third-party error
   filtering — no-op without the Expo plugin; no pin needed. `sendDefaultPii` was
   un-deprecated (our explicit `false` pin in `src/sentryInit.ts` stays valid and
   required). Note: in 8.37.0, `sendDefaultPii` was moved from `Options` to
   `BaseReactNativeOptions` via `Omit<Options, '...sendDefaultPii...'>` and re-added
   in `BaseReactNativeOptions` — it still exists on `ReactNativeOptions` and our pin
   still passes `tsc`. No new default-on native options.
   8.32 added `enableJsHangTracking` (experimental, iOS only, default `false`);
   the JS SDK reads it in `integrations/default.js` to decide whether to push
   `jsHangTrackingIntegration` — the native hang event assembles on the sentry-cocoa
   side and skips `beforeSend`. Pinned to `false` in `src/sentryInit.ts` (see step 6
   note). `wrapper.js` line 158 also strips it and `jsHangTimeoutInterval` from the
   options forwarded to the native init call. No other default-on native options.
   Reviewed with no new default-on native options or data-collection changes:
   8.33, 8.34.
   8.35 added `_experiments.enableWatchdogTerminationsV2` (iOS, experimental,
   opt-in, default not set/false): no pin needed. Added `enableUserInteractionBreadcrumbs`
   (Android, default-on control to disable existing native user interaction breadcrumbs):
   Android always captured these; this only adds a way to turn them off. No new
   data collection. Added `enableAnrFingerprinting` (Android, default `true` since
   sentry-android 8.35): grouping behaviour change, not data collection.
   8.36 no new default-on native options or data-collection changes.
   8.37 added `metricKitHangReportingMode` (iOS, requires `enableMetricKit: true`
   which we don't set): no impact. Added `attachJsHangFlamegraph` (requires
   `enableJsHangTracking: true` which we pin to `false`): no impact; it is
   stripped at `wrapper.js:158` together with `enableJsHangTracking`. The trace
   sync fix (7107) auto-syncs JS trace ID to native SDKs before first navigation —
   `src/sentryInit.ts` sets no `tracesSampleRate`, so tracing is off and no spans
   are sent; at most native events now share the JS propagation trace ID (a random
   correlation ID, not user data). No pin needed.
   Edit this line for clean versions; add an entry only when a version changes
   a pin, an anchor, or a behaviour.

The next three items are the payload-boundary triggers from #746. They apply to
any `@sentry/react-native` bump and to any sentry-cocoa bump underneath it
(sentry-cocoa moves when `sentry_cocoa_version` in `RNSentry.podspec` moves).
Each rests on undocumented internals of the installed package, so re-verify by
reading the files named, not the release notes. Line numbers are 8.37.0 /
sentry-cocoa 9.36.0.

10. **`enableNetworkBreadcrumbs` still reaches native.** The option is an
    iOS-only sentry-cocoa one. It has had a React Native typing since 8.28
    (item 9), but that typing is cosmetic -- it is declared optional and
    nothing in the type system applies it. It works because `initNativeSdk`
    (`node_modules/@sentry/react-native/dist/js/wrapper.js`) forwards options
    to native through two filters (since 8.30): `withoutFunctionValues`
    (`wrapper.js:26`) strips every function-typed key (`beforeSend`,
    `beforeBreadcrumb`, etc.), and an explicit destructure at `wrapper.js:158`
    strips `integrations`, `ignoreErrors`, `logsOrigin`, `profilingOptions`,
    `androidProfilingOptions`, `enableJsHangTracking`, `jsHangTimeoutInterval`,
    `attachJsHangFlamegraph` (added in 8.37).
    `enableNetworkBreadcrumbs: false` is a boolean and passes through both
    filters. If it is added to the destructure at line 158, or if
    `withoutFunctionValues` is changed to strip non-function
    values, the flag stops applying silently. On the cocoa side the dictionary
    is parsed by `RNSentryInternal.options(fromDictionary:)`
    (`node_modules/@sentry/react-native/ios/Swift/RNSentryInternal.swift:52`, called
    from `ios/RNSentryStart.m:78`), so confirm the key still exists as an
    `Options` property -- `@property (nonatomic) BOOL enableNetworkBreadcrumbs;`
    in `Headers/Sentry-Swift.h:560` of the staged
    `Sentry.xcframework/<slice>/Sentry.framework` -- and that the bare key
    string is still in the binary:
    `strings -a Sentry | grep -x enableNetworkBreadcrumbs`. Cocoa's documented
    default is `true`, so a regression here puts request URLs back into native
    crash reports. One direction is now checked for you: since #877 the init
    literal is typed as a plain `ReactNativeOptions`, so an upstream removal of
    `enableNetworkBreadcrumbs?` from `options.d.ts:260` fails `tsc --noEmit` as
    an excess property on `src/sentryInit.ts` -- a build break, not a silent
    no-op. Android's sibling option `enableNetworkEventBreadcrumbs`
    (`options.d.ts:273`) records connectivity-state crumbs with no request
    URLs, so it is deliberately left at its default and not pinned.
11. **`wrapper.js` still strips `beforeSend` / `beforeBreadcrumb` from the
    native options** (via `withoutFunctionValues` at `wrapper.js:26`,
    applied at `wrapper.js:160`). This is why item 10 matters: native crash
    reports are assembled by sentry-cocoa with no JS boundary in the path, so
    `scrubEvent` / `filterBreadcrumb` (`src/services/telemetryScrub.ts`) never
    run on them. If a future version forwards the hooks to native, re-read what
    the native side does with them before relaxing anything.
    Native app-hang events (`enableAppHangTracking`, iOS, `@default true` in
    `options.d.ts`) take the same path and are **accepted on the same grounds
    as native crash reports**: hang reports stay on, the option is deliberately
    not pinned, and item 10's `enableNetworkBreadcrumbs: false` is the control.
    Re-confirm the default on each bump, and revisit if it starts carrying
    new payload.
12. **Native breadcrumbs are still merged before `beforeSend`.**
    `node_modules/@sentry/react-native/dist/js/integrations/devicecontext.js`
    merges the native breadcrumb buffer inside a `processEvent` event processor
    (declared at line 13, defined at line 16): `deduplicateNativeHttpBreadcrumbs`
    removes native HTTP crumbs that duplicate JS XHR/fetch crumbs, then `concat`,
    sort by timestamp, `slice(-maxBreadcrumbs)` (lines 70-75). Event processors run
    before `beforeSend` and after `beforeBreadcrumb`, which is the entire reason
    `scrubEvent` re-filters breadcrumbs. If this moves out of `processEvent` (or
    starts running after `beforeSend`), the re-filter no longer covers native
    crumbs and `maxBreadcrumbs: 100` no longer bounds them.
13. **Android native SDK (sentry-java) data-collection changes.** The
    `@sentry/react-native` bump also moves `sentryAndroidVersion` (record it in
    the version table). Android hard-crash reports are assembled by
    sentry-android with no JS boundary in the path, so read the sentry-java
    changelog between the old and new version for data-collection changes.
    **Named tripwire:** sentry-java 8.59.0 deprecated `sendDefaultPii` in favour
    of `dataCollection`, with removal announced for 9.0. When a bump crosses
    sentry-java 9.0, our `sendDefaultPii: false` pin stops reaching Android with
    no type error and no guard firing; replace it with the equivalent
    `dataCollection` setting in the same PR.

---

## op-sqlite

`@op-engineering/op-sqlite` stays CocoaPods-integrated. Its 18.x `Package.swift`
is inert under CocoaPods (the podspec has no SPM references), and it swaps
`OpenSSL-Universal` for a different OpenSSL distribution on the SQLCipher path,
which upstream itself marks as untested. Any future SPM migration of this pod
needs its own crypto-provider review before it ships the database layer under
all E2EE storage.

---

## Firebase

### Delivery mechanism

`@react-native-firebase/app` ships `firebase_spm.rb`, which `RNFBApp.podspec` and
`RNFBMessaging.podspec` require. On React Native ≥ 0.75 with `$RNFirebaseDisableSPM`
unset, `firebase_dependency` calls RN's `spm_dependency` instead of `s.dependency`:

1. RN's `scripts/cocoapods/spm.rb` writes an `XCRemoteSwiftPackageReference` for
   `https://github.com/firebase/firebase-ios-sdk.git` into **`Pods.xcodeproj`** with
   product dependencies FirebaseCore + FirebaseInstallations (RNFBApp) and
   FirebaseMessaging (RNFBMessaging). It deletes and re-adds every package reference
   on each `pod install`; the `[SPM] ...` log lines print in every mode. Because
   `Pods.xcodeproj` sets `SYMROOT` (legacy build locations), it can no longer be built
   with `xcodebuild -project` once it carries a package reference — build pod targets
   through the workspace and their generated schemes.
2. RNFB's `post_integrate` wrapper writes into the **app project**
   (`ios/OrbitalMobile.xcodeproj`): one package reference to the same URL, a
   `FirebaseCore` product dependency + Frameworks build file on the OrbitalMobile
   target (so `AppDelegate.swift`'s `import FirebaseCore` links), two `[RNFB]` shell
   phases (embed SPM dynamic frameworks; remove duplicate binary-xcframework
   `.signature` files at Archive), and `CLANG/SWIFT_ENABLE_EXPLICIT_MODULES = NO` +
   `SWIFT_INCLUDE_PATHS` on the app target. Every write is an upsert keyed on URL,
   product name or phase name, so once committed, `pod install` is a no-op on the
   pbxproj — CI's tree-clean diffs are the cross-machine determinism check.
3. Xcode resolves the package graph (13 repositories, 1.2 GB in the clone dir, 437 MB as a CI cache entry:
   841 MB of `binaryTarget` zips it downloads for every artifact in the graph even
   though Messaging builds none of them — grpc-binary alone is 609 MB — plus a 251 MB
   firebase-ios-sdk mirror) and writes
   `ios/OrbitalMobile.xcworkspace/xcshareddata/swiftpm/Package.resolved`.

SPM requires `use_frameworks! :linkage => :dynamic` (firebase-ios-sdk products are
automatic-linkage libraries; RNFB hard-fails on static). The whole pod graph is
therefore dynamic frameworks: 96 pods; a Debug simulator build embeds 96 `.framework`s
(2 before) and grew 80 → 101 MB; FirebaseCore is compiled into RNFBApp, RNFBMessaging
and the app binary separately (RNFB's documented RN ≥ 0.75 default). Firebase/Google
privacy manifests now ship as SPM resource bundles at the app root
(`Firebase_FirebaseCore.bundle/PrivacyInfo.xcprivacy` etc.; 14 observed in the Debug
build) instead of CocoaPods resource bundles.

`OrbitalSignal.podspec` is regenerated byte-for-byte by ubrn on every Rust build
(`ubrn.config.yaml` has no `noOverwrite`): OrbitalSignal's linkage settings have exactly
one legal home, the `missing_links` block in `ios/Podfile` — never the podspec.

### Version record

| What | Value | Where it lives |
|---|---|---|
| `@react-native-firebase/app`, `/messaging` | 26.4.2 | `package.json` / `package-lock.json`; `RNFBApp (26.4.2)` in `ios/Podfile.lock` |
| Firebase iOS SDK | 12.19.3 | **Enforced:** `exactVersion` on the firebase-ios-sdk `XCRemoteSwiftPackageReference` in `ios/OrbitalMobile.xcodeproj/project.pbxproj`, checked by `scripts/verify-firebase-spm.rb` against `sdkVersions.ios.firebase` in the installed RNFB package on every `pod install`; resolved into `Package.resolved` (same script + ci.yml gate) |
| firebase-ios-sdk revision | `42cf1417c51c…` (tag 12.19.3) | `Package.resolved` `state.revision`; recorded here so a same-version revision swap is a visible two-file diff. Re-record at every bump. |
| Package URL (supply-chain anchor) | `https://github.com/firebase/firebase-ios-sdk.git` | **Literal** `ORBITAL_FIREBASE_SPM_URL` in `ios/Podfile` (mirrored by the `rnfb-spm-dynamic` invariant); guard 1 requires the installed RNFB's `firebaseSpmUrl` to equal it, the verifier requires the pbxproj reference and the pin `location` to equal it |
| Transitive packages (12) | see `Package.resolved` | each pinned by version **and** commit revision; the verifier requires every `location` to be a `github.com` repo under the firebase / google / googleads orgs (the only orgs the graph uses; grpc-binary and abseil live under google/) |
| Local clone cache | `~/Library/Caches/orbital-spm` (CI + build machine via `-clonedSourcePackagesDirPath`); Xcode GUI uses DerivedData/SourcePackages | CI cache key `spm-<os>-<hash of Package.resolved>` |

RNFB creates the package reference with `upToNextMajorVersion` (floating within 12.x —
the probe resolved 12.19.2 against RNFB's declared 12.18.0). The committed reference is
hand-set to `exactVersion`; RNFB never rewrites an existing reference. `Pods.xcodeproj`
keeps RN's floating requirement; Xcode intersects the two, so the workspace resolves the
exact version (verified). Firebase was already exact-pinned under CocoaPods
(`Firebase/CoreOnly (= 12.18.0)` in the old lock, from RNFB's podspec), so this changes
where the pin lives, not who moves it: Firebase moves when `@react-native-firebase` moves.
Dependabot's `swift` ecosystem can read `Package.resolved`; a Dependabot-authored Firebase
bump would fail the verifier (pbxproj exactVersion ≠ RNFB's declared version) by design —
the RNFB bump procedure below is the only path.

### Provenance policy

Same accept-and-name posture as Sentry. `Package.resolved` records the commit revision of
every package, so a resolved build is reproducible to the commit, which is stronger than a
CocoaPods spec checksum. Clones come from github.com over HTTPS; binary artifacts come from
`dl.google.com` URLs declared in the upstream `Package.swift` with SPM-verified checksums.
Under `-disableAutomaticPackageResolution` nothing re-derives a revision from its tag; the
recorded revision is trusted by diff (and by the row above). CI's `actions/cache` copy of
the clone dir is restored unverified and is never on the release path; all shipped
binaries are built on Alex's Mac mini from its own clone cache.
**Re-verify:** `rm -rf ~/Library/Caches/orbital-spm`, delete `Package.resolved`, re-run the
bootstrap resolve (below) and confirm the file is byte-identical to the committed one.

### Guards

| Guard | Where it runs | What it checks |
|---|---|---|
| Issue #769 `post_install` (guard 1) in `ios/Podfile` | Every machine, every `pod install` | `RNFirebaseSPM.active?`; installed RNFB's package URL equals the Podfile literal; no Firebase/Google pod in the resolved spec set |
| `scripts/verify-firebase-spm.rb` from `post_integrate` (guard 2) | Every machine, every `pod install` (next-run tripwire); harness `scripts/test-verify-firebase-spm.sh` on every PR | Exactly one Swift package reference in the app project, canonical URL, `exactVersion == RNFirebaseSPM.version`; FirebaseCore product dependency on OrbitalMobile; `Package.resolved` exists, firebase-ios-sdk pin = expected version/URL, every pin on an allow-listed github.com org with a revision |
| `Assert Firebase resolves via SPM` + pbxproj diff | `ci.yml` | ≥ 2 SPM log lines (measured 6), no CocoaPods-branch line; `pod install` was a no-op on the committed pbxproj |
| `Assert Package.resolved satisfies the Firebase requirement` | `ci.yml` | `xcodebuild -resolvePackageDependencies -disableAutomaticPackageResolution` exits 0 (fails with 74 on a pin outside the requirement) and leaves `Package.resolved` unchanged |
| Tree-clean diffs | `build.yml` | pbxproj + Podfile.lock byte-identical after a bare `pod install` on a second machine (Xcode 26.x) |
| `rnfb-spm-dynamic`, `ios-cache-parity` in `scripts/check-security-invariants.mjs` | `security.yml` | No `$RNFirebaseDisableSPM`; `use_frameworks! :linkage => :dynamic`; the URL literal; the three cache steps' `path`, `key` and `restore-keys` identical across workflows |

### Bootstrap (first install on a tree with no package reference — only ever needed once, or after deliberately reverting the pbxproj)

RNFB writes the app-project reference only after `post_integrate` returns, so the
verifier cannot pass on that first run. `ORBITAL_SPM_BOOTSTRAP=1 pod install` downgrades
exactly two checks (reference missing, `Package.resolved` missing) to warnings; then hand-set
`exactVersion`, run `xcodebuild -resolvePackageDependencies -workspace OrbitalMobile.xcworkspace
-scheme OrbitalMobile -clonedSourcePackagesDirPath ~/Library/Caches/orbital-spm` (no
`-disableAutomaticPackageResolution` — that flag never writes the file), then two plain
`pod install` runs that must be no-ops. Never set the variable in CI or a shell profile.

### RNFB bump procedure (every `@react-native-firebase/*` bump; Dependabot PRs fail the verifier by design)

1. `npm install` the new versions; read `sdkVersions.ios.firebase` in the new package.
2. Edit the `exactVersion` in `ios/OrbitalMobile.xcodeproj/project.pbxproj` to that value.
3. From the **main checkout**: `cd ios && pod install` (verifier fails on the stale `Package.resolved` — expected), then the resolve command from Bootstrap (without the disable flag), then `pod install` again (now clean).
4. Confirm `firebase_spm.rb` still defines `RNFirebaseSPM` (`.active?`, `.version`, `.url`) and still prints `Using SPM for Firebase dependency resolution`; confirm the `[RNFB]` phase names are unchanged (`git diff` on the pbxproj shows any rename); confirm `RNFIREBASE_SPM_SIGNATURE_FIX_ARTIFACT_NAMES` did not grow (see Accepted risks). Since RNFB 26.4.1, `rnfirebase_cocoapods_requirement` makes the CocoaPods fallback request `~> <major>.<minor>.0` for the shipped default version rather than an exact pin. That branch is reachable only through `$RNFirebaseDisableSPM`, and the `Using SPM` count in `ci.yml` is the control.
5. Commit `package.json`, `package-lock.json`, `Podfile.lock`, `project.pbxproj`, `Package.resolved`, the harness fixtures, and this table (version + revision rows) together.
6. Watch the first `build.yml` run on main; re-run the #637 push cases on TestFlight for a major bump; re-check the privacy-manifest and `.signature` items below at the next Archive.

### Accepted risks

- **Dynamic linkage everywhere.** 96 embedded frameworks (Debug simulator; 101 MB vs 80 MB). Release-on-device cold-launch time and IPA size are measured against a main baseline at the merge gate with an agreed budget (see the plan / PR). Dylib interposition on jailbroken devices is easier than with a monolithic static binary; the bundle signature still covers every framework.
- **Per-framework private FirebaseCore copies** (RNFBApp, RNFBMessaging, app). RNFB documents this as its supported configuration; the observable symptom would be `Class FIRApp is implemented in both ...` in the device log plus push-token/registration failures — covered by the #637 device gate.
- **RN 0.82.1 podspec gaps** patched in the Podfile (`missing_links` table) until #311 lands RN ≥ 0.83.
- **`[RNFB] Remove duplicate ... signature files` phase** runs `rm -f` on nine binary-xcframework `.signature` names at every build. Messaging links none of those binaries, but Xcode downloads all of them at resolution; whether any is staged into `CONFIGURATION_BUILD_DIR` at Archive is a merge-gate measurement (recorded in the PR), not an assumption. If Analytics, Firestore or any product with a binaryTarget dependency is ever added, this phase becomes an SDK-signature removal on the release path and must be re-evaluated.
- **Privacy manifests** now travel as SPM resource bundles; their presence in the Release archive is a merge-gate check, not an assumption (see the plan's gate list).
- **SPM network dependency:** every fresh clone (new machine, CI cache miss, `rm -rf` of the clone cache) fetches 1.2 GB from github.com and dl.google.com. CocoaPods already required github.com for pod sources; the delta is size, not a new origin.
- **Floating requirement in Pods.xcodeproj** is untracked (gitignored) and re-created each install; it cannot widen the resolved version past the app project's exact pin, and `-disableAutomaticPackageResolution` in both workflows fails loudly if anything tries.

---

## orbital-media-export (first-party, #878)

`packages/orbital-media-export` is a **first-party pod built from source in this
repository** — there is no prebuilt binary, no upstream, and nothing for Dependabot to
move. It reaches the iOS build the same way `OrbitalMediaTranscoder` does: a `file:`
dependency in the root `package.json`, a `react-native.config.js` so RN autolinking finds
it, and `OrbitalMediaExport.podspec` with `install_modules_dependencies(s)` for
React-Core / ReactCommon / the generated codegen spec target.

| Item | Value |
|---|---|
| Pod | `OrbitalMediaExport` 0.0.1 (`:path` → `../node_modules/orbital-media-export`) |
| Source | `packages/orbital-media-export/ios/OrbitalMediaExport.{h,mm}` |
| System frameworks | `Photos`, `UIKit`, `UniformTypeIdentifiers` |
| Codegen | `OrbitalMediaExportSpec` → protocol `NativeOrbitalMediaExportSpec`, base `NativeOrbitalMediaExportSpecBase`, JSI `NativeOrbitalMediaExportSpecJSI` |
| Deployment target | inherited `min_ios_version_supported` (15.1); every Photos/UTType/picker API used is iOS 15-or-earlier |

### No privacy manifest

The pod ships **no `PrivacyInfo.xcprivacy`**, and the app's
`ios/OrbitalMobile/PrivacyInfo.xcprivacy` is unchanged, because the module calls **zero
required-reason APIs**: no `-attributesOfItemAtPath:`, `NSFileSize`,
`NSFileCreationDate`/`NSFileModificationDate`, `getattrlist`, `statfs`/`statvfs`,
`NSFileSystemFreeSize`, `volumeAvailableCapacity`, `NSUserDefaults`, or
`stat`/`fstat`/`lstat`. File size, existence and free-space checks stay in JS (RNFS, which
already carries those declarations). Existence is detected instead by `clonefile(2)` /
`link(2)` returning `ENOENT`.

That is a property of the source, so it is pinned rather than remembered:
`media-export-native-pins` in `scripts/check-security-invariants.mjs` reads the `.mm` as a
named file (a missing file is a violation) and fails on any of those API names, on
`shouldMoveFile`, on `PHAccessLevelReadWrite` and on the deprecated
`-requestAuthorization:` / `-authorizationStatus` overloads. **If that rule is ever
relaxed, this row of the privacy manifest has to be re-derived before the next Archive.**

`Info.plist` gains `NSPhotoLibraryAddUsageDescription` (add-only access). Without it the
first `requestAuthorizationForAccessLevel:` call does not prompt — it crashes — which is
why `ios-photo-add-usage` pins the key and its non-empty string.

### Guards

| Guard | Where it runs | What it checks |
|---|---|---|
| `Compile OrbitalMediaExport (iOS)` | `ci.yml`, its own job (not the 40-minute lint job, per #769) | `xcodebuild -scheme OrbitalMediaExport` through the workspace on every PR touching the podspec, `ios/**`, `src/Native*.ts`, `package.json`/lock or `ios/**` of the app |
| `media-export-native-pins`, `ios-photo-add-usage` | `security.yml` | add-only access, `asCopy:YES`, no `shouldMoveFile`, no required-reason API, the usage string |
| `Podfile.lock` consistency + tree-clean diffs | `ci.yml` (`lint-typecheck-test`), `build.yml` | unchanged — this job deliberately does not duplicate them |

### Pod install procedure

`pod install` for this pod runs **from the main checkout only**. A `pod install` inside a
`.claude/worktrees/` checkout rewrites the `ReactCodegen` spec checksum against the
worktree's own generated artefacts and poisons `ios/Podfile.lock` for every other
checkout; the recovery is to restore main's hash. So: merge/stage the package, then from
`/Orbital-Mobile` run `npm install && cd ios && pod install`, and commit the resulting
`Podfile.lock` (one new `OrbitalMediaExport (0.0.1)` entry plus its `SPEC CHECKSUM`) with
the package itself.
