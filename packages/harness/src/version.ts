/**
 * The Claude Code version the sandbox image installs (infra/sandbox/Dockerfile). The adapter's
 * flags and tool rules were checked against it. A test keeps the two in step.
 */
export const CLAUDE_CODE_VERSION = "2.1.332";

/**
 * The Codex CLI version the sandbox image installs (infra/sandbox/Dockerfile). The codex
 * adapter's flags, `-c` settings and JSONL events were checked against it. A test keeps the two
 * in step.
 */
export const CODEX_VERSION = "0.166.0";

/**
 * The Grok Build CLI (`agent`) build the sandbox image installs when a provider uses grok-build:
 * the Workflow stack passes it to infra/sandbox/Dockerfile as a build arg. This is the CLI that
 * https://cursor.com/install still installs as `agent`, not the unified `grok` 2.x CLI
 * (https://x.ai/cli/unified/install.sh), which takes its permissions from `~/.grok/config.toml`
 * and doesn't read the run's `cli-config.json`. The grok-build adapter runs `agent --version`
 * before each run and refuses any `agent` that doesn't print exactly this.
 * The grok-build adapter's flags, permissions file and JSON result were checked against this
 * build's `--help` and its bundled code; the newer 2026.12.10-bbb5732 has the same flags and JSON
 * result.
 */
export const GROK_BUILD_VERSION = "2026.11.10-731fb78";

/**
 * SHA-256 of that build's tarball per Docker architecture, which the image build checks. Each is
 * the one the vendor publishes next to the tarball
 * (`https://downloads.cursor.com/lab/<version>/linux/<x64|arm64>/agent-cli-package.tar.gz.sha256`),
 * and matched the downloaded tarball when recorded. Change them together with
 * `GROK_BUILD_VERSION`.
 */
export const GROK_BUILD_SHA256: Readonly<Record<"amd64" | "arm64", string>> = {
  amd64: "f39e124227aa179ae16ac0785e293cbe29218b2d1c167ba7adf68bfc8c3812a9",
  arm64: "5f211675d0e64e6a2f23e7c9bcb518a15855b924837145b5d2b414dc1c6dbf84",
};
