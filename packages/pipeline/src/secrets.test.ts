import { findingSchema, isProtectedCategory, normalizeCode } from "@lgtmoose/core";
import type { FileDiff } from "@lgtmoose/git";
import { redactSensitive } from "@lgtmoose/learnings";
import { describe, expect, it } from "vitest";
import {
  detectSecrets,
  isDetectorFinding,
  maskUrlPasswords,
  MAX_SECRET_FINDINGS,
  scanSecrets,
  unquotedTokens,
  type SecretKind,
} from "./secrets.js";

// Every credential here is made up, and joined from parts so this file holds none: neither
// GitHub's push protection nor our own detector should trip on it.
const join = (...parts: string[]) => parts.join("");
/** Text with no meaning that doesn't look made up: `length` characters, by a fixed rule. */
const filler = (length: number, alphabet: string) =>
  Array.from({ length }, (_, i) => alphabet[(i * i * 7 + i * 3 + 5) % alphabet.length]).join("");
const ALNUM = "q7Rw2TzK9mBv4XcN8sLd3FgH6jPy5Ua";
const BASE32 = "Q7RW2TZK4MBV5XCN3SLDFGH";

const GITHUB = join("gh", "p_", filler(36, ALNUM));
/** GitHub's newer installation token, `ghs_<app id>_<JWT>`, about as long as a real one. */
const JWT = [join("ey", "J", filler(33, ALNUM)), join("ey", "J", filler(120, ALNUM))];
const SIGNATURE = join(filler(170, `${ALNUM}_-`), "-", filler(171, ALNUM));
const INSTALLATION = join("gh", "s_", "1847293", "_", [...JWT, SIGNATURE].join("."));
const AWS = join("AK", "IA", filler(16, BASE32));
const PASSWORD = join("Vq8", "zR2m", "Lw9");
const HEADER = join("-----BEGIN ", "RSA PRIVATE", " KEY-----");
const KEY_LINE = filler(64, `${ALNUM}+/`);

const CREDENTIALS: [SecretKind, string][] = [
  ["github_token", GITHUB],
  ["github_token", join("gh", "s_", filler(36, ALNUM))],
  ["github_token", INSTALLATION],
  ["github_token", join("github", "_pat_", filler(22, ALNUM), "_", filler(59, ALNUM))],
  ["gitlab_token", join("gl", "pat-", filler(20, ALNUM))],
  ["slack_token", join("xo", "xb-", "2847562910", "-3847562910-", filler(24, ALNUM))],
  ["anthropic_key", join("sk", "-ant-", "api03-", filler(95, ALNUM))],
  ["openai_key", join("sk", "-proj-", filler(74, ALNUM), "T3Blbk", "FJ", filler(74, ALNUM))],
  ["openai_key", join("sk", "-", filler(20, ALNUM), "T3Blbk", "FJ", filler(20, ALNUM))],
  ["stripe_key", join("sk", "_live_", filler(24, ALNUM))],
  ["stripe_key", join("rk", "_live_", filler(99, ALNUM))],
  ["npm_token", join("np", "m_", filler(36, ALNUM))],
  ["aws_key", AWS],
  ["aws_key", join("AS", "IA", filler(16, BASE32))],
  ["url_password", `postgres://app:${PASSWORD}@db.internal.corp:5432/app`],
  ["url_password", `redis://:${PASSWORD}@cache.corp.net`],
  ["url_password", `https://deploy:${PASSWORD}@registry.corp.net/x`],
  // Generated, so not a local default, though the host is local.
  ["url_password", `postgres://app:${PASSWORD}@localhost:5432/app`],
];

function fileWith(path: string, added: string[], extra: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    status: "modified",
    oldBlob: "a".repeat(40),
    newBlob: "b".repeat(40),
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: added.length + 1,
        section: "",
        lines: [
          { kind: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
          ...added.map((text, i) => ({ kind: "add" as const, newLine: i + 2, text })),
        ],
      },
    ],
    ...extra,
  };
}

describe("scanSecrets", () => {
  it.each(CREDENTIALS)("finds a %s", (kind, value) => {
    expect(scanSecrets(value)).toEqual([kind]);
    expect(scanSecrets(`const client = connect("${value}");`)).toEqual([kind]);
    expect(scanSecrets(`KEY=${value}`)).toEqual([kind]);
    // Whatever it flags, redaction replaces.
    expect(redactSensitive(value).found).not.toEqual([]);
  });

  it("finds a private key by its header and the key after it", () => {
    expect(scanSecrets(HEADER, [KEY_LINE])).toEqual(["private_key"]);
    expect(scanSecrets(`const pem = "${HEADER}\\n" +`, [`  "${KEY_LINE}\\n" +`])).toEqual([
      "private_key",
    ]);
    expect(scanSecrets(`KEY="${HEADER}\\n${KEY_LINE}\\n"`)).toEqual(["private_key"]);
    expect(
      scanSecrets(HEADER, ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00", "", KEY_LINE]),
    ).toEqual(["private_key"]);
  });

  it("leaves a private key header without a key alone", () => {
    const end = HEADER.replace("BEGIN", "END");
    expect(
      scanSecrets(`if (!text.startsWith("${HEADER}")) throw bad();`, ["return text;"]),
    ).toEqual([]);
    expect(scanSecrets(HEADER, ["...", end, KEY_LINE])).toEqual([]);
    expect(scanSecrets(`"${HEADER}\\nabc\\n${end}"`, [KEY_LINE])).toEqual([]);
    expect(scanSecrets(HEADER, ["x".repeat(64)])).toEqual([]);
    expect(scanSecrets(HEADER.replace("PRIVATE", "PUBLIC"), [KEY_LINE])).toEqual([]);
  });

  it.each([
    ["AWS's documented key", join("AKIA", "IOSFODNN7", "EXAMPLE")],
    ["an AWS role ID", join("AR", "OA", filler(16, BASE32))],
    ["one repeated character", join("gh", "p_", "a".repeat(36))],
    ["x's", join("gh", "p_", "x".repeat(36))],
    ["a plain sequence", join("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789")],
    ["a token that's too short", join("gh", "p_", filler(20, ALNUM))],
    ["a variable", "token: ${GITHUB_TOKEN}"],
    ["an angle-bracket placeholder", join("gh", "p_", "<your-token>")],
    ["a Stripe publishable key", join("pk", "_live_", filler(24, ALNUM))],
    ["a Stripe test key", join("sk", "_test_", filler(24, ALNUM))],
    ["a Google API key", join("AI", "za", filler(35, ALNUM))],
    ["a class name after sk-", "sk-loading-spinner-container-wrapper-large"],
    [
      "a JWT",
      join("ey", "J", filler(20, ALNUM), ".eyJ", filler(20, ALNUM), ".", filler(30, ALNUM)),
    ],
    ["a password assignment", `password = "${PASSWORD}"`],
    ["an email", "dev@example.com"],
  ])("leaves %s alone", (_name, text) => {
    expect(scanSecrets(text)).toEqual([]);
  });

  it("leaves an installation token alone when its JWT isn't whole or is made up", () => {
    const prefix = join("gh", "s_", "1847293", "_");
    expect(scanSecrets(join(prefix, JWT.join(".")))).toEqual([]);
    expect(scanSecrets(join(prefix, "ey", "J..."))).toEqual([]);
    expect(scanSecrets(join(prefix, [...JWT, "x".repeat(342)].join(".")))).toEqual([]);
    // Cut off at the scan length: flagged only when enough of the signature is before it.
    const at = (kept: number) => `${" ".repeat(10_000 - kept)}${INSTALLATION}`;
    expect(scanSecrets(at(100))).toEqual([]);
    expect(scanSecrets(at(INSTALLATION.length - 100))).toEqual(["github_token"]);
  });

  it.each([
    "postgres://user:password@db.corp.net/app",
    "postgres://app:changeme@db.corp.net/app",
    "postgres://app:your-password@db.corp.net/app",
    ...[
      "YOUR_PASSWORD_HERE",
      "YOUR_DB_PASSWORD",
      "POSTGRES_PASSWORD",
      "MYSQL_ROOT_PASSWORD",
      "PASSWORD_HERE",
      "GITHUB_TOKEN",
      "fake-password",
      "test-password",
      "not-a-real-password",
      "enter-password",
      "client_secret",
      "api-key",
    ].map((password) => `postgres://app:${password}@db.corp.net/app`),
    "postgres://app:xxxxxx@db.corp.net/app",
    "postgres://app:****@db.corp.net/app",
    "postgres://app:<password>@db.corp.net/app",
    "postgres://app:${DB_PASSWORD}@db.corp.net/app",
    "postgres://app:$DB_PASSWORD@db.corp.net/app",
    "postgres://app:{password}@db.corp.net/app",
    "postgres://app:%(pw)s@db.corp.net/app",
    `postgres://app:${PASSWORD}@db.example.com/app`,
    "postgres://postgres:postgres@localhost:5432/app",
    "postgres://app:devpass123@127.0.0.1/app",
    "amqp://guest:guest@[::1]:5672",
    "mysql://root:root@db:3306/app",
    "docker://alpine:3.18@sha256:0123",
    "http://localhost:3000/@scope/package",
    "git+ssh://git@github.com/owner/repo.git",
  ])("leaves a URL with no real password alone: %s", (text) => {
    expect(scanSecrets(text)).toEqual([]);
  });

  it.each([
    join("ad", "min"),
    join("my-pass", "word-4821"),
    join("password", "!Kd4n"),
    join("monkey", "business"),
    join("correct-horse", "-battery"),
  ])("still flags a password that isn't only the name of one: %s", (password) => {
    expect(scanSecrets(`postgres://admin:${password}@db.corp.net/app`)).toEqual(["url_password"]);
  });

  it("names every kind on a line once", () => {
    expect(scanSecrets(`${GITHUB} ${GITHUB} ${AWS}`)).toEqual(["github_token", "aws_key"]);
  });

  it("stays fast on long hostile lines, and stops at its scan length", () => {
    const n = 1_000_000;
    const hostile = [
      "a.",
      "a://",
      "a://b:cccc",
      "a://b:cccc@",
      join("gh", "p_"),
      join("gh", "s_"),
      join("gh", "s_1"),
      join("gh", "s_1_ey", "J"),
      join("gh", "s_1_ey", "J-"),
      join("gh", "s_1_ey", "J."),
      join("gh", "s_1_ey", "Ja.b."),
      join("sk", "-"),
      join("sk", "-proj-"),
      join("xo", "xb-1"),
      join("AK", "IA"),
      "-----BEGIN ",
      "-----BEGIN PRIVATE ",
      `${HEADER} `,
      "A",
      "A ",
    ].map((part) => part.repeat(Math.ceil(n / part.length)));
    const started = performance.now();
    for (const line of hostile) scanSecrets(line, [line, line, line, line]);
    for (const line of hostile) maskUrlPasswords(line);
    // Milliseconds each when linear; minutes when not.
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(scanSecrets(`${" ".repeat(20_000)}${GITHUB}`)).toEqual([]);
  });
});

describe("maskUrlPasswords", () => {
  it("leaves out only the password", () => {
    expect(maskUrlPasswords(`"redis://app:${PASSWORD}@cache.corp.net/0", 1`)).toBe(
      '"redis://app:@cache.corp.net/0", 1',
    );
    expect(maskUrlPasswords("https://corp.net/a:b")).toBe("https://corp.net/a:b");
  });
});

describe("unquotedTokens", () => {
  it.each(CREDENTIALS)("gives a token its code leaves out, never a password: %s", (kind, value) => {
    const line = `KEY=${value}`;
    const tokens = kind === "url_password" ? [] : [value];
    expect(unquotedTokens(line, normalizeCode([line]))).toEqual(tokens);
    const quoted = `KEY="${value}"`;
    expect(unquotedTokens(quoted, normalizeCode([maskUrlPasswords(quoted)]))).toEqual([]);
  });

  it("leaves out a token that is a URL's password, and a private key", () => {
    expect(unquotedTokens(`https://app:${GITHUB}@git.corp.net/x`, [])).toEqual([]);
    expect(unquotedTokens(`KEY=${HEADER}${KEY_LINE}`, [])).toEqual([]);
  });
});

describe("isDetectorFinding", () => {
  it("knows a stored finding by its title's opening words, which must not change", () => {
    const [found] = detectSecrets([fileWith("a.env", [`KEY=${GITHUB}`])]);
    if (found === undefined) throw new Error("nothing raised");
    expect(found.title).toBe("This line commits a GitHub token");
    expect(isDetectorFinding({ ...found, evidence: found.title })).toBe(true);
    for (const other of [
      { title: "Hardcoded token" },
      { rule_category: "security" },
      { side: "LEFT" as const },
      { start_line: 1 },
    ]) {
      expect(isDetectorFinding({ ...found, ...other })).toBe(false);
    }
  });
});

describe("detectSecrets", () => {
  it.each([...CREDENTIALS, ["private_key", `${HEADER}\\n${KEY_LINE}`] as const])(
    "raises a blocking, protected finding for a %s without its value",
    (_kind, value) => {
      const [finding, ...rest] = detectSecrets([fileWith("src/a.ts", ["ok();", `f("${value}")`])]);
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({
        rule_category: "secrets",
        severity: "blocking",
        path: "src/a.ts",
        line: 3,
        side: "RIGHT",
      });
      expect(isProtectedCategory(finding?.rule_category ?? "")).toBe(true);
      expect(findingSchema.safeParse(finding).success).toBe(true);
      expect(finding).not.toHaveProperty("suggestion");
      expect(finding?.body).toContain("rotate");
      // No run of six characters of the value is anywhere in it.
      const text = JSON.stringify(finding);
      const secret = value.replace(HEADER, "").replace(/^.*:\/\/[^:]*:|@.*$/g, "");
      for (let i = 0; i + 6 <= secret.length; i++) {
        expect(text).not.toContain(secret.slice(i, i + 6));
      }
    },
  );

  it("scans only added lines, and leaves out binary, deleted and allow-listed files", () => {
    const unchanged = fileWith("a.ts", []);
    unchanged.hunks[0]?.lines.push(
      { kind: "del", oldLine: 2, text: GITHUB },
      { kind: "context", oldLine: 3, newLine: 2, text: GITHUB },
    );
    const files = [
      unchanged,
      fileWith("bin.dat", [GITHUB], { binary: true }),
      fileWith("old.ts", [GITHUB], { status: "deleted" }),
      fileWith("test/fixtures/.env", [GITHUB]),
    ];
    expect(detectSecrets(files, { allow: ["test/fixtures/**"] })).toEqual([]);
    expect(detectSecrets(files)).toHaveLength(1);
  });

  it("reads a private key's lines past a deleted one, and flags its header only", () => {
    const file = fileWith("key.pem", [HEADER, KEY_LINE, KEY_LINE]);
    file.hunks[0]?.lines.splice(2, 0, { kind: "del", oldLine: 2, text: "-----END OLD-----" });
    expect(detectSecrets([file]).map((finding) => finding.line)).toEqual([2]);
  });

  it("caps the findings so a file full of hits can't flood the PR", () => {
    const file = fileWith(
      ".env",
      Array.from({ length: 50 }, () => GITHUB),
    );
    expect(detectSecrets([file, file])).toHaveLength(MAX_SECRET_FINDINGS);
  });
});
