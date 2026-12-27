import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_SETUP_TIMEOUT_MS } from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { z } from "zod";
import { HarnessError } from "../harness.js";
import type * as Process from "../process.js";
import { runProcess } from "../process.js";
import { FakeClaude, resultLine, waitGone, type FakeResponse } from "../testing/fake-claude.js";
import { MemoryTranscriptStore, type TranscriptStore } from "../transcript.js";
import { ClaudeCodeHarness, SHARED_TURN_NOTE, type ClaudeCodeHarnessOptions } from "./adapter.js";
import { ALLOWED_TOOLS, DISALLOWED_TOOLS } from "./policy.js";
import type * as Session from "./session.js";
import { prepareClaudeSession } from "./session.js";

// Records each run's time limit; the real process still runs.
vi.mock("../process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Process>();
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});
// Passes through to the real setup unless a test delays it.
vi.mock("./session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Session>();
  return { ...actual, prepareClaudeSession: vi.fn(actual.prepareClaudeSession) };
});

const API_KEY = "sk-ant-api03-test-key-0123456789";
const schema = z.object({
  findings: z.array(z.object({ path: z.string(), line: z.number().int(), message: z.string() })),
});
const finding = { path: "src/a.ts", line: 3, message: "Off by one." };

let fake: FakeClaude | undefined;
let cwd: string;
let store: MemoryTranscriptStore;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "lgtmoose-harness-cwd-"));
  store = new MemoryTranscriptStore();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(prepareClaudeSession).mockReset();
  vi.mocked(runProcess).mockReset();
  await fake?.destroy();
  fake = undefined;
  await rm(cwd, { recursive: true, force: true });
});

async function harnessFor(
  responses: FakeResponse[],
  options: Partial<ClaudeCodeHarnessOptions> = {},
): Promise<ClaudeCodeHarness> {
  fake = await FakeClaude.create(responses);
  return new ClaudeCodeHarness({
    transcripts: store,
    binaryPath: fake.binaryPath,
    env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: API_KEY, GITHUB_TOKEN: "ghs_not_for_you" },
    killGraceMs: 200,
    ...options,
  });
}

function run<T>(
  harness: ClaudeCodeHarness,
  overrides: {
    schema?: z.ZodType<T>;
    mustTouch?: readonly string[];
    mustSearch?: readonly string[];
  } = {},
) {
  return harness.run({
    prompt: "Review the batch.",
    cwd,
    schema: overrides.schema ?? (schema as unknown as z.ZodType<T>),
    model: "sonnet",
    timeoutMs: 10_000,
    runId: "run-1",
    ...(overrides.mustTouch === undefined ? {} : { mustTouch: overrides.mustTouch }),
    ...(overrides.mustSearch === undefined ? {} : { mustSearch: overrides.mustSearch }),
  });
}

/** A stream-json assistant turn with one tool call. */
function toolLine(name: string, input: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] },
  };
}

/** The values that follow `--effort` on a command line. */
function effortOf(argv: string[]): string[] {
  return argv.flatMap((arg, i) => (arg === "--effort" ? [argv[i + 1] ?? ""] : []));
}

async function failure(promise: Promise<unknown>): Promise<HarnessError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HarnessError);
  return error as HarnessError;
}

function flagValues(argv: string[], flag: string): string[] {
  const start = argv.indexOf(flag);
  if (start < 0) return [];
  const values: string[] = [];
  for (const arg of argv.slice(start + 1)) {
    if (arg.startsWith("--")) break;
    values.push(arg);
  }
  return values;
}

describe("ClaudeCodeHarness", () => {
  it("starts the deadline after setup", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    const setup = vi.mocked(prepareClaudeSession);
    const real = setup.getMockImplementation()!;
    // The clock stands still except while setup runs, which takes half the time limit, so the
    // test doesn't depend on how fast the machine is.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    setup.mockImplementationOnce(async (...args) => {
      now += 5_000;
      return real(...args);
    });
    const result = await run(harness);
    expect(result.output).toEqual({ findings: [] });
    // The whole limit, with none of setup's time taken off.
    expect(vi.mocked(runProcess).mock.lastCall![0].timeoutMs).toBe(10_000);
  });

  it("fails as timeout when setup passes its own limit", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Setup never finishes; its limit passes while it runs.
    vi.mocked(prepareClaudeSession).mockImplementationOnce(() => {
      vi.advanceTimersByTime(HARNESS_SETUP_TIMEOUT_MS);
      return new Promise(() => {});
    });
    const error = await failure(run(harness));
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("Setting up the run took longer");
    expect(runProcess).not.toHaveBeenCalled();
  });

  it("returns the validated structured output, usage and transcript key", async () => {
    const harness = await harnessFor([
      {
        lines: [
          { type: "system", subtype: "init", tools: ["Read"] },
          resultLine({ structured_output: { findings: [finding] } }),
        ],
      },
    ]);
    const result = await run(harness);
    expect(harness.id).toBe("claude-code");
    expect(result.output).toEqual({ findings: [finding] });
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      costUsd: 0.25,
    });
    expect(result.transcriptKey).toBe("transcripts/run-1/1.jsonl");
    expect(result.transcriptKeys).toEqual(["transcripts/run-1/1.jsonl"]);
    const transcript = store.objects.get("transcripts/run-1/1.jsonl") ?? "";
    expect(transcript).toContain('"subtype":"init"');
    expect(transcript).toContain('"type":"lgtmoose_harness"');
  });

  it("runs claude -p in the checkout with read-only tools, the prompt on stdin", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    await run(harness);
    const [call] = await (fake as FakeClaude).calls();
    if (!call) throw new Error("claude wasn't called");
    const argv = call.argv;
    expect(call.stdin).toBe("Review the batch.");
    expect(call.cwd).toBe(await realpath(cwd));
    expect(argv[0]).toBe("-p");
    expect(flagValues(argv, "--output-format")).toEqual(["stream-json"]);
    expect(argv).toContain("--verbose");
    expect(argv).toContain("--restricted");
    expect(flagValues(argv, "--model")).toEqual(["sonnet"]);
    expect(flagValues(argv, "--tools")).toEqual(["Read,Grep,Glob,Bash"]);
    expect(flagValues(argv, "--allowedTools")).toEqual(ALLOWED_TOOLS);
    expect(flagValues(argv, "--disallowedTools")).toEqual(DISALLOWED_TOOLS);
    expect(flagValues(argv, "--permission-mode")).toEqual(["dontAsk"]);
    expect(flagValues(argv, "--permission-prompts")).toEqual(["none"]);
    expect(argv).toContain("--strict-mcp-config");
    expect(flagValues(argv, "--mcp-config")).toEqual(['{"mcpServers":{}}']);
    expect(argv).toContain("--disable-slash-commands");
    expect(flagValues(argv, "--session-id")[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(argv).not.toContain("--resume");

    const jsonSchema = JSON.parse(flagValues(argv, "--json-schema")[0] ?? "{}") as Record<
      string,
      unknown
    >;
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.$schema).toBeUndefined();
    expect(jsonSchema.required).toEqual(["findings"]);

    const settings = JSON.parse(flagValues(argv, "--settings")[0] ?? "{}") as {
      permissions: {
        allow: string[];
        deny: string[];
        blockReadsOutsideWorkingDirectories: boolean;
      };
      hooks: { PreToolUse: { matcher: string }[] };
    };
    expect(settings.permissions.allow).toEqual(ALLOWED_TOOLS);
    expect(settings.permissions.deny).toEqual(DISALLOWED_TOOLS);
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.hooks.PreToolUse[0]?.matcher).toBe("Bash");
  });

  it("gives the CLI only the credential and settings it needs, in a home it removes", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    await run(harness);
    const [call] = await (fake as FakeClaude).calls();
    if (!call) throw new Error("claude wasn't called");
    const env = call.env;
    expect(env.ANTHROPIC_API_KEY).toBe(API_KEY);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.HOME).toMatch(/lgtmoose-claude-/);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(env.HOME ?? "", ".claude"));
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
    expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("0");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(existsSync(env.HOME ?? "/nonexistent")).toBe(false);
    const allowed = new Set([
      "PATH",
      "ANTHROPIC_API_KEY",
      "HOME",
      "CLAUDE_CONFIG_DIR",
      "TMPDIR",
      "PWD",
      "SHLVL",
      "_",
    ]);
    const extra = Object.keys(env).filter(
      (name) =>
        !allowed.has(name) &&
        !name.startsWith("CLAUDE_CODE_") &&
        !name.startsWith("DISABLE_") &&
        !name.startsWith("GIT_") &&
        name !== "PAGER" &&
        // macOS adds this to every process. The harness doesn't pass it.
        name !== "__CF_USER_TEXT_ENCODING",
    );
    expect(extra).toEqual([]);
  });

  it("can turn on the subprocess environment scrub", async () => {
    const harness = await harnessFor(
      [{ lines: [resultLine({ structured_output: { findings: [] } })] }],
      { scrubSubprocessEnv: true, maxTurns: 40 },
    );
    await run(harness);
    const [call] = await (fake as FakeClaude).calls();
    expect(call?.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    expect(flagValues(call?.argv ?? [], "--max-turns")).toEqual(["40"]);
  });

  it("asks in the prompt when the schema isn't an object, and parses a fenced answer", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ result: '```json\n["a", "b"]\n```' })] },
    ]);
    const result = await run(harness, { schema: z.array(z.string()) });
    expect(result.output).toEqual(["a", "b"]);
    const [call] = await (fake as FakeClaude).calls();
    expect(call?.argv).not.toContain("--json-schema");
    expect(call?.stdin).toContain("Reply with only a JSON value that matches this JSON Schema");
  });

  it("reads an unfenced answer after prose without a repair turn (NIC-2565)", async () => {
    const answer = JSON.stringify({ findings: [finding] });
    const harness = await harnessFor([
      { lines: [resultLine({ result: `I read the callers.\n\n${answer}` })] },
    ]);
    expect((await run(harness)).output).toEqual({ findings: [finding] });
    expect(await (fake as FakeClaude).calls()).toHaveLength(1);
  });

  it("makes one repair retry in the same session, with the validation errors", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [{ path: "a.ts", line: 1.5 }] } })] },
      // Claude Code restores the session's cost on resume: 0.40 includes the first 0.25.
      { lines: [resultLine({ structured_output: { findings: [finding] }, total_cost_usd: 0.4 })] },
    ]);
    const result = await run(harness);
    expect(result.output).toEqual({ findings: [finding] });
    expect(result.transcriptKey).toBe("transcripts/run-1/2.jsonl");
    expect(result.transcriptKeys).toEqual([
      "transcripts/run-1/1.jsonl",
      "transcripts/run-1/2.jsonl",
    ]);
    expect(result.usage?.inputTokens).toBe(200);
    expect(result.usage?.costUsd).toBe(0.4);

    const [first, second] = await (fake as FakeClaude).calls();
    const sessionId = flagValues(first?.argv ?? [], "--session-id")[0];
    expect(flagValues(second?.argv ?? [], "--resume")).toEqual([sessionId]);
    expect(second?.argv).not.toContain("--session-id");
    expect(second?.stdin).toContain("did not match the required JSON schema");
    expect(second?.stdin).toContain("findings[0].line");
    expect(second?.stdin).toContain("findings[0].message");
  });

  it("repairs when the CLI ran out of structured output retries", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ subtype: "error_max_structured_output_retries", is_error: true })] },
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    expect((await run(harness)).output).toEqual({ findings: [] });
  });

  it("fails with invalid_output after the repair retry fails too", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: "none" } })] },
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.message).toContain("findings");
    expect(error.transcriptKeys).toEqual([
      "transcripts/run-1/1.jsonl",
      "transcripts/run-1/2.jsonl",
    ]);
    expect(await (fake as FakeClaude).calls()).toHaveLength(2);
  });

  it("fails with invalid_output when the text answer isn't JSON, twice", async () => {
    const harness = await harnessFor([{ lines: [resultLine({ result: "Looks good to me!" })] }]);
    const error = await failure(run(harness, { schema: z.array(z.string()) }));
    expect(error.kind).toBe("invalid_output");
    const [, second] = await (fake as FakeClaude).calls();
    expect(second?.stdin).toContain("wasn't valid JSON");
  });

  it("refuses output that contains the credential, without a retry", async () => {
    const harness = await harnessFor([
      {
        lines: [
          resultLine({
            structured_output: { findings: [{ ...finding, message: `key is ${API_KEY}` }] },
          }),
        ],
      },
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.message).not.toContain(API_KEY);
    expect(await (fake as FakeClaude).calls()).toHaveLength(1);
    expect(store.objects.get("transcripts/run-1/1.jsonl")).not.toContain(API_KEY);
  });

  it("refuses output with the credential split over lines", async () => {
    const split = `${API_KEY.slice(0, 8)}\n${API_KEY.slice(8)}`;
    const harness = await harnessFor([
      {
        lines: [resultLine({ structured_output: { findings: [{ ...finding, message: split }] } })],
      },
    ]);
    expect((await failure(run(harness))).kind).toBe("invalid_output");
    const transcript = store.objects.get("transcripts/run-1/1.jsonl") ?? "";
    expect(transcript).toContain("lgtmoose_withheld");
    expect(transcript).not.toContain(API_KEY.slice(8));
  });

  it("withholds a cut-off transcript line that holds a split credential", async () => {
    // A killed run can leave half a stream-json line: not JSON, with the key split by `\n`.
    const partial = `{"type":"assistant","message":"${API_KEY.slice(0, 8)}\\n${API_KEY.slice(8)}`;
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })], stdout: partial },
    ]);
    await run(harness).catch(() => undefined);
    const transcript = store.objects.get("transcripts/run-1/1.jsonl") ?? "";
    expect(transcript).toContain("lgtmoose_withheld");
    expect(transcript).not.toContain(API_KEY.slice(8));
  });

  it("redacts the credential from transcripts and errors", async () => {
    const harness = await harnessFor([
      {
        lines: [{ type: "assistant", text: `I found ${API_KEY}` }],
        stderr: `fatal: bad key ${API_KEY}`,
        exitCode: 1,
      },
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("process");
    expect(error.message).toContain("fatal: bad key ***");
    expect(error.message).not.toContain(API_KEY);
    const transcript = store.objects.get("transcripts/run-1/1.jsonl") ?? "";
    expect(transcript).toContain("I found ***");
    expect(transcript).not.toContain(API_KEY);
  });

  it("kills the whole process tree on timeout", async () => {
    const harness = await harnessFor([{ grandchild: true, hang: true }]);
    const started = Date.now();
    const error = await failure(
      harness.run({ prompt: "p", cwd, schema, model: "sonnet", timeoutMs: 2_500, runId: "slow" }),
    );
    expect(error.kind).toBe("timeout");
    // Setup spends part of the 2.5s budget before the process timer starts, then the fake ignores
    // SIGTERM and this harness's grace is 200ms (the default grace is 5s). The run has to outlast
    // the timeout by most of that grace, and it must finish well short of the default grace.
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2_500 + 200 - 50);
    expect(elapsed).toBeLessThan(6_000);
    expect(await waitGone((fake as FakeClaude).pid("child"))).toBe(true);
    expect(await waitGone((fake as FakeClaude).pid("grandchild"))).toBe(true);
    expect(error.transcriptKeys).toEqual(["transcripts/slow/1.jsonl"]);
    expect(store.objects.get("transcripts/slow/1.jsonl")).toContain('"stopped":"timeout"');
  }, 15_000);

  it("kills processes the CLI leaves behind when it exits", async () => {
    const harness = await harnessFor([
      { grandchild: true, lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    await run(harness);
    expect(await waitGone((fake as FakeClaude).pid("grandchild"))).toBe(true);
  });

  it("fails with auth before starting the CLI when there's no credential", async () => {
    const harness = await harnessFor([{}], { env: { PATH: process.env.PATH } });
    const error = await failure(run(harness));
    expect(error.kind).toBe("auth");
    expect(await (fake as FakeClaude).calls()).toHaveLength(0);
  });

  it("stops early with auth when the API keeps rejecting the credential", async () => {
    const retry = {
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      error: "authentication_failed",
    };
    const harness = await harnessFor([{ lines: [retry, retry], hang: true }]);
    const started = Date.now();
    const error = await failure(run(harness));
    expect(error.kind).toBe("auth");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("fails with auth when the result reports HTTP 401", async () => {
    const harness = await harnessFor([
      {
        lines: [resultLine({ subtype: "success", is_error: true, api_error_status: 401 })],
        exitCode: 1,
      },
    ]);
    expect((await failure(run(harness))).kind).toBe("auth");
  });

  it("fails with process when the CLI reports an error", async () => {
    const harness = await harnessFor([
      {
        lines: [resultLine({ subtype: "error_max_turns", is_error: true, result: "Out of turns" })],
        exitCode: 1,
      },
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("process");
    expect(error.message).toContain("error_max_turns");
  });

  it("fails with process when the binary is missing", async () => {
    const harness = await harnessFor([{}], { binaryPath: join(cwd, "no-such-claude") });
    const error = await failure(run(harness));
    expect(error.kind).toBe("process");
    expect(error.message).toContain("Could not start claude");
  });

  it("fails with transcript when the transcript can't be saved", async () => {
    const broken: TranscriptStore = { put: () => Promise.reject(new Error("S3 is down")) };
    const harness = await harnessFor(
      [{ lines: [resultLine({ structured_output: { findings: [] } })] }],
      { transcripts: broken },
    );
    const error = await failure(run(harness));
    expect(error.kind).toBe("transcript");
    expect(error.transcriptKeys).toEqual([]);
  });

  it("uses a random run id when none is given", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    const result = await harness.run({ prompt: "p", cwd, schema, model: "m", timeoutMs: 10_000 });
    expect(result.transcriptKey).toMatch(/^transcripts\/[0-9a-f-]{36}\/1\.jsonl$/);
  });

  it("sets the thinking cap on the shared turn, the diff turn and the repair", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
      { lines: [resultLine({ structured_output: { findings: [{ path: "a.ts", line: 1.5 }] } })] },
      { lines: [resultLine({ structured_output: { findings: [finding] } })] },
    ]);
    await harness.run({
      prompt: "Review the batch.",
      shared: "Shared conventions.",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      thinkingTokens: 2000,
    });
    const calls = await (fake as FakeClaude).calls();
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.env.MAX_THINKING_TOKENS).toBe("2000");
  });

  it("passes the tier's --effort on the shared turn, the diff turn and the repair", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
      { lines: [resultLine({ structured_output: { findings: [{ path: "a.ts", line: 1.5 }] } })] },
      { lines: [resultLine({ structured_output: { findings: [finding] } })] },
    ]);
    await harness.run({
      prompt: "Review the batch.",
      shared: "Shared conventions.",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      tier: "deep",
    });
    const calls = await (fake as FakeClaude).calls();
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(effortOf(call.argv)).toEqual(["xhigh"]);
  });

  it.each([
    ["fast", "low"],
    ["standard", "high"],
    ["deep", "xhigh"],
    [undefined, "high"],
  ] as const)("passes --effort %s as %s by default", async (tier, effort) => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    await harness.run({
      prompt: "p",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      ...(tier === undefined ? {} : { tier }),
    });
    const [call] = await (fake as FakeClaude).calls();
    expect(effortOf(call!.argv)).toEqual([effort]);
  });

  it("passes the provider's effort for a tier it sets, and the default for one it doesn't", async () => {
    const harness = await harnessFor(
      [
        { lines: [resultLine({ structured_output: { findings: [] } })] },
        { lines: [resultLine({ structured_output: { findings: [] } })] },
      ],
      { effort: { standard: "max" } },
    );
    await harness.run({ prompt: "p", cwd, schema, model: "m", timeoutMs: 10_000 });
    await harness.run({ prompt: "p", cwd, schema, model: "m", timeoutMs: 10_000, tier: "fast" });
    const calls = await (fake as FakeClaude).calls();
    expect(calls.map((call) => effortOf(call.argv))).toEqual([["max"], ["low"]]);
  });

  it("leaves thinking uncapped when no cap is set", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    await run(harness);
    const [call] = await (fake as FakeClaude).calls();
    expect(call?.env.MAX_THINKING_TOKENS).toBeUndefined();
  });

  it("sends the shared context first, then resumes with the diff, and adds the usage", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
      {
        lines: [
          resultLine({
            structured_output: { findings: [finding] },
            total_cost_usd: 0.4,
            usage: {
              input_tokens: 10,
              output_tokens: 30,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 4,
            },
          }),
        ],
      },
    ]);
    const result = await harness.run({
      prompt: "Review the batch.",
      system: "# Role",
      shared: "Shared conventions.",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      runId: "run-1",
    });
    expect(result.output).toEqual({ findings: [finding] });
    expect(result.usage).toEqual({
      inputTokens: 110,
      outputTokens: 50,
      cacheReadTokens: 85,
      cacheWriteTokens: 11,
      costUsd: 0.4,
    });
    expect(result.transcriptKeys).toEqual([
      "transcripts/run-1/1.jsonl",
      "transcripts/run-1/2.jsonl",
    ]);
    const [first, second] = await (fake as FakeClaude).calls();
    const sessionId = flagValues(first?.argv ?? [], "--session-id")[0];
    expect(first?.argv).not.toContain("--resume");
    expect(flagValues(second?.argv ?? [], "--resume")).toEqual([sessionId]);
    expect(flagValues(first?.argv ?? [], "--json-schema")).toEqual(
      flagValues(second?.argv ?? [], "--json-schema"),
    );
    expect(flagValues(first?.argv ?? [], "--tools")).toEqual(
      flagValues(second?.argv ?? [], "--tools"),
    );
    expect(first?.stdin).toContain("# Role");
    expect(first?.stdin).toContain("Shared conventions.");
    expect(first?.stdin).toContain(SHARED_TURN_NOTE);
    expect(first?.stdin).not.toContain("Review the batch.");
    expect(second?.stdin).toBe("Review the batch.");
  });

  it("fails the attempt when the shared-context turn returns nothing", async () => {
    const harness = await harnessFor([
      { lines: [{ type: "system", subtype: "init" }], exitCode: 1 },
    ]);
    const error = await failure(
      harness.run({
        prompt: "Review the batch.",
        shared: "Shared conventions.",
        cwd,
        schema,
        model: "sonnet",
        timeoutMs: 10_000,
        runId: "run-1",
      }),
    );
    expect(error.kind).toBe("process");
    expect(await (fake as FakeClaude).calls()).toHaveLength(1);
  });
});

describe("ClaudeCodeHarness shallow-answer guard", () => {
  const answer = resultLine({ structured_output: { findings: [] } });
  /** A turn that reads a file outside the batch, then answers. */
  const readmeOnly = () => ({
    lines: [toolLine("Read", { file_path: `${cwd}/README.md` }), answer],
  });

  it("fails as shallow when neither the answer nor the read retry touches a changed file", async () => {
    const harness = await harnessFor([readmeOnly(), readmeOnly()]);
    const error = await failure(run(harness, { mustTouch: ["src/a.ts", "src/b.ts"] }));
    expect(error.kind).toBe("shallow");
    expect(error.message).toContain("2 changed files");
    expect(error.transcriptKeys).toEqual([
      "transcripts/run-1/1.jsonl",
      "transcripts/run-1/2.jsonl",
    ]);
    // Both turns were paid for: their tokens add up, and the resumed cost includes the first's.
    expect(error.usage).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      cacheReadTokens: 10,
      cacheWriteTokens: 14,
      costUsd: 0.25,
    });
    // One retry, no more.
    expect(await (fake as FakeClaude).calls()).toHaveLength(2);
  });

  it("passes when the read retry touches a changed file, with both turns' usage", async () => {
    const harness = await harnessFor([
      readmeOnly(),
      {
        lines: [
          toolLine("Read", { file_path: `${cwd}/src/b.ts` }),
          resultLine({ structured_output: { findings: [finding] }, total_cost_usd: 0.4 }),
        ],
      },
    ]);
    const result = await run(harness, { mustTouch: ["src/a.ts", "src/b.ts"] });
    expect(result.output).toEqual({ findings: [finding] });
    expect(result.transcriptKey).toBe("transcripts/run-1/2.jsonl");
    expect(result.usage?.inputTokens).toBe(200);
    expect(result.usage?.costUsd).toBe(0.4);

    const [first, second] = await (fake as FakeClaude).calls();
    const sessionId = flagValues(first?.argv ?? [], "--session-id")[0];
    expect(flagValues(second?.argv ?? [], "--resume")).toEqual([sessionId]);
    expect(second?.stdin).toContain("You answered without opening any of the changed files.");
    expect(second?.stdin).toContain('- "src/a.ts"\n- "src/b.ts"\n');
    expect(second?.stdin).toContain("find its callers");
    expect(second?.stdin).toContain("answer again in the same output format");
  });

  it("fails as shallow when no call searches for a deleted file, and asks once for a search (NIC-2142)", async () => {
    const readGone = () => ({
      lines: [toolLine("Read", { file_path: `${cwd}/src/types.gen.ts` }), answer],
    });
    const harness = await harnessFor([readmeOnly(), readGone()]);
    const error = await failure(run(harness, { mustSearch: ["src/types.gen.ts"] }));
    expect(error.kind).toBe("shallow");
    expect(error.message).toContain(
      "without a Grep, Glob or Bash call on any of the batch's 1 changed file.",
    );
    const calls = await (fake as FakeClaude).calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.stdin).toContain('- "src/types.gen.ts"\n');
    expect(calls[1]?.stdin).not.toContain("with Read");
  });

  it("passes with no retry when a call searches for a deleted file (NIC-2142)", async () => {
    const harness = await harnessFor([
      { lines: [toolLine("Grep", { pattern: "from .*types", path: "web" }), answer] },
    ]);
    const result = await run(harness, { mustSearch: ["src/types.gen.ts"] });
    expect(result.output).toEqual({ findings: [] });
    expect(await (fake as FakeClaude).calls()).toHaveLength(1);
  });

  it("names at most 20 files and counts the rest", async () => {
    const harness = await harnessFor([readmeOnly()]);
    const paths = Array.from({ length: 23 }, (_, i) => `src/f${i}.ts`);
    await failure(run(harness, { mustTouch: paths }));
    const [, second] = await (fake as FakeClaude).calls();
    expect(second?.stdin).toContain('- "src/f19.ts"\n');
    expect(second?.stdin).not.toContain("src/f20.ts");
    expect(second?.stdin).toContain("- and 3 more changed files in the diff");
  });

  it("fails as shallow when the read retry touches a file but its answer is invalid", async () => {
    const harness = await harnessFor([
      readmeOnly(),
      { lines: [toolLine("Read", { file_path: `${cwd}/src/a.ts` }), resultLine({ result: "no" })] },
    ]);
    const error = await failure(run(harness, { mustTouch: ["src/a.ts"] }));
    expect(error.kind).toBe("shallow");
    expect(error.message).toContain("on the read retry, but its answer was invalid");
    expect(error.usage?.inputTokens).toBe(200);
    expect(await (fake as FakeClaude).calls()).toHaveLength(2);
  });

  it("fails as shallow when the read retry touches a file and then its turn fails", async () => {
    const harness = await harnessFor([
      readmeOnly(),
      { lines: [toolLine("Read", { file_path: `${cwd}/src/a.ts` })], exitCode: 1 },
    ]);
    const error = await failure(run(harness, { mustTouch: ["src/a.ts"] }));
    expect(error.kind).toBe("shallow");
    expect(error.message).toContain("on the read retry, but the turn failed");
    // The retry turn reported nothing: the answer's usage.
    expect(error.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      costUsd: 0.25,
    });
  });

  it("fails as shallow when the read retry itself fails without touching a file", async () => {
    const harness = await harnessFor([readmeOnly(), { lines: [], exitCode: 1 }]);
    const error = await failure(run(harness, { mustTouch: ["src/a.ts"] }));
    expect(error.kind).toBe("shallow");
  });

  it("fails as shallow with the usage of the shared-context, repair and read-retry turns", async () => {
    const harness = await harnessFor([
      { lines: [answer] },
      { lines: [resultLine({ result: "not json" })] },
      readmeOnly(),
      readmeOnly(),
    ]);
    const error = await failure(
      harness.run({
        prompt: "Review the batch.",
        shared: "Shared conventions.",
        cwd,
        schema,
        model: "sonnet",
        timeoutMs: 10_000,
        runId: "run-1",
        mustTouch: ["src/a.ts"],
      }),
    );
    expect(error.kind).toBe("shallow");
    expect(await (fake as FakeClaude).calls()).toHaveLength(4);
    expect(error.usage?.inputTokens).toBe(400);
    expect(error.usage?.outputTokens).toBe(80);
  });

  it("retries after the shared-context turn and the repair, resuming the session", async () => {
    const harness = await harnessFor([
      { lines: [answer] },
      { lines: [resultLine({ result: "not json" })] },
      readmeOnly(),
      { lines: [toolLine("Grep", { pattern: "total", path: "src/a.ts" }), answer] },
    ]);
    const result = await harness.run({
      prompt: "Review the batch.",
      shared: "Shared conventions.",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      runId: "run-1",
      mustTouch: ["src/a.ts"],
    });
    expect(result.output).toEqual({ findings: [] });
    expect(result.transcriptKey).toBe("transcripts/run-1/4.jsonl");
    const calls = await (fake as FakeClaude).calls();
    expect(calls).toHaveLength(4);
    expect(calls[3]?.stdin).toContain('- "src/a.ts"\n');
    expect(calls[3]?.argv).toContain("--resume");
  });

  it("doesn't retry when the answer touched a changed file", async () => {
    const harness = await harnessFor([
      { lines: [toolLine("Read", { file_path: `${cwd}/src/b.ts` }), answer] },
    ]);
    const result = await run(harness, { mustTouch: ["src/a.ts", "src/b.ts"] });
    expect(result.output).toEqual({ findings: [] });
    expect(await (fake as FakeClaude).calls()).toHaveLength(1);
  });

  it("counts a read on the repair turn", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ result: "not json" })] },
      { lines: [toolLine("Grep", { pattern: "total", path: "src/a.ts" }), answer] },
    ]);
    const result = await run(harness, { mustTouch: ["src/a.ts"] });
    expect(result.output).toEqual({ findings: [] });
    expect(await (fake as FakeClaude).calls()).toHaveLength(2);
  });

  it("doesn't check or retry a run with no files to touch", async () => {
    const harness = await harnessFor([{ lines: [answer] }]);
    expect((await run(harness, { mustTouch: [] })).output).toEqual({ findings: [] });
    expect((await run(harness)).output).toEqual({ findings: [] });
    expect(await (fake as FakeClaude).calls()).toHaveLength(2);
  });
});

/** Lets `runs` more processes run, then ends the next one as its time limit would, at once. */
function timeOutAfter(runs: number): void {
  const mock = vi.mocked(runProcess);
  const real = mock.getMockImplementation()!;
  for (let i = 0; i < runs; i++) mock.mockImplementationOnce(real);
  mock.mockResolvedValueOnce({
    stdout: "",
    stderr: "",
    exitCode: null,
    signal: "SIGKILL",
    stopped: "timeout",
  });
}

describe("ClaudeCodeHarness usage of a failed run (NIC-2596)", () => {
  const invalid = (cost: number) => resultLine({ result: "not json", total_cost_usd: cost });
  /** `turns` turns as `resultLine` prints them. */
  const used = (turns: number, costUsd: number) => ({
    inputTokens: 100 * turns,
    outputTokens: 20 * turns,
    cacheReadTokens: 5 * turns,
    cacheWriteTokens: 7 * turns,
    costUsd,
  });
  const runShared = (harness: ClaudeCodeHarness) =>
    harness.run({
      prompt: "Review the batch.",
      shared: "Shared conventions.",
      cwd,
      schema,
      model: "sonnet",
      timeoutMs: 10_000,
      runId: "run-1",
    });

  it.each([
    // Claude Code restores the session's cost on resume: 0.40 includes the first 0.25.
    ["the resumed session's cost, which includes the first turn's", 0.4, 0.4],
    ["both turns' cost when the session's wasn't restored", 0.1, 0.35],
  ])("adds up both turns when the repair is invalid too: %s", async (_, second, costUsd) => {
    const harness = await harnessFor([{ lines: [invalid(0.25)] }, { lines: [invalid(second)] }]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.usage).toEqual(used(2, costUsd));
  });

  it("keeps an invalid shared-context turn's usage", async () => {
    const harness = await harnessFor([{ lines: [invalid(0.25)] }]);
    const error = await failure(runShared(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.message).toContain("The shared-context turn did not match the schema");
    expect(error.usage).toEqual(used(1, 0.25));
  });

  it("keeps the shared-context turn's usage when the diff's turn times out", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
    ]);
    timeOutAfter(1);
    const error = await failure(runShared(harness));
    expect(error.kind).toBe("timeout");
    // The turn that was cut off printed nothing, so it isn't in it.
    expect(error.usage).toEqual(used(1, 0.25));
  });

  it("adds up the shared-context, diff and repair turns once each", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] }, total_cost_usd: 0.1 })] },
      { lines: [invalid(0.3)] },
      { lines: [invalid(0.45)] },
    ]);
    const error = await failure(runShared(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.usage).toEqual(used(3, 0.45));
  });

  it("adds up the turns' requests, from the first turn's first (NIC-2612)", async () => {
    const answer = (id: string, input: number) => ({
      type: "assistant",
      message: { id, usage: { input_tokens: input, cache_read_input_tokens: 1000 } },
    });
    const valid = resultLine({ structured_output: { findings: [] } });
    const harness = await harnessFor([
      { lines: [answer("m1", 10), valid] },
      { lines: [answer("m2", 900), answer("m2", 900), answer("m3", 50), valid] },
    ]);
    expect((await runShared(harness)).usage).toMatchObject({
      inputTokens: 200,
      modelCalls: 3,
      firstRequestTokens: 1010,
      largestContextTokens: 1900,
    });
  });

  it("reports no usage for a run that timed out in its only turn", async () => {
    const harness = await harnessFor([{}]);
    timeOutAfter(0);
    const error = await failure(run(harness));
    expect(error.kind).toBe("timeout");
    expect(error.usage).toBeUndefined();
  });

  const limited = (fields: object) => ({
    lines: [
      resultLine({
        is_error: true,
        result: "You've hit your limit · resets 3pm (UTC)",
        ...fields,
      }),
    ],
    exitCode: 1,
  });
  const NOTHING = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  it("keeps the finished turn's usage, the kind and the reset time when the repair hits a limit", async () => {
    const harness = await harnessFor([
      { lines: [invalid(0.25)] },
      limited({ total_cost_usd: 0.25, usage: NOTHING }),
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("plan_limit");
    expect(error.resetsAt).toBeDefined();
    expect(error.transcriptKeys).toHaveLength(2);
    expect(error.usage).toEqual(used(1, 0.25));
  });

  it("keeps the answer's usage when the read retry hits a limit", async () => {
    const harness = await harnessFor([
      { lines: [resultLine({ structured_output: { findings: [] } })] },
      limited({ total_cost_usd: 0.4 }),
    ]);
    const error = await failure(run(harness, { mustTouch: ["src/a.ts"] }));
    expect(error.kind).toBe("plan_limit");
    expect(error.usage).toEqual(used(2, 0.4));
  });

  it("keeps what an error result reports, and nothing for one that reports only zeros", async () => {
    const ranOut = await harnessFor([
      { lines: [resultLine({ subtype: "error_max_turns", is_error: true })], exitCode: 1 },
    ]);
    const error = await failure(run(ranOut));
    expect(error.kind).toBe("process");
    expect(error.usage).toEqual(used(1, 0.25));
    await fake?.destroy();

    const refused = await harnessFor([limited({ total_cost_usd: 0, usage: NOTHING })]);
    const atOnce = await failure(run(refused));
    expect(atOnce.kind).toBe("plan_limit");
    expect(atOnce.usage).toBeUndefined();
  });

  it("keeps the usage of an answer that holds the credential, and of one it can't save", async () => {
    const leak = { findings: [{ ...finding, message: `key is ${API_KEY}` }] };
    const leaking = await harnessFor([{ lines: [resultLine({ structured_output: leak })] }]);
    const leaked = await failure(run(leaking));
    expect(leaked.kind).toBe("invalid_output");
    expect(leaked.usage).toEqual(used(1, 0.25));
    await fake?.destroy();

    const unsaved = await harnessFor(
      [{ lines: [resultLine({ structured_output: { findings: [] } })] }],
      { transcripts: { put: () => Promise.reject(new Error("no bucket")) } },
    );
    const error = await failure(run(unsaved));
    expect(error.kind).toBe("transcript");
    expect(error.usage).toEqual(used(1, 0.25));
  });
});
