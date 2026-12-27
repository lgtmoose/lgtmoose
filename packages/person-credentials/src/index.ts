/**
 * @lgtmoose/person-credentials: PR authors' own credentials, one per personal provider
 * (NIC-1230). Storing, removing and describing one person's credential, in Secrets Manager or the
 * docker compose secrets directory, with each auth method's checks and the vendor-terms warning.
 * The CLI (`lgtmoose auth <harness> --mine`) and the dashboard (NIC-1231) both use it. Nothing
 * here reads a credential back: only the credential broker does, to hand it to a review.
 */
export {
  COMPOSE_RUNNER_UID,
  personCredentialName,
  personCredentialNames,
  personCredentialTags,
  personSecretFile,
  secretsDirPersonStore,
  boundedSender,
  OldTokenMayBeLiveError,
  PersonSecretsTimeoutError,
  PersonAddUnconfirmedError,
  PersonStoreNoTimeError,
  PersonLegacyNotRemovedError,
  PersonTokenStateUnknownError,
  secretsManagerPersonStore,
  type PersonCredentialInfo,
  type PersonCredentialStore,
  type PersonAccountStore,
  type StoreOptions,
  type StoreResult,
  type RemoveOptions,
  type ChangeOptions,
  type PersonSecretsSender,
  type PersonStoreWarn,
  type SecretsDirOptions,
  type RemoveOutcome,
  type StoreOutcome,
  type SecretsManagerPersonStore,
} from "./store.js";
export {
  MAX_ACCOUNT_NAME,
  PersonAccountError,
  accountLabel,
  accountNumber,
  accountsFull,
  canAddAccount,
  checkAccountName,
  findAccounts,
  nextFreeAt,
  sortAccounts,
  type AccountRefusal,
  type AccountsOverview,
  type PersonAccount,
  type RemovedAccount,
  type ReorderResult,
} from "./accounts.js";
export {
  migratePersonSecretFiles,
  migratePersonSecrets,
  type MigrateReport,
  type MigrateSender,
} from "./migrate.js";
export {
  CLOUD_PERSON_AUTH_REFUSAL,
  PERSONAL_AUTH,
  CloudAuthDisallowedError,
  PersonTokenError,
  assertPersonCredentialsAllowed,
  checkPersonCredential,
  checkPersonToken,
  normalizePersonCredential,
  normalizePersonToken,
  personTokenFingerprint,
  type PersonAuthCheckOptions,
  type PersonCredential,
} from "./token.js";
// Kept in @lgtmoose/config, beside the other person constants, so the CDK needs only that.
export { PERSON_RECOVERY_DAYS } from "@lgtmoose/config";
export { personalTokenAdvice, personalTokenWarning, type RemoveTarget } from "./terms.js";
