import { isInside } from "../paths.js";

/**
 * Top-level directories denied as a second layer behind the CLI's read boundary
 * (`grokBuildCliConfig`), and the only layer where the CLI doesn't apply it: the CLI's own
 * environment (`/proc/self/environ` holds `CURSOR_API_KEY`), system and user files, and other
 * mounts. One that holds the run's workspace can't be denied (deny beats allow), so it's left
 * out; only the read boundary confines reads there.
 */
export const DENIED_ROOTS = [
  "/proc",
  "/sys",
  "/dev",
  "/etc",
  "/root",
  "/home",
  "/Users",
  "/tmp",
  "/var",
  "/opt",
  "/usr",
  "/run",
  "/srv",
  "/mnt",
  "/media",
  "/boot",
  "/lib",
  "/bin",
  "/sbin",
  "/snap",
  "/work",
  "/private",
  "/Volumes",
] as const;

/**
 * Tool rules for every run (https://cursor.com/docs/cli/reference/permissions). The run also
 * uses `--mode ask`, which is read-only, and never `--force`, so a proposed change isn't applied.
 * Deny rules win over allow rules, so nothing in the workspace can allow what's denied here:
 * - no file writes anywhere;
 * - no shell commands at all, git included (stricter than the review contract, which allows git
 *   reads; the diff and file contents are in the prompt, and the Read tool covers the rest);
 * - no web fetches and no MCP tools.
 */
export const GROK_BUILD_DENIED_TOOLS = [
  "Write(**)",
  "Shell(*)",
  "WebFetch(*)",
  "Mcp(*:*)",
] as const;

/**
 * The run's permissions for a workspace at `workspace` (a real, absolute path). The allow rule
 * isn't what confines reads: the pinned CLI blocks a read only by an explicit deny rule, unless
 * its read boundary is the workspace (`grokBuildCliConfig`). Under that boundary, the allow rule
 * is the one path outside the CLI's workspace roots that the run's rules add, and it names the
 * workspace anyway. There is no `Read(**)`: unlike Claude Code's `--restricted`, it isn't
 * confined to the workspace, so a prompt-injected model could read the key from
 * `/proc/self/environ` and encode it into a finding. The denies hold whether or not the read
 * boundary applies (see `grokBuildCliConfig`).
 */
export function grokBuildPermissions(workspace: string): { allow: string[]; deny: string[] } {
  const denied = DENIED_ROOTS.filter((dir) => !isInside(dir, workspace));
  return {
    allow: [`Read(${workspace}/**)`],
    deny: [...GROK_BUILD_DENIED_TOOLS, ...denied.map((dir) => `Read(${dir}/**)`), "Read(~/**)"],
  };
}

/**
 * The run's `cli-config.json`, for a workspace at `workspace` (a real, absolute path).
 *
 * `sandbox.readBoundary: "workspace"` makes the CLI refuse a read outside its workspace roots
 * (the run's working directory, the workspace copy), the `Read` allow rules and a fixed list of
 * system paths such as `/usr/lib` and `/etc/ssl/certs`, most of which the deny rules cover (not
 * `/lib64`, `/nix/store` or `/nix/var/nix/profiles`). The Read tool asks for approval, which a
 * headless run without `--force` refuses, and Grep drops such files from its results. The
 * pinned CLI checks this on each tool call itself, not in its kernel sandbox, so it holds with
 * `--sandbox disabled` (`grokBuildArgs`). Without it the boundary is
 * "system", and a read is blocked only by a deny rule. Two limits, from the pinned CLI's code: it
 * honours the setting only while its vendor's read-control feature flag
 * (`sandbox_read_control_portal`) is on for the account, else it falls back to "system"; and its
 * directory listing (`ls`) isn't checked against the boundary or the deny rules. The CLI accepts
 * the key; a config holding a value it rejects is renamed to `cli-config.json.bad` and replaced
 * with its defaults, deny rules and all, so the adapter fails an attempt that leaves that backup.
 */
export function grokBuildCliConfig(workspace: string): string {
  return `${JSON.stringify(
    {
      version: 1,
      editor: { vimMode: false },
      permissions: grokBuildPermissions(workspace),
      sandbox: { readBoundary: "workspace" },
    },
    null,
    2,
  )}\n`;
}
