import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import {
  AgentSdkHarness,
  ClaudeCodeHarness,
  CodexHarness,
  GrokBuildHarness,
  type Harness,
  type TranscriptStore,
} from "@lgtmoose/harness";
import type { ProviderTuning } from "@lgtmoose/pipeline";
import type { SandboxDeps } from "./batch.js";
import type { SandboxEnv } from "./env.js";

/** The first executable named `name` on `path`, if any. */
function onPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/**
 * The harness settings for a batch: the batch input's tuning for this provider replaces the task
 * definition's effort (`LGTMOOSE_EFFORT`, …), even where it sets none, so a runtime setting
 * removed goes back to the deploy file's, which prepare puts in the input (NIC-1469). Without
 * tuning, as for an input written before it: the task definition's.
 */
export function withTuning(
  env: Pick<SandboxEnv, "harness" | "effort">,
  tuning: ProviderTuning | undefined,
): Pick<SandboxEnv, "harness" | "effort"> {
  if (tuning === undefined) return env;
  return {
    harness: env.harness,
    ...(tuning.effort === undefined ? {} : { effort: tuning.effort }),
  };
}

/**
 * The harness for `env.harness`, running its CLI with `harnessVars` as its whole environment.
 * Claude Code, the Agent SDK and Codex get the provider's `env.effort`. A Codex review's read
 * check goes to `log`.
 */
export function buildHarness(
  env: Pick<SandboxEnv, "harness" | "effort">,
  harnessVars: Record<string, string>,
  transcripts: TranscriptStore,
  onAuthRefreshed: (credential: string) => Promise<void>,
  tmpRoot: string,
  log: SandboxDeps["log"],
): Harness {
  const options = { transcripts, env: harnessVars, tmpRoot };
  // Effort per tier: Claude Code's `--effort`, Codex's reasoning effort. Grok Build has none.
  const effort = env.effort === undefined ? {} : { effort: env.effort };
  if (env.harness === "codex") {
    return new CodexHarness({
      ...options,
      ...effort,
      onAuthRefreshed,
      onReadCheck: (check) => log("codex read check", { ...check }),
    });
  }
  if (env.harness === "grok-build") return new GrokBuildHarness(options);
  if (env.harness === "agent-sdk") {
    // The image's pinned claude (CLAUDE_CODE_VERSION), which the SDK version tracks.
    // Never the SDK's bundled binary, whose version the policy wasn't checked against.
    const claude = onPath("claude", process.env.PATH);
    if (claude === undefined) {
      throw new Error("The agent-sdk harness needs the image's claude on PATH.");
    }
    return new AgentSdkHarness({ ...options, ...effort, binaryPath: claude });
  }
  return new ClaudeCodeHarness({ ...options, ...effort });
}
