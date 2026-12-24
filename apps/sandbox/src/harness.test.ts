import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as HarnessModule from "@lgtmoose/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHarness, withTuning } from "./harness.js";

// The harnesses keep their options private, so this records what each harness that takes effort
// was built with and still builds the real one.
const built = vi.hoisted(
  () =>
    [] as {
      id: string;
      options: { effort?: unknown; onReadCheck?: (check: HarnessModule.CodexReadCheck) => void };
    }[],
);
vi.mock("@lgtmoose/harness", async (importOriginal) => {
  const real = await importOriginal<typeof HarnessModule>();
  class ClaudeCodeHarness extends real.ClaudeCodeHarness {
    constructor(options: ConstructorParameters<typeof real.ClaudeCodeHarness>[0]) {
      super(options);
      built.push({ id: this.id, options });
    }
  }
  class AgentSdkHarness extends real.AgentSdkHarness {
    constructor(options: ConstructorParameters<typeof real.AgentSdkHarness>[0]) {
      super(options);
      built.push({ id: this.id, options });
    }
  }
  class CodexHarness extends real.CodexHarness {
    constructor(options: ConstructorParameters<typeof real.CodexHarness>[0]) {
      super(options);
      built.push({ id: this.id, options });
    }
  }
  return { ...real, ClaudeCodeHarness, AgentSdkHarness, CodexHarness };
});

const transcripts: HarnessModule.TranscriptStore = { put: () => Promise.resolve() };
const noRefresh = () => Promise.resolve();
const noLog = () => undefined;
const dirs: string[] = [];

afterEach(async () => {
  built.length = 0;
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A directory holding an executable `claude`, for the agent-sdk harness's PATH lookup. */
async function claudeOnPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lgtmoose-sandbox-harness-"));
  dirs.push(dir);
  await writeFile(join(dir, "claude"), "#!/bin/sh\n");
  await chmod(join(dir, "claude"), 0o755);
  return dir;
}

describe("buildHarness", () => {
  it.each(["claude-code", "agent-sdk"])("passes the provider's effort to %s", async (harness) => {
    vi.stubEnv("PATH", await claudeOnPath());
    const effort = { fast: "medium", standard: "max" } as const;
    const result = buildHarness({ harness, effort }, {}, transcripts, noRefresh, tmpdir(), noLog);
    expect(result.id).toBe(harness);
    expect(built).toEqual([{ id: harness, options: expect.objectContaining({ effort }) }]);
  });

  it("passes the provider's effort to codex (NIC-1853)", () => {
    const effort = { fast: "medium" } as const;
    const result = buildHarness(
      { harness: "codex", effort },
      {},
      transcripts,
      noRefresh,
      tmpdir(),
      noLog,
    );
    expect(result.id).toBe("codex");
    expect(built).toEqual([{ id: "codex", options: expect.objectContaining({ effort }) }]);
  });

  it("builds codex without effort when the provider sets none", () => {
    buildHarness({ harness: "codex" }, {}, transcripts, noRefresh, tmpdir(), noLog);
    expect(built).toEqual([
      { id: "codex", options: expect.not.objectContaining({ effort: expect.anything() }) },
    ]);
  });
});

it("logs a Codex review's read check as one line of counts and flags (NIC-2141)", () => {
  const logged: unknown[] = [];
  buildHarness({ harness: "codex" }, {}, transcripts, noRefresh, tmpdir(), (...line) => {
    logged.push(line);
  });
  const check = {
    outcome: "miss",
    commands: 2,
    files: 3,
    changedDirectory: true,
  } as const;
  built[0]?.options.onReadCheck?.(check);
  expect(logged).toEqual([["codex read check", check]]);
});

describe("withTuning (NIC-1469)", () => {
  const env = { harness: "claude-code", effort: { standard: "low" } } as const;

  it("takes the input's effort over the task definition's", () => {
    expect(withTuning(env, { models: {}, effort: { deep: "max" } })).toEqual({
      harness: "claude-code",
      effort: { deep: "max" },
    });
  });

  it("drops the task definition's effort when the input's tuning sets none", () => {
    expect(withTuning(env, { models: {} })).toEqual({ harness: "claude-code" });
  });

  it("keeps the task definition's without tuning", () => {
    expect(withTuning(env, undefined)).toBe(env);
  });
});
