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
 * The harness for `env.harness`, running its CLI with `harnessVars` as its whole environment.
 * Claude Code and the Agent SDK get the provider's `env.effort`.
 */
export function buildHarness(
  env: Pick<SandboxEnv, "harness" | "effort">,
  harnessVars: Record<string, string>,
  transcripts: TranscriptStore,
  onAuthRefreshed: (credential: string) => Promise<void>,
  tmpRoot: string,
): Harness {
  const options = { transcripts, env: harnessVars, tmpRoot };
  // Claude Code's and the Agent SDK's `--effort` per tier; the other harnesses have none.
  const effort = env.effort === undefined ? {} : { effort: env.effort };
  if (env.harness === "codex") return new CodexHarness({ ...options, onAuthRefreshed });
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
