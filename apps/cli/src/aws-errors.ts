import { errorText } from "./errors.js";
export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

/** Secrets Manager's message for a secret that's scheduled for deletion. */
const SCHEDULED_FOR_DELETION = /(scheduled|marked) for deletion/i;

/**
 * Secrets Manager refuses most calls on a secret scheduled for deletion with this error. To a
 * reader it means the secret is gone; a writer has to restore it first.
 */
export function isScheduledForDeletion(error: unknown): boolean {
  return (
    errorName(error) === "InvalidRequestException" &&
    error instanceof Error &&
    SCHEDULED_FOR_DELETION.test(error.message)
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
 * Wraps an AWS SDK error with the service, region and resource, and a sign-in hint when the
 * credentials are missing or expired. AWS error messages never contain secret values.
 */
export function awsError(service: string, region: string, what: string, error: unknown): Error {
  return new Error(`AWS ${service} (${region}) failed on ${what}: ${awsMessage(error)}`, {
    cause: error,
  });
}

/** An AWS SDK error's message as one sentence, with the sign-in hint when it applies. */
export function awsMessage(error: unknown): string {
  const hint = CREDENTIAL_ERRORS.has(errorName(error) ?? "")
    ? " Sign in to AWS first (for example `aws sso login`), then try again."
    : "";
  return `${errorText(error)}.${hint}`;
}

/** `awsMessage` without its final full stop, for putting in parentheses. */
export function awsReason(error: unknown): string {
  return awsMessage(error).replace(/\.$/, "");
}
