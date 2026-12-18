/**
 * @lgtmoose/verify-environments/testing: builders for a test's fake store, kept off the package's
 * main entry point so production code that uses one stands out at the import. Each builds a store
 * that writes only through the caller's own `put`, which `putVerifyVariable` or
 * `putVerifyEnvironment` calls after its checks; a `put` that writes to SSM, Secrets Manager or
 * disk itself can be called directly and skips them, so never use these for a real store.
 */
export { verifyEnvStoreOf, type VerifyEnvStoreParts } from "./env-store.js";
export {
  verifySecretStoreOf,
  verifySettingStoreOf,
  type VerifySecretStoreParts,
  type VerifySettingStoreParts,
} from "./variable-store.js";
