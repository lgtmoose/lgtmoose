import { ACCESS_TOKEN, AWS_ID, PRIVATE_KEY_HEADER, type Finding } from "@lgtmoose/core";
import { hasTextAtHead, type FileDiff } from "@lgtmoose/git";
import picomatch from "picomatch";

/**
 * The credential detector: plain code, no model. Each line the PR adds that holds a credential in
 * a well-known format gets a blocking finding in the protected `secrets` category, posted and
 * tracked like the reviewer's own.
 *
 * It names the kind of credential, never the value: nothing here returns, throws or logs a line's
 * text, and the finding has no quote and no suggestion.
 *
 * It's tuned for few false positives. Candidates come from the formats redaction uses
 * (@lgtmoose/core), and each must then have its issuer's exact shape and not look made up. Left
 * out, for the reviewer to judge: `password = "..."`, other JWTs, and keys that are often public or
 * test data (Google `AIza`, Stripe publishable and test-mode keys). Files matching the repo's
 * `secrets.allow` globs aren't scanned.
 */

/** What kind of credential a line holds. */
export type SecretKind =
  | "private_key"
  | "github_token"
  | "gitlab_token"
  | "slack_token"
  | "anthropic_key"
  | "openai_key"
  | "stripe_key"
  | "npm_token"
  | "aws_key"
  | "url_password";

/** The category of the detector's findings. Protected: see `isProtectedCategory`. */
export const SECRETS_CATEGORY = "secrets";

/**
 * At most this many findings: one per line, so a file of them can't flood the PR. `finishReview`
 * doesn't count the ones a person already closed.
 */
export const MAX_SECRET_FINDINGS = 10;

/** Lines longer than this are scanned up to it: minified files would cost for nothing. */
const MAX_LINE = 10_000;

/** The exact shape of each issuer's tokens, for a whole candidate. */
const TOKEN_SHAPES: readonly (readonly [SecretKind, RegExp])[] = [
  ["github_token", /^gh[pousr]_[A-Za-z0-9]{36,}$/],
  // An installation token since 2026, `ghs_<app id>_<JWT>`: about 520 characters, not a fixed length.
  ["github_token", /^ghs_\d+_eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}$/],
  ["github_token", /^github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/],
  ["gitlab_token", /^glpat-[A-Za-z0-9_-]{20,}$/],
  ["slack_token", /^xox[abposr]-(?:\d-)?\d{9,}-[A-Za-z0-9-]{20,}$/],
  ["anthropic_key", /^sk-ant-[a-z]+\d\d-[A-Za-z0-9_-]{80,}$/],
  // Every OpenAI key has this marker in the middle; other `sk-` text doesn't.
  ["openai_key", /^sk-[A-Za-z0-9_-]{20,200}T3BlbkFJ[A-Za-z0-9_-]{20,}$/],
  ["stripe_key", /^[sr]k_live_[A-Za-z0-9]{24,}$/],
  ["npm_token", /^npm_[A-Za-z0-9]{36}$/],
];

/** Long-lived and temporary access key IDs, in the alphabet AWS uses. */
const AWS_KEY_SHAPE = /^(?:AKIA|ASIA)[A-Z2-7]{16}$/;

/** Made-up tokens: a repeated character, a plain sequence, or a word that says so. */
const MADE_UP =
  /x{4}|(.)\1{5}|abcdefgh|12345678|example|placeholder|redacted|dummy|token|secret|personal/i;

/** `scheme://user:password@host`. Every part is bounded, so a long line can't make it slow. */
const URL_PASSWORD =
  /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/:@"'`<>]{0,200}):([^\s/@"'`<>]{4,200})@([a-z0-9.-]{1,253}|\[[0-9a-f:]{2,39}\])/gi;

/** A password filled in elsewhere: `${...}`, `$NAME`, `{name}`, `%s`, `%NAME%`, `***`, `...`. */
const TEMPLATE = /[{}[\]]|\*{2}|^\$|^%(?:[sdvq]$|\()|^%\w+%$|\.{3}/;
/** A word that stands for a password. */
const PASSWORD_WORD =
  /^(?:(?:your|my|the|some|db|user)?[-_]?(?:pass(?:word|wd|phrase)?|pwd|secret|token|(?:api[-_]?)?key|credentials?)|change[-_]?me|example|placeholder|redacted|x+|(.)\1+)$/i;
/** Words that name a password, not one: `YOUR_PASSWORD_HERE`, `MYSQL_ROOT_PASSWORD`, `test-password`. */
const PASSWORD_NAME = /^(?:[a-z]+[-_])*(?:password|passwd|secret|token|key)(?:[-_][a-z]+)*$/i;
/** A plain word, with digits after it at most: a default, not a generated password. */
const PLAIN_WORD = /^[a-z]+(?:[-_][a-z]+)*\d{0,4}$/i;
/** This machine, or a bare service name (`db`, `redis`) that only resolves beside it. */
const LOCAL_HOST =
  /^(?:[a-z0-9-]+|(?:.+\.)?localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i;
/** Names reserved for documentation and tests: nothing to log in to. */
const RESERVED_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|example|invalid|test)$/i;
/** `image:tag@sha256:...` is a digest, not a password. */
const DIGEST = /^sha\d+$/i;

function realUrlPassword(user: string, password: string, host: string): boolean {
  if ([TEMPLATE, PASSWORD_WORD, PASSWORD_NAME].some((made) => made.test(password))) return false;
  if (RESERVED_HOST.test(host) || DIGEST.test(host)) return false;
  return !(LOCAL_HOST.test(host) && (password === user || PLAIN_WORD.test(password)));
}

/** The line with the password in each URL left out, for a fingerprint. */
export function maskUrlPasswords(text: string): string {
  if (!text.includes("://")) return text;
  return text.replace(URL_PASSWORD, "$1$2:@$4");
}

/** The access tokens and AWS key IDs in `text`, each in its issuer's shape and not made up. */
function tokensIn(text: string): { kind: SecretKind; token: string }[] {
  const access = [...text.matchAll(new RegExp(ACCESS_TOKEN, "g"))].flatMap(([token]) => {
    const kind = TOKEN_SHAPES.find(([, shape]) => shape.test(token))?.[0];
    return kind === undefined ? [] : [{ kind, token }];
  });
  const aws = [...text.matchAll(new RegExp(AWS_ID, "g"))].flatMap(([token]) =>
    AWS_KEY_SHAPE.test(token) ? [{ kind: "aws_key" as const, token }] : [],
  );
  return [...access, ...aws].filter(({ token }) => !MADE_UP.test(token));
}

/**
 * The tokens on a line that its normalised `code` leaves out, for the detector's fingerprint: an
 * unquoted one is only `$id` there, while a quoted one is in it whole. Only long random tokens,
 * whose hash can't be guessed, and nothing of a private key. A URL's password is left out, unless
 * it's such a token in a URL the mask doesn't recognise. They go into the hash and nowhere else.
 */
export function unquotedTokens(line: string, code: readonly string[]): string[] {
  const tokens = tokensIn(maskUrlPasswords(line.slice(0, MAX_LINE))).map(({ token }) => token);
  return [...new Set(tokens)].filter((token) => !code.some((part) => part.includes(token)));
}

/** How many lines after a private key's header its key may start on, past PEM's own headers. */
const KEY_WITHIN = 4;
/** A line of a PEM key's own text. Without one, a header is a check, a placeholder or a doc. */
const KEY_TEXT = /[A-Za-z0-9+/]{40,}/;
/** Fewer different characters than this in a line of a key: filler, such as `xxxx...`. */
const KEY_VARIETY = 10;

function hasPrivateKey(text: string, following: readonly string[]): boolean {
  const header = new RegExp(PRIVATE_KEY_HEADER).exec(text);
  if (header === null) return false;
  for (const part of [text.slice(header.index + header[0].length), ...following]) {
    const [before = "", end] = part.split("-----END", 2);
    const key = KEY_TEXT.exec(before)?.[0];
    if (key !== undefined) return new Set(key).size >= KEY_VARIETY;
    if (end !== undefined) return false;
  }
  return false;
}

/**
 * The kinds of credential a line holds. `following` is the text of the lines after it, where a
 * private key's header has its key.
 */
export function scanSecrets(line: string, following: readonly string[] = []): SecretKind[] {
  const text = line.slice(0, MAX_LINE);
  const kinds = new Set<SecretKind>();
  if (hasPrivateKey(text, following)) kinds.add("private_key");
  for (const { kind } of tokensIn(text)) kinds.add(kind);
  for (const [, , user = "", password = "", host = ""] of text.matchAll(URL_PASSWORD)) {
    if (realUrlPassword(user, password, host)) kinds.add("url_password");
  }
  return [...kinds];
}

const KIND_TEXT: Record<SecretKind, string> = {
  private_key: "a private key",
  github_token: "a GitHub token",
  gitlab_token: "a GitLab token",
  slack_token: "a Slack token",
  anthropic_key: "an Anthropic API key",
  openai_key: "an OpenAI API key",
  stripe_key: "a live Stripe key",
  npm_token: "an npm token",
  aws_key: "an AWS access key ID",
  url_password: "a password in a URL",
};

/** How the detector's titles open. Stored findings are recognised by it, so don't change it. */
const TITLE_START = "This line commits ";

/**
 * Whether a recorded finding is the detector's: nothing stored says so but its title, and that it's
 * on one line of the new side.
 */
export function isDetectorFinding(finding: Finding): boolean {
  return (
    finding.rule_category === SECRETS_CATEGORY &&
    finding.side === "RIGHT" &&
    finding.start_line === undefined &&
    finding.title.startsWith(TITLE_START)
  );
}

function findingFor(path: string, line: number, kinds: readonly SecretKind[]): Finding {
  const what = kinds.map((kind) => KIND_TEXT[kind]).join(" and ");
  return {
    rule_category: SECRETS_CATEGORY,
    severity: "blocking",
    path,
    line,
    side: "RIGHT",
    title: `${TITLE_START}${what}`,
    body: `This line has what looks like ${what}. The value isn't repeated here. If it's real, revoke or rotate it now: deleting the line leaves it in git history, where anyone who can read the repository can find it. Then load the new one from the environment or a secret store. If it's made up (a test fixture or a doc), someone with write access other than the PR's author has to resolve or decline this finding. To stop new ones in this file, then list it under \`secrets.allow\` in \`.lgtmoose.yaml\` on the base branch.`,
    evidence: "(not shown: it holds a credential)",
  };
}

/**
 * One blocking finding per added line with a credential, at most `limit`. `allow` is the repo's
 * `secrets.allow` globs: files whose added lines aren't scanned.
 */
export function detectSecrets(
  files: readonly FileDiff[],
  options: { allow?: readonly string[]; limit?: number } = {},
): Finding[] {
  const { allow = [], limit = MAX_SECRET_FINDINGS } = options;
  const allowed = picomatch([...allow], { dot: true });
  const findings: Finding[] = [];
  for (const file of files) {
    if (!hasTextAtHead(file) || (allow.length > 0 && allowed(file.path))) continue;
    for (const hunk of file.hunks) {
      const lines = hunk.lines.filter((line) => line.kind !== "del");
      for (const [i, line] of lines.entries()) {
        if (line.kind !== "add" || line.newLine === undefined) continue;
        const following = lines
          .slice(i + 1, i + 1 + KEY_WITHIN)
          .map((next) => next.text.slice(0, MAX_LINE));
        const kinds = scanSecrets(line.text, following);
        if (kinds.length === 0) continue;
        findings.push(findingFor(file.path, line.newLine, kinds));
        if (findings.length >= limit) return findings;
      }
    }
  }
  return findings;
}
