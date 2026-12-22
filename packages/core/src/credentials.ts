/**
 * Credential formats two scanners share: learning redaction (@lgtmoose/learnings), which replaces
 * whatever looks like one, and the credential detector (@lgtmoose/pipeline), which finds
 * candidates with these and then checks each more strictly. So what the detector flags in these
 * formats, redaction replaces too. Regular expression sources: each user compiles its own.
 */

/** The first line of a PEM private key. */
export const PRIVATE_KEY_HEADER = "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----";

/** Access tokens with an issuer's prefix, loosely: any length an issuer might use. */
export const ACCESS_TOKEN = `\\b(?:${[
  // GitHub's newer installation token, `ghs_<app id>_<JWT>`. The JWT's second and third parts are
  // optional, so one cut off in a long text still matches up to the cut.
  "ghs_[0-9]+_eyJ[A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+){0,2}",
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{20,}",
  "glpat-[A-Za-z0-9_-]{20,}",
  "xox[abposr]-[A-Za-z0-9-]{10,}",
  "sk-ant-[A-Za-z0-9_-]{20,}",
  "sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}",
  "AIza[0-9A-Za-z_-]{35}",
  "(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}",
  "npm_[A-Za-z0-9]{30,}",
].join("|")})`;

/** AWS IDs: access keys (AKIA, ASIA), and groups, users and roles. */
export const AWS_ID = "\\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[A-Z0-9]{16}\\b";
