import { namesAny } from "../claude-code/touched.js";

/**
 * Whether a Codex review's commands named any of its batch's changed files, by the other
 * harnesses' path rule (NIC-2141). Safe to log: never a command, a path or output.
 */
export interface CodexReadCheck {
  /** `unknown`: no command named one, but the run printed something this version can't read. */
  outcome: "hit" | "miss" | "unknown";
  unknown?: "item type" | "command without text";
  commands: number;
  files: number;
  /** A command's own `workdir` isn't in Codex's events, so it doesn't show here. */
  changedDirectory: boolean;
}

/** Every item type Codex 0.166 prints. */
const ITEM_TYPE =
  /^(agent_message|reasoning|command_execution|file_change|mcp_tool_call|web_search|todo_list|error)$/;
/** `cd` or `pushd` where a command starts, or git told to run elsewhere. */
const CHANGES_DIRECTORY =
  /(^|[;&|({'"\n])\s*(cd|pushd)\s|\bgit\s+(-\S+\s+)*(-C\s|--git-dir\b|--work-tree\b)/;

export function codexReadCheck(
  items: readonly Record<string, unknown>[],
  files: readonly string[],
): CodexReadCheck {
  const ran = items.filter((item) => item.type === "command_execution").map((i) => i.command);
  const commands = ran.filter((command) => typeof command === "string");
  const counts = {
    commands: ran.length,
    files: files.length,
    changedDirectory: commands.some((command) => CHANGES_DIRECTORY.test(command)),
  };
  if (namesAny(commands, files)) return { outcome: "hit", ...counts };
  if (commands.length < ran.length)
    return { outcome: "unknown", unknown: "command without text", ...counts };
  if (!items.every((item) => ITEM_TYPE.test(String(item.type))))
    return { outcome: "unknown", unknown: "item type", ...counts };
  return { outcome: "miss", ...counts };
}
