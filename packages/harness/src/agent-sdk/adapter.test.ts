import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { HARNESS_SETUP_TIMEOUT_MS } from "@lgtmoose/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as Session from "../claude-code/session.js";
import { prepareClaudeSession } from "../claude-code/session.js";
import { HarnessError } from "../harness.js";
import { MemoryTranscriptStore } from "../transcript.js";
import { AgentSdkHarness, gitGuardHook, type AgentQuery } from "./adapter.js";

// Passes through to the real setup unless a test delays it.
vi.mock("../claude-code/session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Session>();
  return { ...actual, prepareClaudeSession: vi.fn(actual.prepareClaudeSession) };
});

const schema = z.object({ findings: z.array(z.string()) });
const KEY = "sk-ant-api03-SECRETKEY";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "agent-sdk-test-"));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(prepareClaudeSession).mockReset();
  await rm(tmp, { recursive: true, force: true });
});

function result(fields: Record<string, unknown>): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    session_id: "s",
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 },
    ...fields,
  } as unknown as SDKMessage;
}

interface Call {
  prompt: string;
  options: Options;
  /** What the run's home held while the query ran. */
  home: string[];
  credentials?: { mode: number; text: string };
}

/** A fake `query` that answers each call with the next script entry. */
function fakeQuery(script: ((call: Call) => SDKMessage[] | Promise<SDKMessage[]>)[]) {
  const calls: Call[] = [];
  const query: AgentQuery = ({ prompt, options }) => {
    const step = script[calls.length];
    return (async function* () {
      const home = options.env?.HOME ?? "";
      const call: Call = { prompt, options, home: await readdir(home) };
      const keyPath = options.env?.GOOGLE_APPLICATION_CREDENTIALS;
      if (keyPath !== undefined) {
        call.credentials = {
          mode: (await stat(keyPath)).mode & 0o777,
          text: await readFile(keyPath, "utf8"),
        };
      }
      calls.push(call);
      if (step === undefined) throw new Error("no more script");
      for (const message of await step(call)) yield message;
    })();
  };
  return { query, calls };
}

function harness(query: AgentQuery, env: Record<string, string> = { ANTHROPIC_API_KEY: KEY }) {
  const transcripts = new MemoryTranscriptStore();
  return {
    transcripts,
    harness: new AgentSdkHarness({
      transcripts,
      env: { PATH: "/bin", ...env },
      tmpRoot: tmp,
      query,
    }),
  };
}

const run = (h: AgentSdkHarness, extra: Record<string, unknown> = {}) =>
  h.run({ prompt: "Review this.", cwd: tmp, schema, model: "sonnet", timeoutMs: 5000, ...extra });

describe("AgentSdkHarness", () => {
  it("passes a thinking cap through MAX_THINKING_TOKENS", async () => {
    const { query, calls } = fakeQuery([() => [result({ structured_output: { findings: [] } })]]);
    const { harness: h } = harness(query);
    await run(h, { thinkingTokens: 2000 });
    expect(calls[0]?.options.env?.MAX_THINKING_TOKENS).toBe("2000");
  });

  it("passes the tier's effort, or the provider's for that tier, the same on the repair", async () => {
    const { query, calls } = fakeQuery([
      () => [result({ structured_output: { findings: [] } })],
      () => [result({ structured_output: { findings: [] } })],
      () => [result({ structured_output: { nope: 1 } })],
      () => [result({ structured_output: { findings: [] } })],
    ]);
    const transcripts = new MemoryTranscriptStore();
    const h = new AgentSdkHarness({
      transcripts,
      env: { PATH: "/bin", ANTHROPIC_API_KEY: KEY },
      tmpRoot: tmp,
      query,
      effort: { deep: "max" },
    });
    await run(h);
    await run(h, { tier: "fast" });
    await run(h, { tier: "deep" });
    expect(calls.map((call) => call.options.effort)).toEqual(["high", "low", "max", "max"]);
  });

  it("runs read-only with the review policy and returns the structured output", async () => {
    const { query, calls } = fakeQuery([
      () => [result({ structured_output: { findings: ["a"] } })],
    ]);
    const { harness: h, transcripts } = harness(query);
    const out = await run(h, { system: "Rules: be strict." });
    expect(out.output).toEqual({ findings: ["a"] });
    expect(out.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
      costUsd: 0.01,
    });

    const options = calls[0]!.options;
    expect(options.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
    expect(options.permissionMode).toBe("dontAsk");
    expect(options.permissionPrompts).toBe("none");
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.extraArgs).toEqual({ restricted: null, "disable-slash-commands": null });
    expect(options.disallowedTools).toContain("WebFetch");
    expect(options.outputFormat?.type).toBe("json_schema");
    expect(options.model).toBe("sonnet");
    expect(options.cwd).toBe(tmp);
    // Claude Code's own prompt plus the rules, without per-run sections, so it stays cacheable.
    expect(options.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      excludeDynamicSections: true,
      append: "Rules: be strict.",
    });
    // Only the run's own variables: the key, PATH and the hardening.
    expect(options.env?.ANTHROPIC_API_KEY).toBe(KEY);
    expect(options.env?.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
    expect(calls[0]!.home).toEqual(expect.arrayContaining(["guard.cjs", ".claude", "tmp"]));
    // The transcript is saved, with the key redacted.
    const saved = transcripts.objects.get(out.transcriptKey);
    expect(saved).toContain('"structured_output"');
    expect(saved).not.toContain(KEY);
    // The home is gone afterwards.
    expect(await readdir(tmp)).toEqual([]);
  });

  it("resumes the session once to repair invalid output", async () => {
    const { query, calls } = fakeQuery([
      () => [result({ structured_output: { findings: "nope" }, total_cost_usd: 0.4 })],
      // Claude Code restores the session's cost on resume, so this includes the first 0.40.
      () => [result({ structured_output: { findings: [] }, total_cost_usd: 0.55 })],
    ]);
    const out = await run(harness(query).harness);
    expect(out.output).toEqual({ findings: [] });
    expect(out.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, costUsd: 0.55 });
    expect(calls[0]!.options.sessionId).toBeDefined();
    expect(calls[1]!.options.resume).toBe(calls[0]!.options.sessionId);
    expect(calls[1]!.prompt).toMatch(/did not match/i);
    expect(out.transcriptKeys).toHaveLength(2);
  });

  it("fails as invalid_output after the repair also fails", async () => {
    const { query } = fakeQuery([
      () => [result({ structured_output: { findings: 1 } })],
      () => [result({ structured_output: { findings: 2 } })],
    ]);
    await expect(run(harness(query).harness)).rejects.toMatchObject({ kind: "invalid_output" });
  });

  it("refuses output that contains the credential", async () => {
    const { query } = fakeQuery([() => [result({ structured_output: { findings: [KEY] } })]]);
    await expect(run(harness(query).harness)).rejects.toMatchObject({ kind: "invalid_output" });
  });

  it("reports rate limits, plan limits and refused keys to the fallback chain", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        { subtype: "success", is_error: true, api_error_status: 429, result: "Too many" },
        "rate_limit",
      ],
      [
        { subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm (UTC)" },
        "plan_limit",
      ],
      [{ subtype: "success", is_error: true, api_error_status: 401, result: "bad" }, "auth"],
      [{ subtype: "error_during_execution", is_error: true, errors: ["boom"] }, "process"],
    ];
    for (const [fields, kind] of cases) {
      const { query } = fakeQuery([() => [result(fields)]]);
      const error = await run(harness(query).harness).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HarnessError);
      expect((error as HarnessError).kind).toBe(kind);
    }
  });

  it("stops at the deadline", async () => {
    const { query } = fakeQuery([
      (call) =>
        new Promise((_, reject) => {
          call.options.abortController?.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ]);
    await expect(run(harness(query).harness, { timeoutMs: 50 })).rejects.toMatchObject({
      kind: "timeout",
    });
  });

  it("stops as auth after repeated credential retries", async () => {
    const retry = {
      type: "system",
      subtype: "api_retry",
      error: "authentication_failed",
    } as unknown as SDKMessage;
    let aborted = false;
    const { query } = fakeQuery([
      (call) => {
        call.options.abortController?.signal.addEventListener("abort", () => (aborted = true));
        return [retry, retry, result({ structured_output: { findings: [] } })];
      },
    ]);
    await expect(run(harness(query).harness)).rejects.toMatchObject({ kind: "auth" });
    expect(aborted).toBe(true);
  });

  it("keeps an answer that arrived before the deadline", async () => {
    // Only the run's timers are faked, so the deadline passes when the query says, however
    // slow the machine is.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let aborted = false;
    const query: AgentQuery = ({ options }) =>
      (async function* () {
        yield result({ structured_output: { findings: ["late"] } });
        // The SDK is still shutting down when the deadline passes, and the abort ends it.
        vi.advanceTimersByTime(1000);
        aborted = options.abortController?.signal.aborted ?? false;
        throw new Error("aborted");
      })();
    const out = await run(harness(query).harness, { timeoutMs: 1000 });
    expect(aborted).toBe(true);
    expect(out.output).toEqual({ findings: ["late"] });
  });

  it("starts the deadline after setup", async () => {
    const prepare = vi.mocked(prepareClaudeSession);
    const real = prepare.getMockImplementation()!;
    // Setup takes longer than the whole time limit.
    prepare.mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return real(...args);
    });
    const { query } = fakeQuery([() => [result({ structured_output: { findings: [] } })]]);
    const out = await run(harness(query).harness, { timeoutMs: 100 });
    expect(out.output).toEqual({ findings: [] });
  });

  it("fails as timeout when setup passes its own limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Setup never finishes; its limit passes while it runs.
    vi.mocked(prepareClaudeSession).mockImplementationOnce(() => {
      vi.advanceTimersByTime(HARNESS_SETUP_TIMEOUT_MS);
      return new Promise(() => {});
    });
    const { query, calls } = fakeQuery([]);
    await expect(run(harness(query).harness)).rejects.toMatchObject({
      kind: "timeout",
      message: expect.stringContaining("Setting up the run took longer"),
    });
    expect(calls).toHaveLength(0);
  });

  it("says what the CLI wrote to stderr when there's no result", async () => {
    const query: AgentQuery = ({ options }) => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          options.stderr?.("Could not load the default credentials");
          return Promise.reject(new Error("Claude Code process exited with code 1"));
        },
      }),
    });
    const error = (await run(harness(query).harness).catch((e: unknown) => e)) as HarnessError;
    expect(error.kind).toBe("process");
    expect(error.message).toContain("exited with code 1: Could not load the default credentials");
  });

  it("fails as process when the SDK throws before a result", async () => {
    const query: AgentQuery = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error(`spawn failed for ${KEY}`)),
      }),
    });
    const error = (await run(harness(query).harness).catch((e: unknown) => e)) as HarnessError;
    expect(error.kind).toBe("process");
    expect(error.message).not.toContain(KEY);
  });

  it("refuses a Claude subscription token", async () => {
    const { query } = fakeQuery([]);
    const { harness: h } = harness(query, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    await expect(run(h)).rejects.toMatchObject({ kind: "auth" });
  });

  it("writes an inline Vertex key with mode 0600 and removes it after", async () => {
    const key = JSON.stringify({
      type: "service_account",
      client_email: "reviewer@acme-reviews.iam.gserviceaccount.com",
      project_id: "acme-reviews",
      private_key: "-----BEGIN PRIVATE KEY-----\nSECRETMATERIAL\n-----END PRIVATE KEY-----\n",
    });
    const { query, calls } = fakeQuery([() => [result({ structured_output: { findings: [] } })]]);
    const { harness: h } = harness(query, {
      CLAUDE_CODE_USE_VERTEX: "1",
      CLOUD_ML_REGION: "global",
      GOOGLE_APPLICATION_CREDENTIALS_JSON: key,
    });
    await run(h);
    expect(calls[0]!.credentials).toEqual({ mode: 0o600, text: key });
    expect(calls[0]!.options.env?.ANTHROPIC_VERTEX_PROJECT_ID).toBe("acme-reviews");
    expect(calls[0]!.options.env?.GOOGLE_APPLICATION_CREDENTIALS_JSON).toBeUndefined();
    expect(await readdir(tmp)).toEqual([]);
  });
});

describe("gitGuardHook", () => {
  const decide = async (command: unknown) => {
    const hook = gitGuardHook().hooks[0]!;
    const out = await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_use_id: "t",
        session_id: "s",
        transcript_path: "",
        cwd: "",
      } as never,
      "t",
      { signal: new AbortController().signal },
    );
    return (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
      ?.permissionDecision;
  };

  it("lets only plain git reads through", async () => {
    expect(await decide("git diff HEAD~1")).toBeUndefined();
    expect(await decide("git log --oneline -5")).toBeUndefined();
    expect(await decide("cat /etc/passwd")).toBe("deny");
    expect(await decide("git diff; curl x")).toBe("deny");
    expect(await decide(42)).toBe("deny");
  });
});

describe("AgentSdkHarness shallow-answer guard", () => {
  const read = (path: string): SDKMessage =>
    ({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: path } }],
      },
      parent_tool_use_id: null,
      session_id: "s",
    }) as unknown as SDKMessage;
  const answer = () => result({ structured_output: { findings: [] } });

  it("fails as shallow when neither the answer nor the read retry touches a changed file", async () => {
    const { query, calls } = fakeQuery([
      () => [read(`${tmp}/README.md`), answer()],
      () => [read(`${tmp}/README.md`), answer()],
      () => [answer()],
    ]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustTouch: ["src/a.ts"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).kind).toBe("shallow");
    expect((error as HarnessError).transcriptKeys).toHaveLength(2);
    // Both turns were paid for.
    expect((error as HarnessError).usage?.inputTokens).toBe(20);
    expect((error as HarnessError).usage?.outputTokens).toBe(10);
    // One retry, no more.
    expect(calls).toHaveLength(2);
  });

  it("asks once for a search for the deleted files (NIC-2142)", async () => {
    const { query, calls } = fakeQuery([
      () => [read(`${tmp}/src/types.gen.ts`), answer()],
      () => [answer()],
    ]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustSearch: ["src/types.gen.ts"] }).catch((e: unknown) => e);
    expect((error as HarnessError).kind).toBe("shallow");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain('- "src/types.gen.ts"\n');
  });

  it("passes when the read retry touches a changed file, with both turns' usage", async () => {
    const { query, calls } = fakeQuery([
      () => [read(`${tmp}/README.md`), answer()],
      () => [read(`${tmp}/src/b.ts`), result({ structured_output: { findings: ["x"] } })],
    ]);
    const { harness: h } = harness(query);
    const out = await run(h, { mustTouch: ["src/a.ts", "src/b.ts"] });
    expect(out.output).toEqual({ findings: ["x"] });
    expect(out.usage?.inputTokens).toBe(20);
    expect(calls[1]?.options.resume).toBe(calls[0]?.options.sessionId);
    expect(calls[1]?.prompt).toContain("You answered without opening any of the changed files.");
    expect(calls[1]?.prompt).toContain('- "src/a.ts"\n- "src/b.ts"\n');
    expect(calls[1]?.prompt).toContain("find its callers");
    expect(calls[1]?.prompt).toContain("answer again in the same output format");
  });

  it("fails as shallow when the read retry touches a file but its answer is invalid", async () => {
    const { query, calls } = fakeQuery([
      () => [read(`${tmp}/README.md`), answer()],
      () => [read(`${tmp}/src/a.ts`), result({ structured_output: { nope: 1 } })],
    ]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustTouch: ["src/a.ts"] }).catch((e: unknown) => e);
    expect((error as HarnessError).kind).toBe("shallow");
    expect((error as HarnessError).message).toContain("its answer was invalid");
    expect((error as HarnessError).usage?.inputTokens).toBe(20);
    expect(calls).toHaveLength(2);
  });

  it("fails as shallow when the read retry touches a file and then its turn fails", async () => {
    const { query } = fakeQuery([
      () => [read(`${tmp}/README.md`), answer()],
      () => [read(`${tmp}/src/a.ts`)],
    ]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustTouch: ["src/a.ts"] }).catch((e: unknown) => e);
    expect((error as HarnessError).kind).toBe("shallow");
    expect((error as HarnessError).message).toContain("the turn failed");
    expect((error as HarnessError).usage?.inputTokens).toBe(10);
  });

  it("fails as shallow when the read retry itself fails without touching a file", async () => {
    const { query } = fakeQuery([() => [read(`${tmp}/README.md`), answer()]]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustTouch: ["src/a.ts"] }).catch((e: unknown) => e);
    expect((error as HarnessError).kind).toBe("shallow");
  });

  it("fails as shallow with the usage of the repair and read-retry turns", async () => {
    const { query, calls } = fakeQuery([
      () => [result({ structured_output: { nope: 1 } })],
      () => [answer()],
      () => [read(`${tmp}/README.md`), answer()],
    ]);
    const { harness: h } = harness(query);
    const error = await run(h, { mustTouch: ["src/a.ts"] }).catch((e: unknown) => e);
    expect((error as HarnessError).kind).toBe("shallow");
    expect(calls).toHaveLength(3);
    expect((error as HarnessError).usage?.inputTokens).toBe(30);
  });

  it("retries after the repair turn", async () => {
    const { query, calls } = fakeQuery([
      () => [result({ structured_output: { nope: 1 } })],
      () => [answer()],
      () => [read(`${tmp}/src/a.ts`), answer()],
    ]);
    const { harness: h } = harness(query);
    expect((await run(h, { mustTouch: ["src/a.ts"] })).output).toEqual({ findings: [] });
    expect(calls).toHaveLength(3);
    expect(calls[2]?.prompt).toContain('- "src/a.ts"');
    expect(calls[2]?.options.resume).toBe(calls[0]?.options.sessionId);
  });

  it("doesn't retry when the answer touched a changed file", async () => {
    const { query, calls } = fakeQuery([() => [read(`${tmp}/src/a.ts`), answer()]]);
    const { harness: h } = harness(query);
    expect((await run(h, { mustTouch: ["src/a.ts"] })).output).toEqual({ findings: [] });
    expect(calls).toHaveLength(1);
  });

  it("doesn't check or retry a run with no files to touch", async () => {
    const { query, calls } = fakeQuery([() => [answer()], () => [answer()]]);
    const { harness: h } = harness(query);
    expect((await run(h, { mustTouch: [] })).output).toEqual({ findings: [] });
    expect((await run(h)).output).toEqual({ findings: [] });
    expect(calls).toHaveLength(2);
  });
});

describe("AgentSdkHarness usage of a failed run (NIC-2596)", () => {
  const invalid = (cost: number) => [
    result({ structured_output: { nope: 1 }, total_cost_usd: cost }),
  ];
  const failed = async (query: AgentQuery, extra: Record<string, unknown> = {}) => {
    const error = await run(harness(query).harness, extra).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HarnessError);
    return error as HarnessError;
  };

  it.each([
    ["the resumed session's cost", 0.55, 0.55],
    ["both turns' cost when the session's wasn't restored", 0.1, 0.5],
  ])("adds up both turns when the repair is invalid too: %s", async (_, second, costUsd) => {
    const { query } = fakeQuery([() => invalid(0.4), () => invalid(second)]);
    const error = await failed(query);
    expect(error.kind).toBe("invalid_output");
    expect(error.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 14,
      costUsd,
    });
  });

  it("keeps the finished turn's usage when the repair times out", async () => {
    const { query } = fakeQuery([
      () => invalid(0.4),
      (call) =>
        new Promise((_, reject) => {
          call.options.abortController?.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ]);
    const error = await failed(query, { timeoutMs: 1_000 });
    expect(error.kind).toBe("timeout");
    expect(error.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
      costUsd: 0.4,
    });
  });
});
