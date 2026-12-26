import { existsSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_SETUP_TIMEOUT_MS } from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { z } from "zod";
import { FallbackHarness } from "../fallback.js";
import { HarnessError } from "../harness.js";
import type * as Process from "../process.js";
import { runProcess } from "../process.js";
import {
  BWRAP_REFUSED,
  codexCommand,
  codexTurn,
  FakeCodex,
  type FakeCodexResponse,
} from "../testing/fake-codex.js";
import { MemoryTranscriptStore } from "../transcript.js";
import {
  CODEX_DISABLED_FEATURES,
  CODEX_EFFORT_LEVELS,
  CODEX_REASONING_EFFORT,
  codexReasoningEffort,
  CodexHarness,
  codexArgs,
  type CodexHarnessOptions,
} from "./adapter.js";

// Records each run's time limit; the real process still runs.
vi.mock("../process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Process>();
  return { ...actual, runProcess: vi.fn(actual.runProcess) };
});
// Passes through to the real one unless a test delays it.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), writeFile: vi.fn(actual.writeFile) };
});

const API_KEY = "sk-proj-test-key-0123456789abcdef";

const schema = z.object({
  findings: z.array(z.object({ title: z.string(), suggestion: z.string().optional() })),
});

let fake: FakeCodex | undefined;
let store: MemoryTranscriptStore;
let cwd: string;
let tmpRoot: string;

beforeEach(async () => {
  store = new MemoryTranscriptStore();
  cwd = await mkdtemp(join(tmpdir(), "lgtmoose-codex-cwd-"));
  tmpRoot = await mkdtemp(join(tmpdir(), "lgtmoose-codex-tmp-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(mkdir).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(runProcess).mockReset();
  await fake?.destroy();
  fake = undefined;
  await rm(cwd, { recursive: true, force: true });
  await rm(tmpRoot, { recursive: true, force: true });
});

async function harnessFor(
  responses: readonly FakeCodexResponse[],
  options: Partial<CodexHarnessOptions> = {},
): Promise<CodexHarness> {
  fake = await FakeCodex.create(responses);
  return new CodexHarness({
    transcripts: store,
    binaryPath: fake.binaryPath,
    env: { PATH: process.env.PATH, OPENAI_API_KEY: API_KEY, GITHUB_TOKEN: "ghs_secret" },
    tmpRoot,
    killGraceMs: 200,
    ...options,
  });
}

function run(
  harness: CodexHarness,
  overrides: { model?: string; tier?: "fast" | "deep"; mustTouch?: string[] } = {},
) {
  return harness.run({
    prompt: "Review this batch.",
    cwd,
    schema,
    model: overrides.model ?? "",
    timeoutMs: 10_000,
    runId: "run-1",
    ...(overrides.tier === undefined ? {} : { tier: overrides.tier }),
    ...(overrides.mustTouch === undefined ? {} : { mustTouch: overrides.mustTouch }),
  });
}

async function failure(promise: Promise<unknown>): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HarnessError) return error;
    throw error;
  }
  throw new Error("expected the run to fail");
}

const ANSWER = JSON.stringify({ findings: [{ title: "Off by one", suggestion: null }] });

describe("CodexHarness", () => {
  it("starts the deadline after setup", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    const setup = vi.mocked(mkdir);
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
    expect(result.output).toEqual({ findings: [{ title: "Off by one" }] });
    // The whole limit, with none of setup's time taken off.
    expect(vi.mocked(runProcess).mock.lastCall![0].timeoutMs).toBe(10_000);
  });

  it("fails as timeout when setup passes its own limit", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Setup never finishes; its limit passes while it runs.
    vi.mocked(mkdir).mockImplementationOnce(() => {
      vi.advanceTimersByTime(HARNESS_SETUP_TIMEOUT_MS);
      return new Promise(() => {});
    });
    const error = await failure(run(harness));
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("Setting up the run took longer");
    expect(runProcess).not.toHaveBeenCalled();
  });

  it("isn't checked for a shallow answer: the check reads only Claude tool-call events", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    const result = await run(harness, { mustTouch: ["src/a.ts"] });
    expect(result.output).toEqual({ findings: [{ title: "Off by one" }] });
  });

  describe("when the command sandbox can't start (NIC-2151)", () => {
    const blocked = {
      lines: [codexCommand("cat a.ts", BWRAP_REFUSED, 1), ...codexTurn(ANSWER)],
      lastMessage: ANSWER,
    };

    it("fails a valid answer, once, with bwrap's error and the usage", async () => {
      const harness = await harnessFor([blocked]);
      const error = await failure(run(harness));
      expect(error.kind).toBe("shallow");
      expect(error.message).toContain("couldn't start its command sandbox");
      expect(error.message).toContain("bwrap: No permissions to create a new namespace");
      expect(error.usage).toEqual({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 });
      expect(error.transcriptKeys).toEqual(["transcripts/run-1/1.jsonl"]);
      expect(await fake?.calls()).toHaveLength(1);
    });

    it("moves the batch to the next provider", async () => {
      const codex = await harnessFor([blocked]);
      const next = { output: { findings: [] }, transcriptKey: "next" };
      const chain = new FallbackHarness({
        providers: [
          { providerId: "codex", harness: codex },
          { providerId: "next", harness: { id: "next", run: async () => next as never } },
        ],
      });
      const result = await chain.run({ prompt: "x", cwd, schema, model: "", timeoutMs: 10_000 });
      expect(result.providerId).toBe("next");
      expect(result.attempts.map((a) => a.outcome)).toEqual(["shallow", "ok"]);
    });

    it("keeps the answer when commands only fail in ordinary ways", async () => {
      const harness = await harnessFor([
        {
          lines: [codexCommand("grep nope a.ts", "", 1), ...codexTurn(ANSWER)],
          lastMessage: ANSWER,
        },
      ]);
      expect((await run(harness)).output.findings).toHaveLength(1);
    });
  });

  it("returns the validated answer, usage and transcript, with optional nulls dropped", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    const result = await run(harness);
    expect(result.output).toEqual({ findings: [{ title: "Off by one" }] });
    expect(result.usage).toEqual({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 });
    expect(result.transcriptKey).toBe("transcripts/run-1/1.jsonl");
    expect(store.objects.get("transcripts/run-1/1.jsonl")).toContain("turn.completed");
  });

  it("runs at the provider's effort for the tier (NIC-1853)", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }], {
      effort: { fast: "medium" },
    });
    await run(harness, { tier: "fast" });
    const [call] = (await fake?.calls()) ?? [];
    expect(call?.argv).toContain('model_reasoning_effort="medium"');
    expect(call?.argv).not.toContain('model_reasoning_effort="low"');
  });

  it("runs codex exec read-only with the prompt on stdin and only its own credential", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    await run(harness, { tier: "deep" });
    const [call] = (await fake?.calls()) ?? [];
    expect(call?.argv.slice(0, 3)).toEqual(["exec", "--sandbox", "read-only"]);
    expect(call?.argv).toContain("--json");
    expect(call?.argv).toContain('web_search="disabled"');
    expect(call?.argv).toContain("project_doc_max_bytes=0");
    expect(call?.argv).toContain('model_reasoning_effort="high"');
    expect(call?.argv).not.toContain("-m");
    expect(call?.argv.at(-1)).toBe("-");
    expect(call?.stdin).toBe("Review this batch.");
    expect(call?.cwd).toBe(await realpath(cwd));
    expect(call?.env.CODEX_API_KEY).toBe(API_KEY);
    expect(call?.env.OPENAI_API_KEY).toBeUndefined();
    expect(call?.env.GITHUB_TOKEN).toBeUndefined();
    expect(call?.env.CODEX_HOME?.startsWith(tmpRoot)).toBe(true);
    // The schema Codex gets is strict: every property required, none extra.
    const sent = JSON.parse(call?.outputSchema ?? "{}") as {
      properties: { findings: { items: { required: string[]; additionalProperties: boolean } } };
    };
    expect(sent.properties.findings.items.required).toEqual(["title", "suggestion"]);
    expect(sent.properties.findings.items.additionalProperties).toBe(false);
  });

  it("removes the run's home afterwards", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }]);
    await run(harness);
    const [call] = (await fake?.calls()) ?? [];
    expect(existsSync(call?.env.CODEX_HOME ?? "/")).toBe(false);
  });

  it("uses the tier's model from config, and a run's model over it", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }], {
      models: { fast: "codex-mini", standard: "codex-std" },
    });
    await run(harness, { tier: "fast" });
    await run(harness, { model: "explicit-model" });
    const calls = (await fake?.calls()) ?? [];
    const modelOf = (argv: string[] = []) => argv[argv.indexOf("-m") + 1];
    expect(modelOf(calls[0]?.argv)).toBe("codex-mini");
    expect(modelOf(calls[1]?.argv)).toBe("explicit-model");
  });

  it("reads an unfenced answer after prose without a repair run (NIC-2565)", async () => {
    const answer = `I read the callers.\n\n${ANSWER}`;
    const harness = await harnessFor([{ lines: codexTurn(answer), lastMessage: answer }]);
    expect((await run(harness)).output).toEqual({ findings: [{ title: "Off by one" }] });
    expect(await fake?.calls()).toHaveLength(1);
  });

  it("resumes the thread once to repair invalid output", async () => {
    const harness = await harnessFor([
      { lines: codexTurn("not json", "thread-9"), lastMessage: "not json" },
      { lines: codexTurn(ANSWER, "thread-9"), lastMessage: ANSWER },
    ]);
    const result = await run(harness);
    expect(result.output.findings).toHaveLength(1);
    const calls = (await fake?.calls()) ?? [];
    expect(calls[1]?.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(calls[1]?.argv.at(-2)).toBe("thread-9");
    expect(calls[1]?.stdin).toContain("did not match the required JSON schema");
  });

  it("counts a resumed thread's usage once: the resumed run reports the thread's total", async () => {
    const repairTurn = { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 };
    const harness = await harnessFor([
      { lines: codexTurn("not json", "thread-9"), lastMessage: "not json" },
      { lines: codexTurn(ANSWER, "thread-9", repairTurn), lastMessage: ANSWER },
    ]);
    const result = await run(harness);
    // Both turns, each once: 130 input with 50 cached, and 25 output.
    expect(result.usage).toEqual({ inputTokens: 80, outputTokens: 25, cacheReadTokens: 50 });
  });

  it("takes a resumed run's total when the first run reported no usage", async () => {
    const harness = await harnessFor([
      { lines: codexTurn("not json", "thread-9", null), lastMessage: "not json" },
      { lines: codexTurn(ANSWER, "thread-9"), lastMessage: ANSWER },
    ]);
    const result = await run(harness);
    expect(result.usage).toEqual({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 });
  });

  it("adds both runs' usage when the repair is a fresh run, not a resume", async () => {
    const repairTurn = { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 };
    const harness = await harnessFor([
      { lines: codexTurn("not json", null), lastMessage: "not json" },
      { lines: codexTurn(ANSWER, "thread-2", repairTurn), lastMessage: ANSWER },
    ]);
    const result = await run(harness);
    const calls = (await fake?.calls()) ?? [];
    expect(calls[1]?.argv[1]).not.toBe("resume");
    expect(result.usage).toEqual({ inputTokens: 80, outputTokens: 25, cacheReadTokens: 50 });
  });

  it("fails with invalid_output after the repair retry fails too", async () => {
    const harness = await harnessFor([{ lines: codexTurn("{}"), lastMessage: "{}" }]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.transcriptKeys).toEqual([
      "transcripts/run-1/1.jsonl",
      "transcripts/run-1/2.jsonl",
    ]);
  });

  it("refuses output that contains the credential", async () => {
    const leak = JSON.stringify({ findings: [{ title: `key ${API_KEY}` }] });
    const harness = await harnessFor([{ lines: codexTurn(leak), lastMessage: leak }]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("invalid_output");
    expect(error.message).not.toContain(API_KEY);
    expect(store.objects.get("transcripts/run-1/1.jsonl")).not.toContain(API_KEY);
  });

  it.each([
    ["You've hit your usage limit. Try again at Nov 14, 2026 3:45 PM.", "plan_limit"],
    [
      "exceeded retry limit, last status: 429 Too Many Requests. Try again in 30 seconds",
      "rate_limit",
    ],
    ["unexpected status 401 Unauthorized: invalid_api_key", "auth"],
    ["sandbox error: something broke", "process"],
  ])("reports %j as %s", async (message, kind) => {
    const harness = await harnessFor([
      {
        lines: [
          { type: "thread.started", thread_id: "t" },
          { type: "turn.started" },
          { type: "turn.failed", error: { message } },
        ],
        exitCode: 1,
      },
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe(kind);
    if (kind === "rate_limit") expect(error.retryAfterSeconds).toBe(30);
    if (kind === "plan_limit") expect(error.resetsAt).toBe("Nov 14, 2026 3:45 PM");
  });

  it.each([
    ["Request failed", "HTTPError: 401", "auth"],
    ["Request failed", "You've hit your usage limit", "process"],
    ["sandbox error: something broke", "HTTPError: 401", "process"],
    [undefined, "HTTPError: 401", "auth"],
  ] as const)(
    "reads stderr's machine signals behind a generic failure event: %j with %j is %s",
    async (message, stderr, kind) => {
      const harness = await harnessFor([
        {
          lines: [
            { type: "thread.started", thread_id: "t" },
            { type: "turn.started" },
            { type: "turn.failed", error: { message } },
          ],
          stderr,
          exitCode: 1,
        },
      ]);
      expect((await failure(run(harness))).kind).toBe(kind);
    },
  );

  it("kills the run early when errors say the credential is refused", async () => {
    const authError = { type: "error", message: "unexpected status 401 Unauthorized" };
    const harness = await harnessFor([{ lines: [authError, authError], hang: true }]);
    const started = Date.now();
    const error = await failure(run(harness));
    expect(error.kind).toBe("auth");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("stops early when the network proxy refuses the model API", async () => {
    const blocked = {
      type: "error",
      message:
        "Reconnecting... 2/5 (URL error: Proxy connection failed: HTTP CONNECT failed with status 403)",
    };
    const harness = await harnessFor([{ lines: [blocked, blocked, blocked, blocked], hang: true }]);
    const started = Date.now();
    const error = await failure(run(harness));
    expect(error.kind).toBe("process");
    expect(error.message).toContain("proxy refused");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("falls back to the last agent message when the -o file is empty", async () => {
    const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: "" }]);
    expect((await run(harness)).output.findings).toHaveLength(1);
  });

  it("fails with timeout and kills the process", async () => {
    const harness = await harnessFor([{ hang: true }]);
    const error = await failure(
      harness.run({ prompt: "x", cwd, schema, model: "", timeoutMs: 300, runId: "run-1" }),
    );
    expect(error.kind).toBe("timeout");
  });

  it("fails with process when the binary is missing", async () => {
    const harness = await harnessFor([{}], { binaryPath: join(tmpRoot, "no-such-codex") });
    expect((await failure(run(harness))).kind).toBe("process");
  });

  describe("with a ChatGPT sign-in", () => {
    const AUTH = JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: { access_token: "at-original-0123456789", refresh_token: "rt-original-0123456789" },
    });
    const REFRESHED = JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: { access_token: "at-refreshed-0123456789", refresh_token: "rt-refreshed-0123456789" },
    });

    it("writes auth.json for the run and hands a refreshed one back", async () => {
      const handed: string[] = [];
      const harness = await harnessFor(
        [{ lines: codexTurn(ANSWER), lastMessage: ANSWER, writeAuth: REFRESHED }],
        {
          env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
          onAuthRefreshed: (json) => {
            handed.push(json);
          },
        },
      );
      await run(harness);
      const [call] = (await fake?.calls()) ?? [];
      expect(call?.authJson).toBe(AUTH);
      expect(call?.env.CODEX_API_KEY).toBeUndefined();
      expect(handed).toEqual([REFRESHED]);
    });

    it("leaves no auth.json behind when setup passes its limit", async () => {
      const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }], {
        env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
      });
      const real = vi.mocked(mkdir).getMockImplementation()!;
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stalled: Promise<unknown> = Promise.resolve();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // Making CODEX_HOME stalls past the limit, and finishes once the run has cleaned up.
      vi.mocked(mkdir).mockImplementationOnce((...args: Parameters<typeof mkdir>) => {
        vi.advanceTimersByTime(HARNESS_SETUP_TIMEOUT_MS);
        stalled = released.then(() => real(...args));
        return stalled as ReturnType<typeof mkdir>;
      });
      expect((await failure(run(harness))).kind).toBe("timeout");
      vi.useRealTimers();
      release();
      await stalled.catch(() => undefined);
      // Nothing of the run's home is left, and the credential was never written.
      await vi.waitFor(async () => expect(await readdir(tmpRoot)).toEqual([]));
      const written = vi.mocked(writeFile).mock.calls.map(([path]) => path);
      expect(
        written.filter((path) => typeof path === "string" && path.endsWith("auth.json")),
      ).toEqual([]);
    });

    it("doesn't call back when the tokens didn't change", async () => {
      const handed: string[] = [];
      const harness = await harnessFor([{ lines: codexTurn(ANSWER), lastMessage: ANSWER }], {
        env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
        onAuthRefreshed: (json) => {
          handed.push(json);
        },
      });
      await run(harness);
      expect(handed).toEqual([]);
    });

    it("treats refreshed tokens as secrets too, and still hands them back on failure", async () => {
      const leak = JSON.stringify({ findings: [{ title: "at-refreshed-0123456789" }] });
      const handed: string[] = [];
      const harness = await harnessFor(
        [{ lines: codexTurn(leak), lastMessage: leak, writeAuth: REFRESHED }],
        {
          env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
          onAuthRefreshed: (json) => {
            handed.push(json);
          },
        },
      );
      const error = await failure(run(harness));
      expect(error.kind).toBe("invalid_output");
      expect(store.objects.get("transcripts/run-1/1.jsonl")).not.toContain("at-refreshed");
      expect(handed).toEqual([REFRESHED]);
    });

    it("hands a refresh back while Codex is still running (NIC-2520)", async () => {
      const release = join(tmpRoot, "release");
      const handed: string[] = [];
      let ended = false;
      const harness = await harnessFor(
        [
          {
            lines: codexTurn(ANSWER),
            lastMessage: ANSWER,
            writeAuth: REFRESHED,
            waitForFile: release,
          },
        ],
        {
          env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
          // Codex ends only once this was called: a stop from here on loses nothing.
          onAuthRefreshed: async (json) => {
            handed.push(json);
            expect(ended).toBe(false);
            await writeFile(release, "");
          },
        },
      );
      await run(harness).finally(() => (ended = true));
      expect(handed).toEqual([REFRESHED]);
    });

    it("redacts a token written and replaced during the run", async () => {
      const release = join(tmpRoot, "release");
      const later = REFRESHED.replaceAll("refreshed", "later");
      const leak = "at-refreshed-0123456789 at-later-0123456789";
      const harness = await harnessFor(
        [
          {
            lines: [codexCommand("cat auth.json", leak, 0), ...codexTurn(ANSWER)],
            lastMessage: ANSWER,
            writeAuth: REFRESHED,
            waitForFile: release,
          },
        ],
        {
          env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
          onAuthRefreshed: async (json) => {
            if (json !== REFRESHED) return;
            const [call] = (await fake?.calls()) ?? [];
            await writeFile(join(call!.env.CODEX_HOME!, "auth.json"), later);
            await writeFile(release, "");
          },
        },
      );
      await run(harness);
      const transcript = store.objects.get("transcripts/run-1/1.jsonl");
      expect(transcript).toContain("cat auth.json");
      expect(transcript).not.toContain("at-refreshed");
      expect(transcript).not.toContain("at-later");
    });

    it("marks the run's error when a refreshed token couldn't be handed back", async () => {
      const leak = JSON.stringify({ findings: [{ title: "at-refreshed-0123456789" }] });
      const harness = await harnessFor(
        [{ lines: codexTurn(leak), lastMessage: leak, writeAuth: REFRESHED }],
        {
          env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
          onAuthRefreshed: () => {
            throw new Error("broker unavailable");
          },
        },
      );
      const error = await failure(run(harness));
      expect(error.kind).toBe("invalid_output");
      expect(error.authHandBackError).toEqual(new Error("broker unavailable"));
    });

    it("keeps a blocked sandbox's usage when a refreshed token couldn't be handed back", async () => {
      const lines = [codexCommand("cat a.ts", BWRAP_REFUSED, 1), ...codexTurn(ANSWER)];
      const harness = await harnessFor([{ lines, lastMessage: ANSWER, writeAuth: REFRESHED }], {
        env: { PATH: process.env.PATH, CODEX_AUTH_JSON: AUTH },
        onAuthRefreshed: () => {
          throw new Error("broker unavailable");
        },
      });
      const error = await failure(run(harness));
      expect(error.kind).toBe("shallow");
      expect(error.usage).toEqual({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 });
    });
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

describe("CodexHarness usage of a failed run (NIC-2596)", () => {
  /** The first turn's: 100 input with 40 cached, 20 output. */
  const FIRST = { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 };
  /** The first turn's and `REPAIR_TURN`'s. */
  const BOTH = { inputTokens: 80, outputTokens: 25, cacheReadTokens: 50 };
  const REPAIR_TURN = { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 };
  const LIMIT = "You've hit your usage limit. Try again at Nov 14, 2026 3:45 PM.";
  const limitHit = {
    lines: [
      { type: "thread.started", thread_id: "thread-9" },
      { type: "turn.started" },
      { type: "turn.failed", error: { message: LIMIT } },
    ],
    exitCode: 1,
  };

  it.each([
    ["resumed: the thread's total, not added to the first", "thread-9", true],
    ["fresh, without a thread to resume: both runs added", null, false],
  ] as const)(
    "adds up both turns when the repair is invalid too: %s",
    async (_, thread, resumes) => {
      const harness = await harnessFor([
        { lines: codexTurn("not json", thread), lastMessage: "not json" },
        { lines: codexTurn("{}", "thread-9", REPAIR_TURN), lastMessage: "{}" },
      ]);
      const error = await failure(run(harness));
      expect(error.kind).toBe("invalid_output");
      expect(((await fake?.calls()) ?? [])[1]?.argv[1] === "resume").toBe(resumes);
      expect(error.usage).toEqual(BOTH);
    },
  );

  it.each([
    ["succeeds", ANSWER],
    ["stays invalid", "{}"],
  ])("keeps the first turn's usage when a resumed repair %s and prints zeros", async (_, text) => {
    const zeros = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
    const harness = await harnessFor([
      { lines: codexTurn("not json", "thread-9"), lastMessage: "not json" },
      { lines: codexTurn(text, "thread-9", zeros), lastMessage: text },
    ]);
    const ended = await run(harness).catch((error: unknown) => error as HarnessError);
    expect(ended instanceof HarnessError).toBe(text !== ANSWER);
    expect(ended.usage).toEqual(FIRST);
  });

  it.each([
    ["a resumed", "thread-9"],
    ["a fresh", null],
  ] as const)("keeps the finished turn's usage when %s repair hits a limit", async (_, thread) => {
    const harness = await harnessFor([
      { lines: codexTurn("not json", thread), lastMessage: "not json" },
      limitHit,
    ]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("plan_limit");
    expect(error.resetsAt).toBe("Nov 14, 2026 3:45 PM");
    expect(error.usage).toEqual(FIRST);
  });

  it.each([
    ["a resumed", "thread-9"],
    ["a fresh", null],
  ] as const)(
    "counts each turn once when %s repair finished its turn but then failed",
    async (_, thread) => {
      const lines = [
        codexCommand("cat a.ts", BWRAP_REFUSED, 1),
        ...codexTurn(ANSWER, "thread-9", REPAIR_TURN),
      ];
      const harness = await harnessFor([
        { lines: codexTurn("not json", thread), lastMessage: "not json" },
        { lines, lastMessage: ANSWER },
      ]);
      const error = await failure(run(harness));
      expect(error.kind).toBe("shallow");
      expect(error.usage).toEqual(BOTH);
    },
  );

  it("keeps the finished turn's usage when the repair times out", async () => {
    const harness = await harnessFor([
      { lines: codexTurn("not json", "thread-9"), lastMessage: "not json" },
    ]);
    timeOutAfter(1);
    const error = await failure(run(harness));
    expect(error.kind).toBe("timeout");
    expect(error.usage).toEqual(FIRST);
  });

  it("reports no usage for a limit hit in the first turn", async () => {
    const harness = await harnessFor([limitHit]);
    const error = await failure(run(harness));
    expect(error.kind).toBe("plan_limit");
    expect(error.usage).toBeUndefined();
  });
});

describe("codexReasoningEffort (NIC-1853)", () => {
  it("keeps low, medium and high per tier when the provider sets no effort", () => {
    expect(CODEX_REASONING_EFFORT).toEqual({ fast: "low", standard: "medium", deep: "high" });
    for (const tier of ["fast", "standard", "deep"] as const) {
      expect(codexReasoningEffort(tier, undefined)).toBe(CODEX_REASONING_EFFORT[tier]);
      expect(codexReasoningEffort(tier, {})).toBe(CODEX_REASONING_EFFORT[tier]);
    }
  });

  it("maps the provider's level for the tier onto Codex's, capped at high", () => {
    expect(CODEX_EFFORT_LEVELS).toEqual({
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
      max: "high",
    });
    expect(codexReasoningEffort("fast", { fast: "medium" })).toBe("medium");
    expect(codexReasoningEffort("fast", { fast: "max" })).toBe("high");
    expect(codexReasoningEffort("deep", { deep: "low" })).toBe("low");
  });

  it("uses the default for a tier the provider leaves out", () => {
    expect(codexReasoningEffort("standard", { fast: "high" })).toBe("medium");
  });
});

describe("codexArgs", () => {
  it("starts a read-only exec with strict settings and risky features off", () => {
    const args = codexArgs({
      reasoningEffort: "medium",
      lastMessagePath: "/t/last.txt",
      model: "m",
    });
    expect(args.slice(0, 5)).toEqual(["exec", "--sandbox", "read-only", "--color", "never"]);
    for (const flag of [
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
    ]) {
      expect(args).toContain(flag);
    }
    const config = args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
    expect(config).toEqual([
      'approval_policy="never"',
      'sandbox_mode="read-only"',
      'web_search="disabled"',
      "project_doc_max_bytes=0",
      "skills.include_instructions=false",
      'shell_environment_policy.inherit="core"',
      "check_for_update_on_startup=false",
      'cli_auth_credentials_store="file"',
      'model_reasoning_effort="medium"',
    ]);
    const disabled = args.flatMap((arg, i) => (args[i - 1] === "--disable" ? [arg] : []));
    expect(disabled).toEqual([...CODEX_DISABLED_FEATURES]);
    expect(disabled).toEqual(
      expect.arrayContaining(["apps", "computer_use", "multi_agent", "hooks"]),
    );
    expect(args.slice(-5)).toEqual(["-m", "m", "-o", "/t/last.txt", "-"]);
  });

  it("resumes with the sandbox set through config", () => {
    const args = codexArgs({
      reasoningEffort: "low",
      lastMessagePath: "/t/l",
      resumeThreadId: "thread-1",
      outputSchemaPath: "/t/s.json",
    });
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args).not.toContain("--sandbox");
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).toContain("--strict-config");
    expect(args.slice(-2)).toEqual(["thread-1", "-"]);
    expect(args[args.indexOf("--output-schema") + 1]).toBe("/t/s.json");
  });
});
