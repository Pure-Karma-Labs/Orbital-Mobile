declare module 'react-native-config' {
  export interface NativeConfig {
    SENTRY_DSN?: string;
    API_URL?: string;
    /**
     * `__DEV__`-only overrides for the local thread prune (#923 §7d). Release
     * builds ignore both — see `src/config/pruneMode.ts`, where `__DEV__` is
     * the only test in each constant's expression. Declared here so a typo in
     * the key name is a compile error rather than a silently absent override.
     */
    PRUNE_MODE?: string;
    PRUNE_QUARANTINE_AGE_MS?: string;
  }
  const Config: NativeConfig;
  export default Config;
}
