/**
 * @lgtmoose/verify-environments: verify runs' named environments (NIC-1319). The `.env` parser,
 * the limits on what one environment holds, and the stores that keep them in Secrets Manager or
 * the docker compose secrets directory. The CLI (`lgtmoose verify env`) uses it. Nothing here
 * reads a stored value back, prints one or logs one: only the verify runner reads them.
 */
export { DotEnvError, parseDotEnv } from "./dotenv.js";
export {
  VERIFY_RECOVERY_DAYS,
  awsVerifyEnvStore,
  keysTag,
  secretsDirVerifyEnvStore,
  verifyEnvironmentTags,
  type StoredVerifyEnvironment,
  type VerifyEnvStore,
  type VerifyRemoveResult,
  type VerifySecretsSender,
} from "./env-store.js";
export { checkVerifyVariables } from "./variables.js";
