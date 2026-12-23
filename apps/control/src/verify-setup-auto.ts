import { readdir } from "node:fs/promises";

/**
 * `verify.setup: auto` (NIC-1384): one fixed install command, picked by which of these files is
 * at the root of the run's checkout.
 *
 * The setting is the base branch's, but the checkout is the pull request's head, so its author
 * decides which of the files are there. That picks one of the commands below, or blocks the run,
 * and nothing else: a file is matched by its exact name and never opened, and no other name or
 * content from the checkout goes in the command or in a reason. The command itself reads the
 * checkout and runs its install scripts, as a command in a `setup` list does.
 */
export interface AutoSetup {
  file: string;
  /** The program the base image must have. */
  tool: string;
  command: string;
  /** A `setup` for a base image without the tool, when the image can install it. */
  without?: string;
}

/** With pnpm, npm and uv, a lockfile that's out of date fails the command and isn't rewritten. */
export const AUTO_SETUPS: readonly AutoSetup[] = [
  {
    file: "pnpm-lock.yaml",
    tool: "pnpm",
    command: "pnpm install --frozen-lockfile",
    without: "setup: [npx --yes pnpm@10 install --frozen-lockfile]",
  },
  { file: "package-lock.json", tool: "npm", command: "npm ci" },
  {
    file: "uv.lock",
    tool: "uv",
    command: "uv sync --locked",
    without: "setup: [pip install uv, uv sync --locked]",
  },
  { file: "requirements.txt", tool: "pip", command: "pip install -r requirements.txt" },
  { file: "go.sum", tool: "go", command: "go mod download" },
];

/**
 * The command for a checkout, or why the run is blocked. Only a regular file counts: a symlink or
 * a directory with a lockfile's name is as if it weren't there.
 */
export async function autoSetup(checkout: string): Promise<AutoSetup | { blocked: string }> {
  // The directory's own names, never a lookup by name: that would ignore case on some disks.
  const files = new Set(
    (await readdir(checkout, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );
  const found = AUTO_SETUPS.filter(({ file }) => files.has(file));
  const [first] = found;
  if (first === undefined) {
    const names = AUTO_SETUPS.map(({ file }) => `\`${file}\``).join(", ");
    return {
      blocked: `\`setup: auto\` found no lockfile it knows at the repository's root (${names}); in \`.lgtmoose.yaml\` on the base branch, write the install commands instead, such as \`setup: [npm ci --prefix web]\`, or leave \`setup\` out when there's nothing to install`,
    };
  }
  if (found.length > 1) {
    const names = found.map(({ file }) => `\`${file}\``).join(" and ");
    const lines = found.map(({ command }) => `\`setup: [${command}]\``).join(" or ");
    return {
      blocked: `\`setup: auto\` found more than one lockfile at the repository's root (${names}); in \`.lgtmoose.yaml\` on the base branch, write the one to use instead: ${lines}`,
    };
  }
  return first;
}

/**
 * What to do when a run's `setup: auto` command failed, from its stored setup input. Undefined
 * when the input isn't one of the commands above, so no other text reaches the comment.
 */
export function autoSetupHint(input: string | undefined): string | undefined {
  const ran = AUTO_SETUPS.find(({ command }) => input === setupInput([command]));
  if (ran === undefined) return undefined;
  const instead =
    ran.without === undefined
      ? ""
      : `, or write your own list, such as \`${ran.without}\`, in \`.lgtmoose.yaml\` on the base branch`;
  return `\`setup: auto\` ran \`${ran.command}\`, and the setup task's log says why it failed; if \`${ran.tool}\` wasn't found, use a base image that has it${instead}`;
}

/** The setup task's input (version 1): the commands only, never an environment value (NIC-1382). */
export function setupInput(commands: readonly string[]): string {
  return JSON.stringify({ version: 1, commands });
}
