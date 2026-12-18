import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
import {
  DeleteParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import type { DeployConfigInput } from "@lgtmoose/config";
import {
  awsVerifyEnvStore,
  awsVerifySecretStore,
  awsVerifySettingStore,
  putVerifyEnvironment,
  secretsDirVerifyEnvStore,
  secretsDirVerifySecretStore,
  settingsDirVerifySettingStore,
  type VerifyEnvStore,
  type VerifySecretStore,
  type VerifySecretsSender,
  type VerifySettingStore,
  type VerifySettingsSender,
} from "@lgtmoose/verify-environments";
import {
  verifyEnvStoreOf,
  verifySecretStoreOf,
  verifySettingStoreOf,
} from "@lgtmoose/verify-environments/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../cli.js";
import {
  VERIFY_CREDENTIAL_WARNING,
  VERIFY_SETTING_WARNING,
  settingsDirFor,
  type VerifyDeps,
  type VerifyPrompter,
} from "./verify.js";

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
  const store = verifyEnvStoreOf({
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
    async loginNames(repo, env) {
      return Object.keys(stored.get(`${repo}/${env}`) ?? {}).filter((key) =>
        key.startsWith("VERIFY_LOGIN_"),
      );
    },
    async state(repo, env) {
      return stored.has(`${repo}/${env}`) ? "stored" : "missing";
    },
    async remove(repo, env) {
      return stored.delete(`${repo}/${env}`) ? { status: "removed" } : { status: "missing" };
    },
  });
  return { store, stored };
}

/** Settings and secret variables kept in memory, keyed `owner/repo/env/NAME`. */
function memoryVariableStores() {
  const settings = new Map<string, string>();
  const secrets = new Map<string, string>();
  const key = (repo: string, env: string, name: string) => `${repo}/${env}/${name}`;
  const listOf = (map: Map<string, string>, repo: string, env: string | undefined) =>
    [...map.entries()]
      .filter(([k]) => k.startsWith(`${repo}/${env === undefined ? "" : `${env}/`}`))
      .map(([k, value]) => {
        const [environment = "", name = ""] = k.slice(repo.length + 1).split("/");
        return { environment, name, value, lastChanged: undefined };
      });
  const setting = verifySettingStoreOf({
    where: (repo, env, name) => `/lgtmoose/verify/${repo}/${env}/${name} (us-east-1)`,
    list: async (repo, env) => listOf(settings, repo, env),
    async put(repo, env, name, value) {
      const existed = settings.has(key(repo, env, name));
      settings.set(key(repo, env, name), value);
      return { outcome: existed ? "updated" : "created" };
    },
    async remove(repo, env, name) {
      return { status: settings.delete(key(repo, env, name)) ? "removed" : "missing" };
    },
  });
  const secret = verifySecretStoreOf({
    where: (repo, env, name) => `lgtmoose/verify/${repo}/${env}/${name} (us-east-1)`,
    list: async (repo, env) =>
      listOf(secrets, repo, env).map(({ environment, name }) => ({
        environment,
        name,
        lastChanged: undefined,
      })),
    async put(repo, env, name, value) {
      const existed = secrets.has(key(repo, env, name));
      secrets.set(key(repo, env, name), value);
      return { outcome: existed ? "updated" : "created" };
    },
    async remove(repo, env, name) {
      return secrets.delete(key(repo, env, name)) ? { status: "scheduled" } : { status: "missing" };
    },
  });
  return { stores: { settings: setting, secrets: secret }, settings, secrets };
}

interface Harness {
  deps: VerifyDeps;
  out: string[];
  stored: Map<string, Record<string, string>>;
  settings: Map<string, string>;
  secrets: Map<string, string>;
  asked: string[];
  where: ({ region: string } | { secretsDir: string })[];
  variablesWhere: ({ region: string } | { secretsDir: string; settingsDir: string })[];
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
    variables?: { settings: VerifySettingStore; secrets: VerifySecretStore };
    /** What `--value-stdin` reads. */
    stdin?: string;
    /** stdin is a terminal, not a pipe. */
    stdinTerminal?: boolean;
    /** Ctrl-C at the first prompt. */
    cancel?: boolean;
  } = {},
): Harness {
  const out: string[] = [];
  const asked: string[] = [];
  const where: Harness["where"] = [];
  const variablesWhere: Harness["variablesWhere"] = [];
  const memory = memoryStore();
  const variables = memoryVariableStores();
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
    variableStores: (at) => {
      variablesWhere.push(at);
      return options.variables ?? variables.stores;
    },
    readFile: async (path) => {
      if (options.file === undefined) throw new Error(`ENOENT: no such file, open '${path}'`);
      return options.file;
    },
    readStdin: async () => {
      if (options.stdin === undefined) throw new Error("no stdin");
      return options.stdin;
    },
    stdinIsTerminal: () => options.stdinTerminal === true,
    out: (text) => out.push(text),
  };
  return {
    deps,
    out,
    stored: memory.stored,
    settings: variables.settings,
    secrets: variables.secrets,
    asked,
    where,
    variablesWhere,
  };
}

/** `verify env var …`. */
const v = (h: Harness, ...argv: string[]) => verify(h, "env", "var", ...argv);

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
    for (const flag of [["--secret"], ["--value", "x"], ["--value-stdin"]]) {
      expect((await verify(h, "env", "set", "acme/web", "qa", ...flag)).stderr).toContain(
        "--secret, --value and --value-stdin go with verify env var set.",
      );
    }
    expect(
      (await verify(h, "env", "list", "acme/web", "--settings-dir", "settings/verify")).stderr,
    ).toContain("--settings-dir goes with --secrets-dir");
    const empty = harness({ names: [""] });
    expect((await verify(empty, "env", "set", "acme/web", "qa", "--yes")).stderr).toBe(
      "verify env set failed: No variables given. Nothing stored.\n",
    );
  });

  it("refuses a name already a setting or secret variable, and the 101st across the three", async () => {
    const h = harness({ file: "TOKEN=x\nOTHER=y\n" });
    h.settings.set("acme/web/qa/TOKEN", "public");
    const setting = await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "-y");
    expect(setting.stderr).toBe(
      "verify env set failed: TOKEN is already a setting in this environment: remove it there first. Nothing stored.\n",
    );
    h.settings.clear();
    h.secrets.set("acme/web/qa/OTHER", SECRETS[0] ?? "");
    const secret = await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "-y");
    expect(secret.stderr).toBe(
      "verify env set failed: OTHER is already a secret in this environment: remove it there first. Nothing stored.\n",
    );
    expect(h.stored.size).toBe(0);
    // Another environment's variables don't count, and the own secret's old names are replaced.
    h.secrets.clear();
    h.secrets.set("acme/web/prod/TOKEN", "x");
    h.stored.set(
      "acme/web/qa",
      Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`L${i}`, "1"])),
    );
    for (let i = 0; i < 98; i++) h.settings.set(`acme/web/qa/S${i}`, "1");
    expect(
      (await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "-y")).exitCode,
    ).toBe(0);
    expect(h.stored.get("acme/web/qa")).toEqual({ TOKEN: "x", OTHER: "y" });
    h.settings.set("acme/web/qa/S98", "1");
    const over = await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "-y");
    expect(over.stderr).toBe(
      "verify env set failed: An environment holds at most 100 variables, counting its own secret's, its settings and its secret variables. Nothing stored.\n",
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
});

describe("the docker compose store", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-verify-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  /** Saves an environment in `secrets` as `env set` does, through `putVerifyEnvironment`. */
  const save = (secrets: string, environment: string, variables: Record<string, string>) =>
    putVerifyEnvironment(
      {
        environments: secretsDirVerifyEnvStore(secrets),
        settings: settingsDirVerifySettingStore(join(dir, "settings")),
        secrets: secretsDirVerifySecretStore(secrets),
      },
      "acme/web",
      environment,
      variables,
    );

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
    await save(secrets, "staging", { A: "1" });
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
    await expect(save(secrets, "dev", { A: SECRETS[1] ?? "" })).rejects.toThrow();
    expect((await readdir(secrets)).filter((name) => name.includes("__dev."))).toEqual([]);
  });

  it("skips a file removed after it was read, and lists the others", async () => {
    const secrets = join(dir, "verify");
    const store = secretsDirVerifyEnvStore(secrets);
    await save(secrets, "qa", { A: SECRETS[0] ?? "" });
    await save(secrets, "staging", { B: "1" });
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
    await save(secrets, "staging", { A: "1" });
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

describe("lgtmoose verify env var set", () => {
  it("stores a setting from --value, says it's public, and shows where", async () => {
    const h = harness();
    const result = await v(
      h,
      "set",
      "acme/web",
      "staging",
      "API_URL",
      "--value",
      "https://api.staging.example.com",
    );
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(h.settings.get("acme/web/staging/API_URL")).toBe("https://api.staging.example.com");
    expect(h.secrets.size).toBe(0);
    expect(h.out.join("")).toContain(VERIFY_SETTING_WARNING);
    expect(h.asked).toEqual([
      'confirm: Store setting API_URL of environment "staging" for acme/web, shown to anyone who lists it?',
    ]);
    expect(result.stdout).toBe(
      'Stored setting API_URL of environment "staging" for acme/web in /lgtmoose/verify/acme/web/staging/API_URL (us-east-1).\n',
    );
    expect(h.variablesWhere).toEqual([{ region: "us-east-1" }]);
    // Again: replaced, in its own place.
    const again = await v(
      h,
      "set",
      "acme/web",
      "staging",
      "API_URL",
      "--value",
      "https://v2.example.com",
      "--yes",
    );
    expect(again.stdout).toMatch(/^Replaced setting API_URL/);
    expect(h.settings.get("acme/web/staging/API_URL")).toBe("https://v2.example.com");
  });

  it("asks for a setting's value in the open when there's no --value", async () => {
    const h = harness({ names: ["on"] });
    const result = await v(h, "set", "acme/web", "qa", "FLAG", "--yes");
    expect(result.exitCode).toBe(0);
    expect(h.asked).toEqual(["input: Value of FLAG:"]);
    expect(h.settings.get("acme/web/qa/FLAG")).toBe("on");
  });

  it("stores a secret from a hidden prompt, warns about test credentials, and never shows it", async () => {
    const h = harness({ values: [SECRETS[0] ?? ""] });
    const result = await v(h, "set", "acme/web", "qa", "DB_PASSWORD", "--secret");
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(h.secrets.get("acme/web/qa/DB_PASSWORD")).toBe(SECRETS[0]);
    expect(h.settings.size).toBe(0);
    expect(h.out.join("")).toContain(VERIFY_CREDENTIAL_WARNING);
    expect(h.asked).toEqual([
      'confirm: This is a test or staging credential. Store secret DB_PASSWORD of environment "qa" for acme/web?',
      "password: Value of DB_PASSWORD (hidden):",
    ]);
    expect(result.stdout).toBe(
      'Stored secret DB_PASSWORD of environment "qa" for acme/web in lgtmoose/verify/acme/web/qa/DB_PASSWORD (us-east-1). Its value isn\'t shown.\n',
    );
  });

  it("reads a secret from stdin with --value-stdin and --yes, dropping one trailing newline", async () => {
    const h = harness({ stdin: `${SECRETS[1]}\n` });
    const result = await v(
      h,
      "set",
      "acme/web",
      "qa",
      "TOKEN",
      "--secret",
      "--value-stdin",
      "--yes",
    );
    expect(result.exitCode).toBe(0);
    expect(h.secrets.get("acme/web/qa/TOKEN")).toBe(SECRETS[1]);
    expect(h.asked).toEqual([]);
    const crlf = harness({ stdin: "a\nb\r\n" });
    await v(crlf, "set", "acme/web", "qa", "T", "--secret", "--value-stdin", "-y");
    expect(crlf.secrets.get("acme/web/qa/T")).toBe("a\nb");
  });

  it("refuses --value-stdin when stdin is a terminal, before reading or storing anything", async () => {
    for (const secret of [["--secret"], []]) {
      const h = harness({ stdin: "typed\n", stdinTerminal: true });
      const result = await v(h, "set", "acme/web", "qa", "TOKEN", ...secret, "--value-stdin", "-y");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe(
        "verify env var set failed: --value-stdin reads a value piped in, but stdin is a terminal, " +
          "which shows what you type. Pipe the value in, or leave out --value-stdin to be asked for " +
          "it (hidden with --secret). Nothing stored.\n",
      );
      expect(h.out).toEqual([]);
      expect(h.asked).toEqual([]);
      expect(h.secrets.size + h.settings.size).toBe(0);
      expect(h.variablesWhere).toEqual([]);
    }
  });

  it("asks for a secret hidden when stdin is a terminal and --value-stdin isn't given", async () => {
    const h = harness({ values: [SECRETS[1] ?? ""], stdinTerminal: true });
    const result = await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y");
    expect(result.exitCode).toBe(0);
    expect(h.asked).toEqual(["password: Value of TOKEN (hidden):"]);
    expect(h.secrets.get("acme/web/qa/TOKEN")).toBe(SECRETS[1]);
  });

  it("never takes a secret's value from the command line, and never repeats it", async () => {
    const h = harness();
    const result = await v(
      h,
      "set",
      "acme/web",
      "qa",
      "TOKEN",
      "--secret",
      "--value",
      SECRETS[0] ?? "",
      "--yes",
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(
      /^A secret's value is never taken from the command line, which shell history keeps: leave out --value to be asked for it hidden, or pipe it in with --value-stdin\. Nothing stored\.\n/,
    );
    expect(h.secrets.size + h.settings.size).toBe(0);
    expect(h.variablesWhere).toEqual([]);
  });

  it("refuses a VERIFY_LOGIN_ setting before asking anything, and says to add --secret", async () => {
    const h = harness({ values: [SECRETS[0] ?? ""] });
    const result = await v(h, "set", "acme/web", "qa", "VERIFY_LOGIN_PASSWORD", "--value", "x");
    expect(result).toMatchObject({
      exitCode: 1,
      stderr:
        "verify env var set failed: VERIFY_LOGIN_PASSWORD is a sign-in detail, so it's always a secret: add --secret. Nothing stored.\n",
    });
    expect(h.asked).toEqual([]);
    expect(h.settings.size).toBe(0);
    const ok = await v(h, "set", "acme/web", "qa", "VERIFY_LOGIN_PASSWORD", "--secret", "-y");
    expect(ok.exitCode).toBe(0);
    expect(h.secrets.get("acme/web/qa/VERIFY_LOGIN_PASSWORD")).toBe(SECRETS[0]);
  });

  it("refuses what the stores' check refuses: an empty value, and a name stored in another place", async () => {
    const h = harness({ values: ["", SECRETS[0] ?? ""] });
    expect((await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y")).stderr).toBe(
      "verify env var set failed: A secret can't be empty. Nothing stored.\n",
    );
    await v(h, "set", "acme/web", "qa", "TOKEN", "--value", "public", "-y");
    expect((await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y")).stderr).toBe(
      "verify env var set failed: That name is already a setting in this environment: remove it there first. Nothing stored.\n",
    );
    expect(h.secrets.size).toBe(0);
    // The environment's own secret's names, from the legacy store.
    h.stored.set("acme/web/qa", { LEGACY: "1" });
    expect((await v(h, "set", "acme/web", "qa", "LEGACY", "--value", "x", "-y")).stderr).toBe(
      "verify env var set failed: That name is already in the environment's own secret in this environment: remove it there first. Nothing stored.\n",
    );
  });

  it("refuses when verify runs are off or the repository isn't listed, before asking anything", async () => {
    for (const [config, repo, message] of [
      [{ ...CONFIG, verify: { enabled: false } }, "acme/web", "Verify runs are off in"],
      [CONFIG, "acme/api", "acme/api isn't in verify.repos"],
    ] as const) {
      const h = harness({ config });
      const result = await v(h, "set", repo, "qa", "A", "--value", "1");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(message);
      expect(h.asked).toEqual([]);
      expect(h.settings.size).toBe(0);
    }
  });

  it("stores nothing when not confirmed or cancelled", async () => {
    const no = harness({ confirm: false, values: [SECRETS[0] ?? ""] });
    expect(await v(no, "set", "acme/web", "qa", "TOKEN", "--secret")).toMatchObject({
      exitCode: 1,
      stderr: "verify env var set failed: Nothing stored.\n",
    });
    expect(no.asked).toHaveLength(1);
    const cancel = harness({ cancel: true });
    expect(await v(cancel, "set", "acme/web", "qa", "A", "--value", "1")).toMatchObject({
      exitCode: 130,
      stderr: "verify env var set cancelled. Nothing stored.\n",
    });
    expect(no.secrets.size + cancel.settings.size).toBe(0);
  });

  it("refuses bad arguments with the usage", async () => {
    const h = harness();
    const cases: [string[], string][] = [
      [["env", "var", "set", "acme/web", "qa"], "takes the repository, the environment and"],
      [
        ["env", "var", "get", "acme/web", "qa", "A"],
        "Use verify env var set or verify env var unset.",
      ],
      [["env", "var", "set", "acme/web", "Qa", "A"], "Environment names are lowercase"],
      [["env", "var", "set", "acme/web", "qa", "1A"], "A variable's name is letters"],
      [["env", "var", "set", "acme", "qa", "A"], "owner/repo"],
      [
        ["env", "var", "set", "acme/web", "qa", "A", "--value", "1", "--value-stdin", "-y"],
        "not both",
      ],
      [["env", "var", "set", "acme/web", "qa", "A", "--value-stdin"], "--value-stdin needs --yes"],
      [
        ["env", "var", "set", "acme/web", "qa", "A", "--from-file", ".env"],
        "--from-file goes with",
      ],
      [["env", "var", "unset", "acme/web", "qa", "A", "--secret"], "go with verify env var set"],
      [
        ["env", "var", "set", "acme/web", "qa", "A", "--settings-dir", "x"],
        "--settings-dir goes with --secrets-dir",
      ],
    ];
    for (const [argv, message] of cases) {
      const result = await verify(h, ...argv);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain("Usage: lgtmoose verify env");
    }
    expect(h.variablesWhere).toEqual([]);
  });

  it("uses the compose settings directory beside the secrets directory, or --settings-dir", async () => {
    const h = harness();
    const compose = ["--secrets-dir", "deploy/compose/secrets/verify"];
    await v(h, "set", "acme/web", "qa", "A", "--value", "1", "-y", ...compose);
    await v(
      h,
      "set",
      "acme/web",
      "qa",
      "A",
      "--value",
      "1",
      "-y",
      ...compose,
      "--settings-dir",
      "elsewhere",
    );
    expect(h.variablesWhere).toEqual([
      {
        secretsDir: "deploy/compose/secrets/verify",
        settingsDir: "deploy/compose/settings/verify",
      },
      { secretsDir: "deploy/compose/secrets/verify", settingsDir: "elsewhere" },
    ]);
    expect(h.where).toEqual([
      { secretsDir: "deploy/compose/secrets/verify" },
      { secretsDir: "deploy/compose/secrets/verify" },
    ]);
    expect(settingsDirFor("/srv/lgtmoose/secrets/verify", undefined)).toBe(
      "/srv/lgtmoose/settings/verify",
    );
  });
});

describe("lgtmoose verify env var unset", () => {
  it("deletes a setting after asking, and a secret with its recovery window", async () => {
    const h = harness({ values: [SECRETS[0] ?? ""] });
    await v(h, "set", "acme/web", "qa", "FLAG", "--value", "on", "-y");
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y");
    // Not refused for a repository verify.repos no longer lists, as for remove.
    h.deps.files.loadConfig = async () => ({ ...CONFIG, verify: { enabled: false } });
    const setting = await v(h, "unset", "acme/web", "qa", "FLAG");
    expect(setting).toMatchObject({
      exitCode: 0,
      stdout: "Deleted setting FLAG, /lgtmoose/verify/acme/web/qa/FLAG (us-east-1).\n",
    });
    expect(h.asked.at(-1)).toBe(
      "confirm: Delete setting FLAG, /lgtmoose/verify/acme/web/qa/FLAG (us-east-1)?",
    );
    const secret = await v(h, "unset", "acme/web", "qa", "TOKEN", "--yes");
    expect(secret.stdout).toBe(
      "Scheduled secret TOKEN, lgtmoose/verify/acme/web/qa/TOKEN (us-east-1), for deletion in 7 days. It's no longer listed; setting it again before then restores it with the new value.\n",
    );
    expect(h.settings.size + h.secrets.size).toBe(0);
  });

  it("says what isn't there without asking, and points a legacy name at set and remove", async () => {
    const h = harness();
    expect(await v(h, "unset", "acme/web", "qa", "NOPE")).toMatchObject({
      exitCode: 1,
      stderr:
        'verify env var unset failed: NOPE isn\'t a setting or secret variable of environment "qa" for acme/web.\n',
    });
    h.stored.set("acme/web/qa", { OLD: "1" });
    expect((await v(h, "unset", "acme/web", "qa", "OLD")).stderr).toBe(
      'verify env var unset failed: OLD is in environment "qa"\'s own secret, which is set and removed whole: use pnpm lgtmoose verify env set or remove.\n',
    );
    expect(h.asked).toEqual([]);
    expect(h.stored.size).toBe(1);
  });

  it("removes nothing when not confirmed", async () => {
    const h = harness({ confirm: false });
    h.settings.set("acme/web/qa/FLAG", "on");
    expect(await v(h, "unset", "acme/web", "qa", "FLAG")).toMatchObject({
      exitCode: 1,
      stderr: "verify env var unset failed: Nothing removed.\n",
    });
    expect(h.settings.size).toBe(1);
  });
});

describe("lgtmoose verify env list with settings and secret variables", () => {
  it("shows settings with values and secrets by name, labelled, and environments that are only variables", async () => {
    const h = harness({ file: DOTENV, values: [SECRETS[0] ?? ""] });
    await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env", "--yes");
    await v(h, "set", "acme/web", "staging", "API_URL", "--value", "https://x", "-y");
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y");
    h.settings.set("acme/web/qa/NOTE", 'two\nlines "quoted"');
    const result = await verify(h, "env", "list", "acme/web");
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toBe(
      "Verify environments for acme/web (settings with their values; everything else by name only):\n" +
        "  qa:\n" +
        '    setting NOTE = "two\\nlines \\"quoted\\""\n' +
        "    secrets (names only): TOKEN\n" +
        "  staging:\n" +
        "    own secret (names only): DATABASE_URL, STRIPE_KEY, GREETING, EMPTY\n" +
        '    setting API_URL = "https://x"\n',
    );
  });

  it("keeps the names-only heading with secrets alone, and an old environment's line as it was", async () => {
    const h = harness({ file: DOTENV, values: [SECRETS[0] ?? ""] });
    await verify(h, "env", "set", "acme/web", "staging", "--from-file", ".env", "--yes");
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y");
    expect((await verify(h, "env", "list", "acme/web")).stdout).toBe(
      "Verify environments for acme/web (names only; values are never shown):\n" +
        "  qa:\n" +
        "    secrets (names only): TOKEN\n" +
        "  staging: DATABASE_URL, STRIPE_KEY, GREETING, EMPTY\n",
    );
  });

  it("warns and lists the rest when settings or secret variables can't be listed", async () => {
    const memory = memoryVariableStores();
    const variables = {
      settings: {
        ...memory.stores.settings,
        list: async () => {
          throw new Error("AccessDeniedException: not allowed");
        },
      },
      secrets: memory.stores.secrets,
    };
    const h = harness({ file: DOTENV, variables });
    h.stored.set("acme/web/staging", { DATABASE_URL: "x" });
    // A set checks settings and secret variables first, so it stores nothing it couldn't check.
    const set = await verify(h, "env", "set", "acme/web", "qa", "--from-file", ".env", "--yes");
    expect(set.stderr).toContain("AccessDeniedException: not allowed");
    expect(h.stored.has("acme/web/qa")).toBe(false);
    const result = await verify(h, "env", "list", "acme/web");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      "Warning: couldn't list settings: AccessDeniedException: not allowed\n",
    );
    expect(result.stdout).toContain("  staging: DATABASE_URL");
  });
});

describe("settings and secret variables on AWS", () => {
  /** Secrets Manager and SSM Parameter Store, kept in memory, recording what's sent. */
  function aws() {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const secrets = new Map<string, { Key?: string | undefined; Value?: string | undefined }[]>();
    const parameters = new Map<string, string>();
    const sm: VerifySecretsSender = {
      async send(command) {
        sent.push({ name: command.constructor.name, input: command.input as never });
        if (command instanceof CreateSecretCommand) {
          const name = command.input.Name ?? "";
          if (secrets.has(name))
            throw Object.assign(new Error("exists"), { name: "ResourceExistsException" });
          secrets.set(name, command.input.Tags ?? []);
          return {};
        }
        if (command instanceof ListSecretsCommand) {
          return { SecretList: [...secrets.entries()].map(([Name, Tags]) => ({ Name, Tags })) };
        }
        if (command instanceof DeleteSecretCommand) {
          secrets.delete(command.input.SecretId ?? "");
          return {};
        }
        return {};
      },
    };
    const ssm: VerifySettingsSender = {
      async send(command) {
        sent.push({ name: command.constructor.name, input: command.input as never });
        if (command instanceof PutParameterCommand) {
          const existed = parameters.has(command.input.Name ?? "");
          parameters.set(command.input.Name ?? "", command.input.Value ?? "");
          return { Version: existed ? 2 : 1 };
        }
        if (command instanceof GetParametersByPathCommand) {
          const path = `${command.input.Path}/`;
          return {
            Parameters: [...parameters.entries()]
              .filter(([name]) => name.startsWith(path))
              .map(([Name, Value]) => ({ Name, Value, Type: "String" })),
          };
        }
        if (command instanceof DeleteParameterCommand) {
          parameters.delete(command.input.Name ?? "");
          return {};
        }
        return {};
      },
    };
    const variables = {
      settings: awsVerifySettingStore(ssm, "us-east-1"),
      secrets: awsVerifySecretStore(sm, "us-east-1"),
    };
    return { sent, variables, store: awsVerifyEnvStore(sm, "us-east-1"), parameters, secrets };
  }

  it("stores a setting as a String parameter and a secret as its own secret, lists both, and unsets each", async () => {
    const a = aws();
    const h = harness({ store: a.store, variables: a.variables, values: [SECRETS[0] ?? ""] });
    const setting = await v(h, "set", "acme/web", "qa", "API_URL", "--value", "https://x", "-y");
    expect(setting.stdout).toContain("/lgtmoose/verify/acme/web/qa/API_URL (us-east-1)");
    expect(a.sent.find((s) => s.name === PutParameterCommand.name)?.input).toMatchObject({
      Name: "/lgtmoose/verify/acme/web/qa/API_URL",
      Type: "String",
      Value: "https://x",
    });
    const secret = await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y");
    expect(secret.stdout).toContain("lgtmoose/verify/acme/web/qa/TOKEN (us-east-1)");
    expect([...a.secrets.keys()]).toEqual(["lgtmoose/verify/acme/web/qa/TOKEN"]);
    // Nothing from the requests is printed: no value (checked by verify()), no request fields.
    expect(secret.everything).not.toContain("SecretString");
    expect((await verify(h, "env", "list", "acme/web")).stdout).toBe(
      "Verify environments for acme/web (settings with their values; everything else by name only):\n" +
        "  qa:\n" +
        '    setting API_URL = "https://x"\n' +
        "    secrets (names only): TOKEN\n",
    );
    await v(h, "unset", "acme/web", "qa", "API_URL", "-y");
    await v(h, "unset", "acme/web", "qa", "TOKEN", "-y");
    expect(a.sent.find((s) => s.name === DeleteSecretCommand.name)?.input).toEqual({
      SecretId: "lgtmoose/verify/acme/web/qa/TOKEN",
      RecoveryWindowInDays: 7,
    });
    expect(a.parameters.size + a.secrets.size).toBe(0);
  });
});

describe("settings and secret variables under docker compose", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-verify-vars-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function composeHarness(options: Parameters<typeof harness>[0] = {}) {
    const h = harness(options);
    h.deps.store = (at) =>
      secretsDirVerifyEnvStore("secretsDir" in at ? join(dir, at.secretsDir) : "");
    h.deps.variableStores = (at) => {
      if (!("secretsDir" in at)) throw new Error("not compose");
      return {
        settings: settingsDirVerifySettingStore(join(dir, at.settingsDir)),
        secrets: secretsDirVerifySecretStore(join(dir, at.secretsDir)),
      };
    };
    return h;
  }
  const compose = ["--secrets-dir", "compose/secrets/verify"];

  it("writes a setting under settings/verify and a secret under secrets/verify/variables, and lists them", async () => {
    const h = composeHarness({ values: [SECRETS[0] ?? ""] });
    await v(h, "set", "acme/web", "qa", "FLAG", "--value", "on", "-y", ...compose);
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y", ...compose);
    const env = "lgtmoose__verify__acme__web__qa";
    expect(await readFile(join(dir, "compose/settings/verify", env, "FLAG"), "utf8")).toBe("on");
    expect(await readdir(join(dir, "compose/secrets/verify/variables", env))).toEqual(["TOKEN"]);
    const listed = await verify(h, "env", "list", "acme/web", ...compose);
    expect(listed.stdout).toBe(
      "Verify environments for acme/web (settings with their values; everything else by name only):\n" +
        "  qa:\n" +
        '    setting FLAG = "on"\n' +
        "    secrets (names only): TOKEN\n",
    );
    const unset = await v(h, "unset", "acme/web", "qa", "TOKEN", "-y", ...compose);
    expect(unset.stdout).toBe(
      `Deleted secret TOKEN, ${join(dir, "compose/secrets/verify/variables", env, "TOKEN")}.\n`,
    );
  });

  it("names the temporary files an interrupted var set left, never their values", async () => {
    const h = composeHarness({ values: [SECRETS[0] ?? ""] });
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y", ...compose);
    await v(h, "set", "acme/web", "qa", "FLAG", "--value", "on", "-y", ...compose);
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const env = "lgtmoose__verify__acme__web__qa";
    const secretLeft = join(dir, "compose/secrets/verify/variables", env, `.TOKEN.${uuid}.tmp`);
    const settingLeft = join(dir, "compose/settings/verify", env, `.FLAG.${uuid}.tmp`);
    await writeFile(secretLeft, SECRETS[1] ?? "");
    await writeFile(settingLeft, "off");
    const result = await verify(h, "env", "list", "acme/web", ...compose);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      `Warning: ${settingLeft} is left from an interrupted \`var set\` and may hold a value: delete it.\n` +
        `Warning: ${secretLeft} is left from an interrupted \`var set\` and may hold a value: delete it.\n`,
    );
    expect(result.stdout).toContain("secrets (names only): TOKEN\n");
  });

  it("warns and lists the rest when the settings directory can't be read", async () => {
    const h = composeHarness({ values: [SECRETS[0] ?? ""] });
    await v(h, "set", "acme/web", "qa", "TOKEN", "--secret", "-y", ...compose);
    const settings = join(dir, "compose/settings/verify");
    // A file where the directory should be: reading it fails, and not as missing.
    await mkdir(join(dir, "compose/settings"), { recursive: true });
    await writeFile(settings, "");
    const result = await verify(h, "env", "list", "acme/web", ...compose);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(/^Warning: couldn't list settings: .*ENOTDIR/);
    expect(result.stderr).toMatch(
      /\nWarning: couldn't list the settings' temporary files: .*ENOTDIR/,
    );
    expect(result.stdout).toContain("secrets (names only): TOKEN\n");
  });
});
