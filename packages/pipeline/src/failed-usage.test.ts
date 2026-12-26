import { HarnessError, type Harness } from "@lgtmoose/harness";
import { describe, expect, it } from "vitest";
import {
  runBatch,
  runBootstrap,
  runExplain,
  runJudge,
  runNamedChecks,
  runRecheck,
  runTicketCheck,
  runVerifier,
  runVerifyPlan,
  runWalkthrough,
} from "./pipeline.js";

const OPTIONS = { cwd: "/nowhere", model: "m", timeoutMs: 1000, runId: "r" };
const USAGE = { inputTokens: 900, outputTokens: 80, costUsd: 0.05 };

function failing(error: Error): Harness {
  return { id: "failing", run: () => Promise.reject(error) };
}

describe("a failed run's usage (NIC-2596)", () => {
  const job = { index: 3, prompt: "p" };
  it.each([
    ["reviewer", (h: Harness) => runBatch(h, { ...job, files: [] }, OPTIONS)],
    ["reply judge", (h: Harness) => runJudge(h, job, OPTIONS)],
    ["recheck", (h: Harness) => runRecheck(h, job, OPTIONS)],
    ["verifier", (h: Harness) => runVerifier(h, job, OPTIONS)],
    ["ticket checker", (h: Harness) => runTicketCheck(h, job, OPTIONS)],
    ["named checks", (h: Harness) => runNamedChecks(h, job, OPTIONS)],
    ["verification planner", (h: Harness) => runVerifyPlan(h, job, OPTIONS)],
    ["walkthrough", (h: Harness) => runWalkthrough(h, job, OPTIONS)],
    ["explainer", (h: Harness) => runExplain(h, job, OPTIONS)],
    ["bootstrapper", (h: Harness) => runBootstrap(h, job, OPTIONS)],
  ])("is on the %s's outcome", async (_, role) => {
    const error = new HarnessError("invalid_output", "No.", {
      transcriptKeys: ["transcripts/r/1.jsonl"],
      usage: USAGE,
    });
    expect(await role(failing(error))).toEqual({
      index: 3,
      error: "invalid_output: No.",
      transcriptKeys: ["transcripts/r/1.jsonl"],
      usage: USAGE,
    });
    expect(await role(failing(new Error("boom")))).toEqual({
      index: 3,
      error: "boom",
      transcriptKeys: [],
    });
  });
});
