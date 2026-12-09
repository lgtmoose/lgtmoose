import type * as FsPromises from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  TagResourceCommand,
} from "@aws-sdk/client-secrets-manager";
import type { DeployConfigInput } from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../cli.js";
import { DotEnvError, parseDotEnv } from "./dotenv.js";
import {
  awsVerifyEnvStore,
  keysTag,
  secretsDirVerifyEnvStore,
  type VerifyEnvStore,
  type VerifySecretsSender,
} from "./env-store.js";
import { VERIFY_CREDENTIAL_WARNING, type VerifyDeps, type VerifyPrompter } from "./verify.js";

/** A hook into `readFile`, run after it reads: a test can remove the file there, as a race. */
const afterRead = vi.hoisted(() => ({
  hook: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const text = await actual.readFile(...args);
      const [path] = args;
      if (typeof path === "string") await afterRead.hook?.(path);
      return text;
    }) as typeof actual.readFile,
  };
});

/** Values no output may ever contain. */
const SECRETS = ["hunter2-db-password", "sk_test_s3cr3t", "multi word value"];

const DOTENV = `# staging, for verify runs
DATABASE_URL="postgres://app:${SECRETS[0]}@db.staging.example.com/app"
export STRIPE_KEY=${SECRETS[1]}
GREETING='${SECRETS[2]}'
EMPTY=
`;

const CONFIG = {
  allowedOrgs: ["acme"],
  providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
  verify: {
    enabled: true,
    repos: ["acme/web"],
    hosts: ["api.staging.example.com"],
    images: [
      { name: "node24", ref: `public.ecr.aws/docker/library/node@sha256:${"a".repeat(64)}` },
    ],
  },
} satisfies DeployConfigInput;

/** A store that keeps what it's given in memory. */
function memoryStore() {
  const stored = new Map<string, Record<string, string>>();
  const store: VerifyEnvStore = {
    where: (repo, env) => `lgtmoose/verify/${repo}/${env} (us-east-1)`,
    async put(repo, env, variables) {
      const key = `${repo}/${env}`;
      const existed = stored.has(key);
      stored.set(key, { ...variables });
      return { outcome: existed ? "updated" : "created" };
    },
    async list(repo) {
      return [...stored.entries()]
        .filter(([key]) => key.startsWith(`${repo}/`))
        .map(([key, variables]) => ({
          environment: key.slice(repo.length + 1),
          keys: Object.keys(variables),
          keyCount: Object.keys(variables).length,
          lastChanged: undefined,
        }));
    },
    async state(repo, env) {
      return stored.has(`${repo}/${env}`) ? "stored" : "missing";
    },
    async remove(repo, env) {
      return stored.delete(`${repo}/${env}`) ? { status: "removed" } : { status: "missing" };
    },
  };
  return { store, stored };
}

interface Harness {
  deps: VerifyDeps;
  out: string[];
  stored: Map<string, Record<string, string>>;
  asked: string[];
  where: ({ region: string } | { secretsDir: string })[];
}

function harness(
  options: {
    config?: unknown;
    file?: string;
    confirm?: boolean;
    /** Answers to the name prompt, in order; then values from `values`. */
    names?: string[];
    values?: string[];
    store?: VerifyEnvStore;
    /** Ctrl-C at the first prompt. */
    cancel?: boolean;
  } = {},
): Harness {
  const out: string[] = [];
  const asked: string[] = [];
  const where: Harness["where"] = [];
  const memory = memoryStore();
  const names = [...(options.names ?? [])];
  const values = [...(options.values ?? [])];
  const cancelled = () =>
    Object.assign(new Error("User force closed the prompt"), {
      name: "ExitPromptError",
    });
  const prompter: VerifyPrompter = {
    async input({ message, validate }) {
      asked.push(`input: ${message}`);
      if (options.cancel === true) throw cancelled();
      const name = names.shift() ?? "";
      // As the prompt does: a name the check refuses is asked again, so record what it said.
      const verdict = validate?.(name) ?? true;
      if (verdict !== true) {
        asked.push(`refused: ${verdict}`);
        return names.shift() ?? "";
      }
      return name;
    },
    async password({ message }) {
      asked.push(`password: ${message}`);
      return values.shift() ?? "";
    },
    async confirm({ message }) {
      asked.push(`confirm: ${message}`);
      if (options.cancel === true) throw cancelled();
      return options.confirm ?? true;
    },
  };
  const deps: VerifyDeps = {
    configPath: "/repo/lgtmoose.config.ts",
    files: {
      exists: async () => options.config !== null,
      loadConfig: async () => options.config ?? CONFIG,
    },
    prompter,
    store: (at) => {
      where.push(at);
      return options.store ?? memory.store;
    },
    readFile: async (path) => {
      if (options.file === undefined) throw new Error(`ENOENT: no such file, open '${path}'`);
      return options.file;
    },
    out: (text) => out.push(text),
  };
  return { deps, out, stored: memory.stored, asked, where };
}

async function verify(h: Harness, ...argv: string[]) {
  const result = await run(["verify", ...argv], { verifyDeps: async () => h.deps });
  const everything = [result.stdout, result.stderr, ...h.out].join("\n");
  for (const secret of SECRETS) expect(everything).not.toContain(secret);
  return { ...result, everything };
}

describe("lgtmoose verify env set", () => {
  it("stores a .env file's variables, warns about test credentials, and prints no value", async () => {
    const h = harness({ file: DOTENV });
    const result = await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env");
    expect(result.exitCode).toBe(0);
    expect(h.stored.get("acme/web/staging")).toEqual({
      DATABASE_URL: `postgres://app:${SECRETS[0]}@db.staging.example.com/app`,
      STRIPE_KEY: SECRETS[1],
      GREETING: SECRETS[2],
      EMPTY: "",
    });
    expect(h.out.join("")).toContain(VERIFY_CREDENTIAL_WARNING);
    expect(h.asked).toEqual([
      'confirm: These are test or staging credentials. Store environment "staging" for acme/web?',
    ]);
    expect(result.stdout).toBe(
      'Stored environment "staging" for acme/web in lgtmoose/verify/acme/web/staging (us-east-1): 4 variables (DATABASE_URL, STRIPE_KEY, GREETING, EMPTY). Values aren\'t shown.\n',
    );
    expect(h.where).toEqual([{ region: "us-east-1" }]);
  });

  it("asks for each value hidden, names in the open, when there's no file", async () => {
    const h = harness({ names: ["API_TOKEN", "BASE_URL", ""], values: [SECRETS[1] ?? "", "x"] });
    const result = await verify(h, "env", "set", "acme/web", "qa", "--yes");
    expect(result.exitCode).toBe(0);
    expect(h.stored.get("acme/web/qa")).toEqual({ API_TOKEN: SECRETS[1], BASE_URL: "x" });
    // --yes skips the question, never the warning.
    expect(h.out.join("")).toContain(VERIFY_CREDENTIAL_WARNING);
    expect(h.asked).toEqual([
      "input: Variable name:",
      "password: Value of API_TOKEN:",
      "input: Variable name:",
      "password: Value of BASE_URL:",
      "input: Variable name:",
    ]);
  });

  it("refuses a name past the most an environment holds as it's typed, and says so", async () => {
    const names = Array.from({ length: 100 }, (_, i) => `V${i}`);
    const values = names.map(() => "x");
    const h = harness({ names: [...names, "ONE_MORE", ""], values });
    const result = await verify(h, "env", "set", "acme/web", "qa", "--yes");
    expect(result.exitCode).toBe(0);
    expect(Object.keys(h.stored.get("acme/web/qa") ?? {})).toHaveLength(100);
    expect(h.out.join("")).toContain(
      "That's 100 variables, the most an environment holds. Press Enter to finish.",
    );
    expect(h.asked).toContain(
      "refused: An environment holds at most 100 variables. Press Enter to finish.",
    );
    // And a file with more is refused whole.
    const file = Array.from({ length: 101 }, (_, i) => `V${i}=x`).join("\n");
    const many = harness({ file });
    expect(
      (await verify(many, "env", "set", "acme/web", "qa", "--from-file", ".env", "--yes")).stderr,
    ).toBe("verify env set failed: An environment holds at most 100 variables. Nothing stored.\n");
    expect(many.stored.size).toBe(0);
  });

  it("refuses an environment past 32 KB under 100 variables, and stores nothing", async () => {
    // 40 variables of 1 KB each: well under the count, past the bytes.
    const big = Array.from({ length: 40 }, (_, i) => `V${i}=${"x".repeat(1024)}`).join("\n");
    const h = harness({ file: big });
    const result = await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "--yes");
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: "verify env set failed: The values take more than 32 KB. Nothing stored.\n",
    });
    expect(h.stored.size).toBe(0);
    // Just under the limit is stored.
    const fits = Array.from({ length: 30 }, (_, i) => `V${i}=${"x".repeat(1024)}`).join("\n");
    const ok = harness({ file: fits });
    expect(
      (await verify(ok, "env", "set", "acme/web", "qa", "--from-file", ".env", "--yes")).exitCode,
    ).toBe(0);
    expect(ok.stored.size).toBe(1);
  });

  it("stores __proto__, constructor and prototype as variables, typed or from a file", async () => {
    const odd = ["__proto__", "constructor", "prototype"];
    const typed = harness({ names: [...odd, ""], values: ["1", "2", "3"] });
    expect((await verify(typed, "env", "set", "acme/web", "qa", "--yes")).exitCode).toBe(0);
    const fromFile = harness({ file: "__proto__=1\nconstructor=2\nprototype=3\n" });
    const result = await verify(
      fromFile,
      "env",
      "set",
      "acme/web",
      "qa",
      "--from-file",
      ".env",
      "--yes",
    );
    expect(result.stdout).toContain("3 variables (__proto__, constructor, prototype)");
    for (const h of [typed, fromFile]) {
      const stored = h.stored.get("acme/web/qa") ?? {};
      expect(Object.keys(stored)).toEqual(odd);
      expect(JSON.parse(JSON.stringify(stored))).toEqual(
        JSON.parse('{"__proto__":"1","constructor":"2","prototype":"3"}'),
      );
    }
  });

  it("says what Ctrl-C left alone, by action", async () => {
    const set = await verify(harness({ cancel: true }), "env", "set", "acme/web", "qa");
    expect(set).toMatchObject({
      exitCode: 130,
      stderr: "verify env set cancelled. Nothing stored.\n",
    });
    const h = harness({ cancel: true });
    h.stored.set("acme/web/qa", { A: "1" });
    const removed = await verify(h, "env", "remove", "acme/web", "qa");
    expect(removed).toMatchObject({
      exitCode: 130,
      stderr: "verify env remove cancelled. Nothing removed.\n",
    });
    expect(h.stored.size).toBe(1);
  });

  it("stores nothing when the person doesn't confirm", async () => {
    const h = harness({ file: DOTENV, confirm: false });
    const result = await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env");
    expect(result).toMatchObject({
      exitCode: 1,
      stderr: "verify env set failed: Nothing stored.\n",
    });
    expect(h.stored.size).toBe(0);
  });

  it("refuses when verify runs are off, before asking for anything", async () => {
    const withoutVerify = { allowedOrgs: CONFIG.allowedOrgs, providers: CONFIG.providers };
    for (const config of [
      withoutVerify,
      { ...CONFIG, verify: { enabled: false, repos: ["acme/web"] } },
    ]) {
      const h = harness({ config, file: DOTENV });
      const result = await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Verify runs are off in /repo/lgtmoose.config.ts");
      expect(h.asked).toEqual([]);
      expect(h.stored.size).toBe(0);
    }
  });

  it("refuses a repository that isn't in verify.repos", async () => {
    const h = harness({ file: DOTENV });
    const result = await verify(h, "env", "set", "acme/api", "staging", "--from-file", ".env");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("acme/api isn't in verify.repos");
    expect(h.asked).toEqual([]);
    expect(h.stored.size).toBe(0);
  });

  it("names the line, never its text, when the file can't be read as .env", async () => {
    for (const file of [
      `GOOD=1\n${SECRETS[0]}\n`,
      `A="${SECRETS[0]}\n`,
      `A='${SECRETS[0]}' ${SECRETS[1]}\n`,
      `A=1\nA=${SECRETS[0]}\n`,
      `1BAD=${SECRETS[0]}\n`,
    ]) {
      const h = harness({ file });
      const result = await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/^verify env set failed: \.env: line \d/);
      expect(h.stored.size).toBe(0);
    }
  });

  it("refuses bad names, and an empty environment", async () => {
    const h = harness();
    expect((await verify(h, "env", "set", "acme/web", "Prod")).stderr).toContain(
      "Environment names are lowercase",
    );
    expect((await verify(h, "env", "set", "acme", "qa")).stderr).toContain("owner/repo");
    expect((await verify(h, "env", "list", "acme/web", "--from-file", "x")).stderr).toContain(
      "--from-file goes with verify env set",
    );
    const empty = harness({ names: [""] });
    expect((await verify(empty, "env", "set", "acme/web", "qa", "--yes")).stderr).toBe(
      "verify env set failed: No variables given. Nothing stored.\n",
    );
  });

  it("uses docker compose's secrets directory with --secrets-dir", async () => {
    const h = harness({ file: DOTENV });
    await verify(
      h,
      "env",
      "set",
      "acme/web",
      "staging",
      "--from-file",
      ".env",
      "--secrets-dir",
      "deploy/compose/secrets/verify",
    );
    expect(h.where).toEqual([{ secretsDir: "deploy/compose/secrets/verify" }]);
  });
});

describe("lgtmoose verify env list and remove", () => {
  it("lists environments with their variables' names only", async () => {
    const h = harness({ file: DOTENV });
    await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env", "--yes");
    const result = await verify(h, "env", "list", "acme/web");
    expect(result.stdout).toBe(
      "Verify environments for acme/web (names only; values are never shown):\n" +
        "  staging: DATABASE_URL, STRIPE_KEY, GREETING, EMPTY\n",
    );
  });

  it("says when a stored environment's variable names aren't known, without a dangling comma", async () => {
    const changed = new Date("2026-12-01T00:00:00Z");
    const store: VerifyEnvStore = {
      ...memoryStore().store,
      list: async () => [
        { environment: "a", keys: [], keyCount: undefined, lastChanged: changed },
        { environment: "b", keys: [], keyCount: 0, lastChanged: undefined },
        { environment: "c", keys: [], keyCount: 3, lastChanged: undefined },
        { environment: "d", keys: ["A", "B"], keyCount: 5, lastChanged: undefined },
      ],
    };
    const result = await verify(harness({ store }), "env", "list", "acme/web");
    expect(result.stdout).toBe(
      "Verify environments for acme/web (names only; values are never shown):\n" +
        "  a: names unknown, changed 2026-12-01\n" +
        "  b: no variables\n" +
        "  c: 3 variables, names unknown\n" +
        "  d: A, B, and 3 more\n",
    );
  });

  it("says when nothing is stored, or nothing uses what is", async () => {
    // Nothing stored: just that, whether verify runs are off or the repository isn't listed.
    for (const config of [
      { ...CONFIG, verify: { enabled: false } },
      { ...CONFIG, verify: { ...CONFIG.verify, repos: ["acme/other"] } },
    ]) {
      const empty = harness({ config });
      expect((await verify(empty, "env", "list", "acme/web")).stdout).toBe(
        "No verify environments stored for acme/web.\n",
      );
    }
    // Something stored that nothing uses: the note comes first.
    const h = harness({ file: DOTENV });
    await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env", "--yes");
    h.deps.files.loadConfig = async () => ({ ...CONFIG, verify: { enabled: false } });
    expect((await verify(h, "env", "list", "acme/web")).stdout).toMatch(
      /^Verify runs are off in \/repo\/lgtmoose\.config\.ts: nothing uses these\.\nVerify environments for acme\/web/,
    );
    h.deps.files.loadConfig = async () => ({
      ...CONFIG,
      verify: { ...CONFIG.verify, repos: ["acme/other"] },
    });
    expect((await verify(h, "env", "list", "acme/web")).stdout).toMatch(
      /^acme\/web isn't in verify\.repos: nothing uses these\.\nVerify environments for acme\/web/,
    );
  });

  it("removes an environment after asking, also for a repository no longer listed", async () => {
    const h = harness({ file: DOTENV });
    await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env", "--yes");
    h.deps.files.loadConfig = async () => ({ ...CONFIG, verify: { enabled: false } });
    const result = await verify(h, "env", "remove", "acme/web", "staging");
    expect(result).toMatchObject({ exitCode: 0 });
    expect(h.asked.at(-1)).toBe("confirm: Delete lgtmoose/verify/acme/web/staging (us-east-1)?");
    expect(h.stored.size).toBe(0);
    expect((await verify(h, "env", "remove", "acme/web", "staging", "--yes")).stderr).toContain(
      "doesn't exist",
    );
  });

  it("says an environment doesn't exist without asking to delete it", async () => {
    const h = harness();
    const result = await verify(h, "env", "remove", "acme/web", "staging");
    expect(result).toMatchObject({
      exitCode: 1,
      stderr:
        "verify env remove failed: lgtmoose/verify/acme/web/staging (us-east-1) doesn't exist.\n",
    });
    expect(h.asked).toEqual([]);
  });

  it("is listed in lgtmoose --help, and has its own help", async () => {
    expect((await run(["--help"])).stdout).toMatch(/\n {2}verify +Verify runs' named environments/);
    const help = await run(["verify", "--help"]);
    expect(help.stdout).toContain("Use test or staging credentials only, never production");
  });
});

describe("parseDotEnv", () => {
  it("reads quotes, escapes, export and comments", () => {
    expect(
      parseDotEnv(
        '\uFEFF# c\n\nA=1 # note\nexport B="x\\ny \\"q\\""\nC=\'a#b \\n\'\r\nD = spaced \nE=a#b\n',
      ),
    ).toEqual({ A: "1", B: 'x\ny "q"', C: "a#b \\n", D: "spaced", E: "a#b" });
  });

  it("keeps the backslash of an escape it doesn't know, in double quotes", () => {
    expect(
      parseDotEnv('A="ab\\c"\nB="C:\\Users\\me"\nC="1\\n2\\t3\\r4\\"5\\\\6"\nD="end\\\\"\n'),
    ).toEqual({ A: "ab\\c", B: "C:\\Users\\me", C: '1\n2\t3\r4"5\\6', D: "end\\" });
  });

  it("reads a value that's only a comment as empty", () => {
    expect(
      parseDotEnv("OPTIONAL_TOKEN= # fill in later\nB = # note\nC=#not-a-comment\nD=\t# tab\n"),
    ).toEqual({ OPTIONAL_TOKEN: "", B: "", C: "#not-a-comment", D: "" });
  });

  it("drops a byte order mark before the first name", () => {
    expect(parseDotEnv("\uFEFFA=1\nB=2\n")).toEqual({ A: "1", B: "2" });
  });

  it("throws a DotEnvError naming the line only", () => {
    expect(() => parseDotEnv(`X=1\nno equals ${SECRETS[0]}`)).toThrow(
      new DotEnvError("line 2 isn't NAME=value."),
    );
  });
});

describe("the AWS store", () => {
  function sender(failures: Record<string, Error> = {}) {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const client: VerifySecretsSender = {
      async send(command) {
        const name = command.constructor.name;
        sent.push({ name, input: command.input as Record<string, unknown> });
        const failure = failures[name];
        if (failure !== undefined) {
          delete failures[name];
          throw failure;
        }
        if (command instanceof ListSecretsCommand) {
          return {
            SecretList: [
              {
                Name: "lgtmoose/verify/acme/web/staging",
                Tags: [
                  { Key: "lgtmoose:keys", Value: "A B" },
                  { Key: "lgtmoose:key-count", Value: "3" },
                ],
                LastChangedDate: new Date("2026-12-01T00:00:00Z"),
              },
              // What the name filter can also return, as it isn't a strict prefix match: another
              // case, the words further in, and a deeper name. None is this repository's.
              { Name: "LGTMOOSE/verify/acme/web/qa" },
              { Name: "backup/lgtmoose/verify/acme/web/qa" },
              { Name: "lgtmoose/verify/acme/web/qa/old" },
            ],
          };
        }
        if (command instanceof DeleteSecretCommand) {
          return { DeletionDate: new Date("2026-12-15T10:00:00Z") };
        }
        return {};
      },
    };
    return { client, sent };
  }

  const named = (name: string, message = name) => Object.assign(new Error(message), { name });

  it("creates the secret, tagged with names only, under the repository's lowercased prefix", async () => {
    const { client, sent } = sender();
    const store = awsVerifyEnvStore(client, "eu-west-1");
    expect(await store.put("Acme/Web", "staging", { A: SECRETS[0] ?? "" })).toEqual({
      outcome: "created",
    });
    expect(sent.map((s) => s.name)).toEqual([CreateSecretCommand.name]);
    const input = sent[0]?.input ?? {};
    expect(input.Name).toBe("lgtmoose/verify/acme/web/staging");
    expect(JSON.stringify(input.Tags)).not.toContain(SECRETS[0]);
    expect(String(input.Description)).not.toContain(SECRETS[0]);
    expect(input.Tags).toContainEqual({ Key: "lgtmoose:keys", Value: "A" });
  });

  it("replaces an existing one, and restores one scheduled for deletion first", async () => {
    const exists = sender({ CreateSecretCommand: named("ResourceExistsException") });
    expect(
      await awsVerifyEnvStore(exists.client, "us-east-1").put("acme/web", "qa", { A: "1" }),
    ).toEqual({ outcome: "updated" });
    expect(exists.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
    const scheduled = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(
      await awsVerifyEnvStore(scheduled.client, "us-east-1").put("acme/web", "qa", { A: "1" }),
    ).toEqual({ outcome: "restored" });
    expect(scheduled.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
  });

  it("says the values are stored when tagging fails after them, and doesn't report success", async () => {
    // An update: creating tags a new secret in one step, so tagging is its own step only here.
    const { client, sent } = sender({
      CreateSecretCommand: named("ResourceExistsException"),
      TagResourceCommand: named("AccessDeniedException", "not allowed to tag"),
    });
    const h = harness({ file: DOTENV, store: awsVerifyEnvStore(client, "us-east-1") });
    const result = await verify(
      h,
      "env",
      "set",
      "acme/web",
      "staging",
      "--from-file",
      ".env",
      "--yes",
    );
    expect(sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      "verify env set failed: AWS Secrets Manager (us-east-1) failed on tagging lgtmoose/verify/acme/web/staging (its values are stored; run this again): not allowed to tag.\n",
    );
    expect(result.stdout).not.toContain("Stored");
    // Nothing from the requests: no values (checked by verify()), no tags, no request fields.
    for (const text of [
      "SecretString",
      "ClientRequestToken",
      "lgtmoose:keys",
      "lgtmoose:key-count",
    ]) {
      expect(result.everything).not.toContain(text);
    }
  });

  it("keeps a restored secret's new values when only tagging fails after them", async () => {
    const { client, sent } = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
      TagResourceCommand: named("AccessDeniedException", "not allowed to tag"),
    });
    const h = harness({ file: DOTENV, store: awsVerifyEnvStore(client, "us-east-1") });
    const result = await verify(
      h,
      "env",
      "set",
      "acme/web",
      "staging",
      "--from-file",
      ".env",
      "--yes",
    );
    // Restored, stored, tag refused: and no deletion of what was just stored.
    expect(sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      "verify env set failed: AWS Secrets Manager (us-east-1) failed on tagging lgtmoose/verify/acme/web/staging (its values are stored; run this again): not allowed to tag.\n",
    );
    expect(result.stdout).not.toContain("Stored");
    expect(result.everything).not.toMatch(/scheduled for deletion again|OLD values/);
  });

  it("lists from tags without reading a value, and only this repository's", async () => {
    const { client, sent } = sender();
    expect(await awsVerifyEnvStore(client, "us-east-1").list("acme/web")).toEqual([
      {
        environment: "staging",
        keys: ["A", "B"],
        keyCount: 3,
        lastChanged: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    expect(sent.map((s) => s.name)).toEqual([ListSecretsCommand.name]);
  });

  it("schedules a restored secret's deletion again when AWS refuses its new values", async () => {
    const scheduled = () => named("InvalidRequestException", "It's scheduled for deletion.");
    // Refused outright: the restore is undone.
    const refused = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("AccessDeniedException", "not allowed"),
    });
    await expect(
      awsVerifyEnvStore(refused.client, "us-east-1").put("acme/web", "qa", { A: SECRETS[0] ?? "" }),
    ).rejects.toThrow(
      /failed on storing lgtmoose\/verify\/acme\/web\/qa: .*It was restored first, so it's been scheduled for deletion again, on 2026-12-15 10:00 UTC: its OLD values aren't used\./,
    );
    expect(refused.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      DeleteSecretCommand.name,
    ]);
    expect(refused.sent.at(-1)?.input).toMatchObject({ RecoveryWindowInDays: 7 });
    // The deletion fails too: says the OLD values are live.
    const both = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("AccessDeniedException", "not allowed"),
      DeleteSecretCommand: named("AccessDeniedException", "not allowed either"),
    });
    await expect(
      awsVerifyEnvStore(both.client, "us-east-1").put("acme/web", "qa", { A: "1" }),
    ).rejects.toThrow(/scheduling its deletion again failed too .*it holds its OLD values/);
    // Maybe applied (a server error): never deleted, since the new values may be there.
    const unsure = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("InternalServiceError", "try later"),
    });
    await expect(
      awsVerifyEnvStore(unsure.client, "us-east-1").put("acme/web", "qa", { A: "1" }),
    ).rejects.toThrow(/may hold its OLD values or the new ones/);
    expect(unsure.sent.map((s) => s.name)).not.toContain(DeleteSecretCommand.name);
  });

  it("schedules a removal, and says when there's nothing to remove", async () => {
    const { client } = sender();
    expect(await awsVerifyEnvStore(client, "us-east-1").remove("acme/web", "qa", 7)).toEqual({
      status: "scheduled",
      deletionDate: new Date("2026-12-15T10:00:00Z"),
    });
    const missing = sender({ DeleteSecretCommand: named("ResourceNotFoundException") });
    expect(
      await awsVerifyEnvStore(missing.client, "us-east-1").remove("acme/web", "qa", 7),
    ).toEqual({ status: "missing" });
    const scheduled = sender({
      DeleteSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(
      await awsVerifyEnvStore(scheduled.client, "us-east-1").remove("acme/web", "qa", 7),
    ).toEqual({ status: "already-scheduled" });
  });

  it("says when it's deleted, in 7 days when AWS doesn't say, and asks nothing for what's gone", async () => {
    // No DeletionDate in AWS's answer: the window this remove asked for.
    const plain = sender();
    const send = plain.client.send.bind(plain.client);
    plain.client.send = async (command) =>
      command instanceof DeleteSecretCommand ? {} : send(command);
    const removed = await verify(
      harness({ store: awsVerifyEnvStore(plain.client, "us-east-1") }),
      "env",
      "remove",
      "acme/web",
      "qa",
      "--yes",
    );
    expect(removed.stdout).toBe(
      "Scheduled lgtmoose/verify/acme/web/qa (us-east-1) for deletion in 7 days. Setting it again before then restores it with the new values.\n",
    );
    // Not there: no question, no delete.
    const missing = sender({ DescribeSecretCommand: named("ResourceNotFoundException") });
    const h = harness({ store: awsVerifyEnvStore(missing.client, "us-east-1") });
    expect((await verify(h, "env", "remove", "acme/web", "qa")).stderr).toContain("doesn't exist");
    expect(h.asked).toEqual([]);
    expect(missing.sent.map((s) => s.name)).toEqual([DescribeSecretCommand.name]);
    // Already scheduled: said so, with no question and no second delete.
    const gone = sender();
    const describe = gone.client.send.bind(gone.client);
    gone.client.send = async (command) =>
      command instanceof DescribeSecretCommand
        ? { DeletedDate: new Date("2026-12-08T00:00:00Z") }
        : describe(command);
    const g = harness({ store: awsVerifyEnvStore(gone.client, "us-east-1") });
    expect((await verify(g, "env", "remove", "acme/web", "qa")).stdout).toContain(
      "was already scheduled for deletion by an earlier remove",
    );
    expect(g.asked).toEqual([]);
    // Only the answer above to DescribeSecret: nothing else was sent.
    expect(gone.sent).toEqual([]);
  });

  it("says an earlier schedule still applies when the secret was already scheduled", async () => {
    const { client } = sender({
      DeleteSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    const h = harness({ store: awsVerifyEnvStore(client, "us-east-1") });
    const result = await verify(h, "env", "remove", "acme/web", "qa", "--yes");
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toBe(
      "lgtmoose/verify/acme/web/qa (us-east-1) was already scheduled for deletion by an earlier remove; that schedule still applies (Secrets Manager deletes it 7 to 30 days after). Setting it again before then restores it with the new values.\n",
    );
    expect(result.stdout).not.toContain("within");
  });

  it("keeps as many whole names as fit in a tag", () => {
    const keys = Array.from({ length: 40 }, (_, i) => `VARIABLE_${i}`);
    const tag = keysTag(keys);
    expect(tag.length).toBeLessThanOrEqual(256);
    expect(tag.split(" ").every((key) => keys.includes(key))).toBe(true);
  });
});

describe("the docker compose store", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-verify-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("treats only a missing file as missing: other errors fail", async () => {
    // A file where the directory should be: stat says ENOTDIR, not ENOENT.
    const notDir = join(dir, "not-a-dir");
    await writeFile(notDir, "");
    const store = secretsDirVerifyEnvStore(notDir);
    await expect(store.state("acme/web", "qa")).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(store.remove("acme/web", "qa", 7)).rejects.toMatchObject({ code: "ENOTDIR" });
    const result = await verify(harness({ store }), "env", "remove", "acme/web", "qa", "--yes");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ENOTDIR");
    expect(result.stderr).not.toContain("doesn't exist");
  });

  it("names a file an interrupted set left, never its values, and cleans up after a failed write", async () => {
    const secrets = join(dir, "verify");
    const store = secretsDirVerifyEnvStore(secrets);
    await store.put("acme/web", "staging", { A: "1" });
    const left = join(
      secrets,
      "lgtmoose__verify__acme__web__qa.0f8fad5b-d9cb-469f-a165-70867728950e.tmp",
    );
    await writeFile(left, JSON.stringify({ A: SECRETS[0] }), { mode: 0o600 });
    // Another repository's is its own business.
    await writeFile(
      join(secrets, "lgtmoose__verify__acme__other__qa.0f8fad5b-d9cb-469f-a165-70867728950e.tmp"),
      "{}",
    );
    const result = await verify(harness({ store }), "env", "list", "acme/web");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      `Warning: ${left} is left from an interrupted \`set\` and may hold values: delete it.\n`,
    );
    expect(result.stdout).toContain("  staging: A");
    // A write that fails removes its own temporary file: here the target is a directory.
    const target = join(secrets, "lgtmoose__verify__acme__web__dev");
    await mkdir(join(target, "inside"), { recursive: true });
    await expect(store.put("acme/web", "dev", { A: SECRETS[1] ?? "" })).rejects.toThrow();
    expect((await readdir(secrets)).filter((name) => name.includes("__dev."))).toEqual([]);
  });

  it("writes a private file per environment, lists names only, and deletes at once", async () => {
    const secrets = join(dir, "verify");
    const store = secretsDirVerifyEnvStore(secrets);
    expect(await store.put("Acme/Web", "staging", { A: SECRETS[0] ?? "" })).toEqual({
      outcome: "created",
    });
    expect(await store.put("acme/web", "staging", { A: "2", B: "3" })).toEqual({
      outcome: "updated",
    });
    const file = join(secrets, "lgtmoose__verify__acme__web__staging");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ A: "2", B: "3" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(secrets)).mode & 0o777).toBe(0o700);
    // Another repository whose name starts the same way isn't listed.
    await writeFile(join(secrets, "lgtmoose__verify__acme__web__x__qa"), "{}");
    expect(await store.list("acme/web")).toEqual([
      { environment: "staging", keys: ["A", "B"], keyCount: 2, lastChanged: expect.any(Date) },
    ]);
    // A stored environment with a prototype's names reads back with them.
    await store.put("acme/web", "odd", JSON.parse('{"__proto__":"1","constructor":"2"}'));
    expect((await store.list("acme/web")).find((env) => env.environment === "odd")?.keys).toEqual([
      "__proto__",
      "constructor",
    ]);
    await store.remove("acme/web", "odd", 7);
    expect(await store.remove("acme/web", "staging", 7)).toEqual({ status: "removed" });
    expect(await store.remove("acme/web", "staging", 7)).toEqual({ status: "missing" });
    expect(await secretsDirVerifyEnvStore(join(dir, "none")).list("acme/web")).toEqual([]);
  });

  it("holds a secrets directory that was already there to mode 0700", async () => {
    const secrets = join(dir, "verify");
    await mkdir(secrets, { mode: 0o755 });
    await chmod(secrets, 0o755);
    await secretsDirVerifyEnvStore(secrets).put("acme/web", "staging", { A: "1" });
    expect((await stat(secrets)).mode & 0o777).toBe(0o700);
  });

  it("skips a file removed after it was read, and lists the others", async () => {
    const secrets = join(dir, "verify");
    const store = secretsDirVerifyEnvStore(secrets);
    await store.put("acme/web", "qa", { A: SECRETS[0] ?? "" });
    await store.put("acme/web", "staging", { B: "1" });
    const gone = join(secrets, "lgtmoose__verify__acme__web__qa");
    afterRead.hook = async (path) => {
      if (path === gone) await rm(gone);
    };
    try {
      const result = await verify(harness({ store }), "env", "list", "acme/web");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/\n {2}staging: B, changed \d{4}-\d{2}-\d{2}\n$/);
      expect(result.stderr).toMatch(/^Warning: skipped environment "qa": .*ENOENT/);
    } finally {
      afterRead.hook = undefined;
    }
  });

  it("skips a file it can't read with a warning naming it, and lists the others", async () => {
    const secrets = join(dir, "verify");
    await secretsDirVerifyEnvStore(secrets).put("acme/web", "staging", { A: "1" });
    const broken = join(secrets, "lgtmoose__verify__acme__web__broken");
    await writeFile(broken, `{"A": "${SECRETS[0]}"`);
    await writeFile(join(secrets, "lgtmoose__verify__acme__web__wrong"), `{"A": 1}`);
    const h = harness({ store: secretsDirVerifyEnvStore(secrets) });
    const result = await verify(h, "env", "list", "acme/web");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/\n {2}staging: A, changed \d{4}-\d{2}-\d{2}\n$/);
    expect(result.stdout).not.toContain("broken");
    // Every file skipped: none could be read, not none stored.
    const only = join(dir, "only");
    await mkdir(only);
    await writeFile(join(only, "lgtmoose__verify__acme__web__broken"), "{");
    const none = await verify(
      harness({ store: secretsDirVerifyEnvStore(only) }),
      "env",
      "list",
      "acme/web",
    );
    expect(none.stdout).toBe(
      "None of the verify environments stored for acme/web could be read (1 skipped; see the warnings).\n",
    );
    expect(none.stdout).not.toContain("No verify environments stored");
    expect(none.stderr).toContain('Warning: skipped environment "broken"');
    expect(result.stderr).toBe(
      `Warning: skipped environment "broken": ${broken}: The stored verify environment isn't JSON.\n` +
        `Warning: skipped environment "wrong": ${join(secrets, "lgtmoose__verify__acme__web__wrong")}: The stored verify environment holds a variable that isn't NAME: string.\n`,
    );
  });
});
