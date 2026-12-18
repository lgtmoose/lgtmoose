/**
 * @lgtmoose/verify-environments: verify runs' named environments (NIC-1319). The `.env` parser,
 * the limits on what one environment holds, and the stores that keep them in Secrets Manager or
 * the docker compose secrets directory. The CLI (`lgtmoose verify env`) uses it. Nothing here
 * reads a stored value back, prints one or logs one: only the verify runner reads them.
 * Settings and secret variables (NIC-1910) are stored one at a time beside an environment's own
 * secret; settings are public values, listed with their values.
 */
export { DotEnvError, parseDotEnv } from "./dotenv.js";
export { CLI_CREDENTIALS_HINT, isScheduledForDeletion } from "./aws-errors.js";
export {
  VERIFY_RECOVERY_DAYS,
  awsVerifyEnvStore,
  keysTag,
  loginNamesOf,
  secretsDirVerifyEnvStore,
  verifyEnvironmentTags,
  verifyEnvStoreOf,
  type AwsVerifyEnvStoreOptions,
  type StoredVerifyEnvironment,
  type VerifyEnvStore,
  type VerifyEnvStoreParts,
  type VerifyRemoveResult,
  type VerifySecretsSender,
} from "./env-store.js";
export { checkVerifyVariables } from "./variables.js";
export {
  awsVerifySecretStore,
  awsVerifySettingStore,
  secretsDirVerifySecretStore,
  settingsDirVerifySettingStore,
  verifySecretStoreOf,
  verifySecretVariableTags,
  verifySettingStoreOf,
  type StoredVerifySecret,
  type StoredVerifySetting,
  type VerifySecretStore,
  type VerifySecretStoreParts,
  type VerifySettingStore,
  type VerifySettingStoreParts,
  type VerifySettingsSender,
} from "./variable-store.js";
export {
  checkVerifyVariable,
  listVerifyEnvironments,
  putVerifyEnvironment,
  putVerifyVariable,
  type ListedVerifyEnvironment,
  type VerifyVariablePlace,
  type VerifyVariableStores,
} from "./verify-variables.js";
