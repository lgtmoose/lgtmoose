import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DescribeSecretCommand } from "@aws-sdk/client-secrets-manager";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_REMOVED_DESCRIPTION,
  parseDeployConfig,
  parseRepoConfig,
} from "@lgtmoose/config";
import { describe, expect, it, vi } from "vitest";
import {
  UNCHECKED_CREDENTIALS_NOTICE,
  accessDecision,
  authMethodName,
  credentialsCheckRun,
  credentialsNotice,
} from "./access-gate.js";
import {
  awsAuthorCredentials,
  composeAuthorCredentials,
  pullAuthorKind,
} from "./author-credentials.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const claude = {
  id: "claude",
  harness: "claude-code",
  credentials: "personal",
  auth: ["oauth-token", "api-key"],
} as const;
const bedrock = { id: "bedrock", harness: "claude-code", auth: "bedrock" } as const;
const config = parseDeployConfig({ allowedOrgs: ["lgtmoose"], providers: [claude, bedrock] });
const person = { authorId: 7, authorType: "human" as const, fromFork: false };
const log = () => undefined;

describe("credentialsCheckRun", () => {
  const gate = (check_run: string) => parseRepoConfig({ gate: { check_run } }).gate;

  it("follows gate.check_run: required, optional, off", () => {
    expect(credentialsCheckRun(gate("required"), "dev", "moose")).toMatchObject({
      conclusion: "action_required",
      title: "Add your credentials to get a review",
    });
    expect(credentialsCheckRun(gate("optional"), "dev", "moose")?.conclusion).toBe("neutral");
    expect(credentialsCheckRun(gate("off"), "dev", "moose")).toBeUndefined();
    expect(credentialsCheckRun(gate("required"), "dev", undefined)?.summary).toContain(
      "the App's `review` command",
    );
  });
});

describe("credentialsNotice", () => {
  it("names the CLI alone without a dashboard", () => {
    const body = credentialsNotice({
      author: "dev",
      personal: config.providers.filter((p) => p.credentials === "personal"),
      handle: undefined,
      dashboardUrl: undefined,
      reviewedOnShared: false,
    });
    expect(body).toContain(
      "| `claude` | Claude plan token or Anthropic API key | `pnpm lgtmoose auth claude --mine --id claude` (Claude plan token), `pnpm lgtmoose auth api-key --provider anthropic --mine --id claude` (Anthropic API key) |",
    );
    expect(body).toContain("then push or comment the App's `review` command:");
  });

  it("gives one command for each method a provider accepts, and one for a single method", () => {
    const grok = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "access-token", "api-key"],
        },
        { id: "grok", harness: "grok-build", credentials: "personal", auth: "api-key" },
        bedrock,
      ],
    });
    const body = credentialsNotice({
      author: "dev",
      personal: grok.providers.filter((p) => p.credentials === "personal"),
      handle: "moose",
      dashboardUrl: undefined,
      reviewedOnShared: false,
    });
    expect(body).toContain(
      "| `codex` | ChatGPT sign-in, ChatGPT access token or OpenAI API key | `pnpm lgtmoose auth codex --mine --id codex` (ChatGPT sign-in), `pnpm lgtmoose auth codex --access-token --mine --id codex` (ChatGPT access token), `pnpm lgtmoose auth api-key --provider openai --mine --id codex` (OpenAI API key) |",
    );
    expect(body).toContain(
      "| `grok` | Grok Build API key | `pnpm lgtmoose auth grok-build --mine --id grok` |",
    );
  });

  it("says a reviewed commit was reviewed, and that a new review needs their credentials", () => {
    const body = credentialsNotice({
      author: "dev",
      personal: config.providers.filter((p) => p.credentials === "personal"),
      handle: "moose",
      dashboardUrl: undefined,
      reviewedOnShared: false,
      reviewedHead: true,
    });
    expect(body).toContain(
      "**This commit was reviewed; a new review needs @dev's own credentials.**",
    );
    expect(body).not.toContain("hasn't reviewed this pull request yet");
  });

  it("gives the CLI's own command for each harness and auth method, as the dashboard does", () => {
    const mixed = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        { id: "sdk", harness: "agent-sdk", credentials: "personal", auth: "api-key" },
        { id: "codex", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
        { id: "openai", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "token", harness: "codex", credentials: "personal", auth: "access-token" },
        bedrock,
      ],
    });
    const body = credentialsNotice({
      author: "dev",
      personal: mixed.providers.filter((p) => p.credentials === "personal"),
      handle: "moose",
      dashboardUrl: undefined,
      reviewedOnShared: false,
    });
    for (const command of [
      "pnpm lgtmoose auth api-key --provider anthropic --mine --id sdk",
      "pnpm lgtmoose auth codex --mine --id codex",
      "pnpm lgtmoose auth api-key --provider openai --mine --id openai",
      "pnpm lgtmoose auth codex --access-token --mine --id token",
    ]) {
      expect(body).toContain(`\`${command}\``);
    }
    expect(body).not.toContain("auth agent-sdk");
    expect(body).not.toContain("auth claude-code");
  });

  it("has a human name for each personal auth method", () => {
    expect(authMethodName("codex", "chatgpt-login")).toBe("ChatGPT sign-in");
    expect(authMethodName("codex", "api-key")).toBe("OpenAI API key");
    expect(authMethodName("agent-sdk", "api-key")).toBe("Anthropic API key");
    expect(authMethodName("grok-build", "api-key")).toBe("Grok Build API key");
  });
});

describe("accessDecision", () => {
  it("decides missing, review and skip from the lookup", async () => {
    const lookup = (stored: string[]) => ({ stored: async () => stored });
    expect((await accessDecision(config, lookup([]), person, log)).decision).toEqual({
      kind: "missing",
    });
    const mine = await accessDecision(config, lookup(["claude"]), person, log);
    expect(mine).toMatchObject({ decision: { kind: "review" }, userId: 7, legacy: false });
    for (const pr of [
      { ...person, authorType: "bot" as const },
      { ...person, fromFork: true },
      { authorType: "human" as const, fromFork: false },
    ]) {
      expect((await accessDecision(config, lookup([]), pr, log)).decision).toEqual({
        kind: "skip",
      });
    }
  });

  it("goes on as if everything were stored when the lookup fails", async () => {
    const failing = {
      stored: async () => {
        throw new Error("throttled");
      },
    };
    const decided = await accessDecision(config, failing, person, log);
    expect(decided).toMatchObject({ unknown: true, userId: 7, decision: { kind: "review" } });
  });

  it("tries every personal provider under wait when the lookup fails: the first isn't known", async () => {
    const codex = {
      id: "codex",
      harness: "codex",
      credentials: "personal",
      auth: "api-key",
    } as const;
    const waiting = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [claude, codex, bedrock],
      access: { whenLimited: "wait" },
    });
    const failing = {
      stored: async () => {
        throw new Error("throttled");
      },
    };
    const decided = await accessDecision(waiting, failing, person, log);
    expect(decided).toMatchObject({ unknown: true, decision: { kind: "review", shared: [] } });
    const decision = decided.decision as { personal: { id: string }[]; waitWhenLimited: boolean };
    expect(decision.personal.map((p) => p.id)).toEqual(["claude", "codex"]);
    expect(decision.waitWhenLimited).toBe(true);
    // Known: only the first they stored, as before.
    const known = await accessDecision(
      waiting,
      { stored: async () => ["codex", "claude"] },
      person,
      log,
    );
    expect((known.decision as { personal: { id: string }[] }).personal.map((p) => p.id)).toEqual([
      "claude",
    ]);
  });

  it("decides nothing for a deployment without personal providers", async () => {
    const plain = parseDeployConfig({ allowedOrgs: ["lgtmoose"], providers: [bedrock] });
    const decided = await accessDecision(plain, undefined, person, log);
    expect(decided.decision).toMatchObject({ kind: "review", personal: [], notice: false });
    expect(await accessDecision(undefined, undefined, person, log)).toMatchObject({
      decision: { kind: "review", personal: [] },
    });
  });
});

describe("pullAuthorKind", () => {
  it("names a person only from the base repository, with a user ID", () => {
    expect(pullAuthorKind(person)).toEqual({ kind: "person", userId: 7 });
    expect(pullAuthorKind({ authorId: 7, authorType: "human" })).toEqual({ kind: "fork" });
    expect(pullAuthorKind({ ...person, authorId: 0 })).toEqual({ kind: "bot" });
  });
});

describe("awsAuthorCredentials", () => {
  function describer(secrets: Record<string, object | "throttled">) {
    const asked: string[] = [];
    const send = async (command: DescribeSecretCommand) => {
      const name = command.input.SecretId ?? "";
      asked.push(name);
      const found = secrets[name];
      if (found === "throttled") {
        throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
      }
      if (found === undefined) {
        throw Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
      }
      return { $metadata: {}, ...found };
    };
    return { send, asked };
  }

  it("counts a described secret, not a missing, deleted or tombstoned one", async () => {
    const { send, asked } = describer({
      "lgtmoose/person/7/claude": {},
      "lgtmoose/person/7/codex": { DeletedDate: new Date() },
      "lgtmoose/person/7/cursor": { Description: PERSON_REMOVED_DESCRIPTION },
    });
    const lookup = awsAuthorCredentials(send);
    expect(await lookup.stored(7, ["claude", "codex", "cursor", "gone"])).toEqual(["claude"]);
    // One stored as the first account is never looked for as another (NIC-2618).
    const others = (id: string) => [2, 3, 4, 5].map((n) => `lgtmoose/person/7/${id}/${n}`);
    expect(asked.sort()).toEqual(
      [
        "lgtmoose/person/7/claude",
        "lgtmoose/person/7/codex",
        "lgtmoose/person/7/cursor",
        "lgtmoose/person/7/gone",
        ...["codex", "cursor", "gone"].flatMap(others),
      ].sort(),
    );
  });

  it("counts a person's accounts, and finds one stored past the first alone (NIC-2618)", async () => {
    const { send } = describer({
      "lgtmoose/person/7/claude": {},
      "lgtmoose/person/7/claude/3": {},
      "lgtmoose/person/7/claude/4": { Description: PERSON_REMOVED_DESCRIPTION },
      "lgtmoose/person/7/codex": { Description: PERSON_REMOVED_DESCRIPTION },
      "lgtmoose/person/7/codex/2": { VersionIdsToStages: { v2: ["AWSCURRENT"] } },
      "lgtmoose/person/7/grok": {},
      "lgtmoose/person/7/grok/5": "throttled",
      // Another person's.
      "lgtmoose/person/8/claude/2": {},
    });
    const lookup = awsAuthorCredentials(send);
    expect(await lookup.accounts(7, "claude")).toBe(2);
    expect(await lookup.accounts(7, "codex")).toBe(1);
    expect(await lookup.accounts(7, "gone")).toBe(0);
    await expect(lookup.accounts(7, "grok")).rejects.toThrow();
    expect(await lookup.stored(7, ["claude", "codex", "gone"])).toEqual(["claude", "codex"]);
    expect(await lookup.current(7, "codex")).toBe("none");
    expect(await lookup.current(7, "codex", 2)).toMatchObject({ currentVersion: "v2" });
  });

  it("looks for the legacy provider's token at its old name too", async () => {
    const { send } = describer({ "lgtmoose/person/7": {} });
    expect(await awsAuthorCredentials(send).stored(7, [LEGACY_PERSONAL_PROVIDER_ID])).toEqual([
      LEGACY_PERSONAL_PROVIDER_ID,
    ]);
  });

  it("looks at the old name only when the per-provider secret doesn't exist, as the broker does", async () => {
    const own = (userId: number) => `lgtmoose/person/${userId}/${LEGACY_PERSONAL_PROVIDER_ID}`;
    const { send, asked } = describer({
      [own(7)]: { Description: PERSON_REMOVED_DESCRIPTION },
      "lgtmoose/person/7": {},
      [own(8)]: { DeletedDate: new Date() },
      "lgtmoose/person/8": {},
    });
    const lookup = awsAuthorCredentials(send);
    // Removed, or scheduled for deletion: not stored, whatever the old name holds.
    expect(await lookup.stored(7, [LEGACY_PERSONAL_PROVIDER_ID])).toEqual([]);
    expect(await lookup.stored(8, [LEGACY_PERSONAL_PROVIDER_ID])).toEqual([]);
    expect(asked).not.toContain("lgtmoose/person/7");
    expect(asked).not.toContain("lgtmoose/person/8");
  });

  it("says which version is stored, and when the person stored it (NIC-2564)", async () => {
    const { send } = describer({
      "lgtmoose/person/7/codex": {
        VersionIdsToStages: { old: ["AWSPREVIOUS"], new: ["AWSCURRENT"] },
        Tags: [
          { Key: "lgtmoose:auth", Value: "chatgpt-login" },
          // Another version than the current one: a refresh was stored since.
          { Key: "lgtmoose:first-stored", Value: "0123456789ab/2026-01-02T00:00:00.000Z/old" },
        ],
      },
      "lgtmoose/person/7/cursor": { Description: PERSON_REMOVED_DESCRIPTION },
    });
    const lookup = awsAuthorCredentials(send);
    expect(await lookup.current(7, "codex")).toEqual({
      currentVersion: "new",
      auth: "chatgpt-login",
      personStoredAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    expect(await lookup.current(7, "cursor")).toBe("none");
    expect(await lookup.current(7, "gone")).toBe("none");
  });

  it("throws when Secrets Manager doesn't answer, rather than say nothing is stored", async () => {
    const { send } = describer({ "lgtmoose/person/7/claude": "throttled" });
    await expect(awsAuthorCredentials(send).stored(7, ["claude"])).rejects.toThrow("Rate exceeded");
  });
});

describe("composeAuthorCredentials", () => {
  it("counts one whose files the runner can't read, and the person's others (NIC-2564)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-person-"));
    const read = vi.mocked(readFile);
    const real = read.getMockImplementation()!;
    // Mocked, since tests that run as root can read anything.
    read.mockImplementation(async (...args) => {
      if (typeof args[0] === "string" && args[0].includes("__a"))
        throw Object.assign(new Error("no"), { code: "EACCES" });
      return real(...args);
    });
    try {
      for (const id of ["a", "b"]) {
        await writeFile(join(dir, `lgtmoose__person__7__${id}`), "token\n");
        await writeFile(join(dir, `lgtmoose__person__7__${id}.auth`), "oauth-token");
      }
      const lookup = composeAuthorCredentials(dir);
      expect(await lookup.stored(7, ["a", "b"])).toEqual(["a", "b"]);
      expect(await lookup.current(7, "a")).toEqual({ currentSince: expect.any(Date) });
      expect(await lookup.current(7, "b")).toMatchObject({ auth: "oauth-token" });
      // Any other failure is still one: the lookup can't tell.
      read.mockRejectedValueOnce(Object.assign(new Error("I/O"), { code: "EIO" }));
      await expect(lookup.current(7, "b")).rejects.toThrow("I/O");
    } finally {
      read.mockImplementation(real);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("counts a non-empty file in the person secrets directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-person-"));
    try {
      await writeFile(join(dir, "lgtmoose__person__7__claude"), "token\n");
      await writeFile(join(dir, "lgtmoose__person__7__codex"), "");
      await writeFile(join(dir, "lgtmoose__person__8"), "token\n");
      await mkdir(join(dir, "lgtmoose__person__7__dir"));
      const lookup = composeAuthorCredentials(dir);
      expect(await lookup.stored(7, ["claude", "codex", "dir", "none"])).toEqual(["claude"]);
      expect(await lookup.stored(8, [LEGACY_PERSONAL_PROVIDER_ID, "claude"])).toEqual([
        LEGACY_PERSONAL_PROVIDER_ID,
      ]);
      // An empty per-provider file is there: the old name isn't looked at, as the broker reads it.
      await writeFile(join(dir, `lgtmoose__person__9__${LEGACY_PERSONAL_PROVIDER_ID}`), "");
      await writeFile(join(dir, "lgtmoose__person__9"), "token\n");
      expect(await lookup.stored(9, [LEGACY_PERSONAL_PROVIDER_ID])).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it("doesn't tell an author to push, which does nothing on a draft", () => {
  expect(UNCHECKED_CREDENTIALS_NOTICE).toMatch(/they can add one, then ask for a review\.$/);
});
