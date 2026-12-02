/**
 * @lgtmoose/person-credentials: PR authors' own Claude tokens (NIC-1230). Storing, removing and
 * describing one person's token, in Secrets Manager or the docker compose secrets directory,
 * with the token's checks and the vendor-terms warning. The CLI (`lgtmoose auth claude --mine`)
 * and the dashboard (NIC-1231) both use it. Nothing here reads a token back: only the credential
 * broker does, to hand it to a review.
 */
export {
  COMPOSE_RUNNER_UID,
  personCredentialTags,
  personSecretFile,
  secretsDirPersonStore,
  boundedSender,
  OldTokenMayBeLiveError,
  PersonSecretsTimeoutError,
  PersonStoreNoTimeError,
  PersonTokenStateUnknownError,
  secretsManagerPersonStore,
  type PersonCredentialInfo,
  type PersonCredentialStore,
  type ChangeOptions,
  type PersonSecretsSender,
  type PersonStoreWarn,
  type SecretsDirOptions,
  type RemoveOutcome,
  type StoreOutcome,
} from "./store.js";
export { PersonTokenError, checkPersonToken, normalizePersonToken } from "./token.js";
// Kept in @lgtmoose/config, beside the other person constants, so the CDK needs only that.
export { PERSON_RECOVERY_DAYS } from "@lgtmoose/config";
export { personalTokenAdvice, personalTokenWarning } from "./terms.js";
