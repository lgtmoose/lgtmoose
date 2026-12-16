import { VERIFY_ENVIRONMENT_LIMITS, VERIFY_VARIABLE_NAME } from "@lgtmoose/config";

/**
 * Why an environment's variables can't be stored, or `undefined` when they can: none given, a
 * name that isn't letters, digits and underscores (not starting with a digit), more than
 * `VERIFY_ENVIRONMENT_LIMITS.variables`, or more than `VERIFY_ENVIRONMENT_LIMITS.bytes` as stored.
 * Checked in that order, so the first problem is the one named. Never names a value, or a name,
 * which may be a value typed in the wrong place.
 */
export function checkVerifyVariables(
  variables: Readonly<Record<string, string>>,
): string | undefined {
  const names = Object.keys(variables);
  if (names.length === 0) return "No variables given.";
  if (!names.every((name) => VERIFY_VARIABLE_NAME.test(name))) {
    return "A variable's name is letters, digits and underscores, not starting with a digit.";
  }
  if (names.length > VERIFY_ENVIRONMENT_LIMITS.variables) {
    return `An environment holds at most ${VERIFY_ENVIRONMENT_LIMITS.variables} variables.`;
  }
  if (Buffer.byteLength(JSON.stringify(variables)) > VERIFY_ENVIRONMENT_LIMITS.bytes) {
    return `The values take more than ${VERIFY_ENVIRONMENT_LIMITS.bytes / 1024} KB.`;
  }
  return undefined;
}
