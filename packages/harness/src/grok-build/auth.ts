import { HarnessError } from "../harness.js";

/**
 * How the Grok Build CLI reaches the model. A user's API key and a service account's key are both
 * sent as `CURSOR_API_KEY`. Matches `HARNESS_AUTH["grok-build"]` in @lgtmoose/config. The CLI still
 * reads it since it became Grok Build; 2026.12.10-bbb5732 also reads `GROK_BUILD_API_KEY`, which the
 * run doesn't set.
 */
export type GrokBuildAuthMethod = "api-key" | "service-account";

export interface GrokBuildAuth {
  /** Variables the CLI needs. */
  env: Record<string, string>;
  /** Values to keep out of transcripts, errors and output. */
  secrets: string[];
}

/** Picks the Grok Build API key from the environment and passes on only that. */
export function grokBuildAuth(source: Readonly<Record<string, string | undefined>>): GrokBuildAuth {
  const key = source.CURSOR_API_KEY?.trim();
  if (!key) {
    throw new HarnessError(
      "auth",
      "No Grok Build credential found. Set CURSOR_API_KEY (a user or service-account API key).",
    );
  }
  return { env: { CURSOR_API_KEY: key }, secrets: [key] };
}
