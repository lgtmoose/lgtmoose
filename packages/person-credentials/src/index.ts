/**
 * @lgtmoose/person-credentials: PR authors' own Claude tokens (NIC-1230). Storing, removing and
 * describing one person's token, in Secrets Manager or the docker compose secrets directory,
 * with the token's checks and the vendor-terms warning. The CLI (`lgtmoose auth claude --mine`)
 * and the dashboard (NIC-1231) both use it. Nothing here reads a token back: only the credential
 * broker does, to hand it to a review.
 */
export {
  PERSON_RECOVERY_DAYS,
  personCredentialTags,
  personSecretFile,
  secretsDirPersonStore,
  secretsManagerPersonStore,
  type PersonCredentialInfo,
  type PersonCredentialStore,
  type PersonSecretsSender,
  type RemoveOutcome,
  type StoreOutcome,
} from "./store.js";
export { PersonTokenError, checkPersonToken, normalizePersonToken } from "./token.js";
export {
  PLAN_CREDENTIAL_HEADER,
  claudeOauthTermsAdvice,
  personalTokenAdvice,
  personalTokenWarning,
} from "./terms.js";
