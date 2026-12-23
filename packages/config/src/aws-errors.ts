/**
 * Reading AWS SDK errors, and the messages people see for them. Placed in `@lgtmoose/config` so
 * the CLI, `@lgtmoose/person-credentials` and `@lgtmoose/verify-environments` share one
 * definition without adding workspace dependency edges. It imports no AWS SDK. AWS error messages
 * never contain secret values.
 */

export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

/**
 * Secrets Manager refuses most calls on a secret scheduled for deletion with this error. To a
 * reader it means the secret is gone; a writer has to restore it first.
 */
export function isScheduledForDeletion(error: unknown): boolean {
  return (
    errorName(error) === "InvalidRequestException" &&
    error instanceof Error &&
    /(scheduled|marked) for deletion/i.test(error.message)
  );
}

/**
 * Errors where AWS refused the request outright, so it can't have been applied. Anything
 * else (timeouts, throttling, server errors, dropped connections) might have been.
 */
export const DEFINITE_CLIENT_ERRORS = new Set([
  "AccessDeniedException",
  "InvalidParameterException",
  "InvalidRequestException",
  "ValidationException",
  "LimitExceededException",
  "ResourceNotFoundException",
  "MalformedPolicyDocumentException",
  "EncryptionFailure",
]);

/** The AWS SDK's names for "no usable credentials". */
const CREDENTIAL_ERRORS = new Set([
  "CredentialsProviderError",
  "ExpiredToken",
  "ExpiredTokenException",
  "TokenRefreshRequired",
]);

/**
 * What a message adds when AWS found no usable credentials: the CLI's, which a person signed in
 * to AWS can act on. The dashboard passes its own (`awsVerifyEnvStore`'s `credentialsHint`).
 */
export const CLI_CREDENTIALS_HINT =
  "Sign in to AWS first (for example `aws sso login`), then try again.";

/** Wraps an AWS SDK error with the service, region and resource. */
export function awsError(
  service: string,
  region: string,
  what: string,
  error: unknown,
  credentialsHint: string = CLI_CREDENTIALS_HINT,
): Error {
  return new Error(
    `AWS ${service} (${region}) failed on ${what}: ${awsMessage(error, credentialsHint)}`,
    { cause: error },
  );
}

/**
 * An AWS SDK error's message as one sentence, with `credentialsHint` after it when AWS found no
 * usable credentials. An empty hint adds nothing.
 */
export function awsMessage(error: unknown, credentialsHint: string = CLI_CREDENTIALS_HINT): string {
  const hint =
    CREDENTIAL_ERRORS.has(errorName(error) ?? "") && credentialsHint !== ""
      ? ` ${credentialsHint}`
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return `${message.replace(/\.$/, "")}.${hint}`;
}

/** `awsMessage` without its final full stop, for putting in parentheses. */
export function awsReason(error: unknown, credentialsHint: string = CLI_CREDENTIALS_HINT): string {
  return awsMessage(error, credentialsHint).replace(/\.$/, "");
}
