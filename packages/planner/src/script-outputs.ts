import { posix } from "node:path";

/**
 * Files a package's own scripts write (NIC-1201): the value of a file-output flag in any command
 * of a `package.json` script, such as `openapi-typescript ./openapi.json -o ./src/generated.d.ts`
 * or `curl ... -o ./openapi.json`. Such a file is generated even without a header. Read from the
 * base commit's `package.json` files, never the PR head's, which the PR controls. Only files:
 * a folder a script writes into (`--outDir dist`) may hold hand-written files too
 * (`public/index.html`); build folders are skipped by the default globs, and any other needs
 * `skip:` or `linguist-generated`.
 */
export type ScriptOutput = (path: string) => boolean;

/** Long flags whose value is a file the command writes, whatever the program. */
const FILE_FLAGS = new Set(["--output", "--outfile", "--out-file"]);

/**
 * Programs whose `-o` names the file they write. Elsewhere `-o` means something else
 * (`jest -o` only changed tests, `grep -o` only the match, `sort -o f f` sorts in place) or a
 * folder (`openapi-generator -o out/`), so it counts only for these.
 */
const DASH_O_PROGRAMS = new Set([
  "curl",
  "wget",
  "openapi-typescript",
  "protoc",
  "gcc",
  "g++",
  "cc",
  "c++",
  "clang",
  "clang++",
  "go",
  "quicktype",
]);

/** Runners that start the program named after them: `npx x`, `pnpm exec x`, `yarn x`. */
const RUNNERS = new Set(["npx", "pnpx", "bunx", "yarn", "pnpm", "bun", "npm"]);

/** Subcommands that run a program, counted only right after a runner: `npm exec`, `bun x`. */
const RUN_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["exec", "x"]),
  pnpm: new Set(["exec", "dlx"]),
  yarn: new Set(["exec", "dlx"]),
  bun: new Set(["x", "exec"]),
};

/**
 * Each runner's flags that take the next word as a value (`pnpm --filter api exec x`). Per
 * runner: pnpm's `-w` is a switch (`--workspace-root`), npm's takes a workspace.
 */
const RUNNER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["-w", "--workspace", "--prefix", "-p", "--package"]),
  pnpm: new Set(["--filter", "-F", "-C", "--dir", "--package"]),
  yarn: new Set(["--cwd", "-p", "--package"]),
  bun: new Set(["--cwd", "--filter", "-p", "--package"]),
  npx: new Set(["-p", "--package"]),
  bunx: new Set(["-p", "--package"]),
  pnpx: new Set(["-p", "--package"]),
};

/** Wrappers that set the environment, then run the program after them. */
const ENV_WRAPPERS = new Set(["env", "cross-env", "dotenv", "dotenv-cli"]);

/**
 * The program a command runs: past env assignments, env wrappers, package-runner words and
 * their flags, by its base name without a version (`openapi-typescript@7`, `@scope/cli@1`).
 */
export function programOf(parts: readonly string[]): string | undefined {
  // The runner whose flags come next, if any, and whether its subcommand may come next.
  let runner: string | undefined;
  let subcommandNext = false;
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i] as string;
    if (runner !== undefined && RUNNER_VALUE_FLAGS[runner]?.has(word) === true) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word.startsWith("-")) continue;
    if (RUNNERS.has(word)) {
      runner = word;
      subcommandNext = RUN_SUBCOMMANDS[word] !== undefined;
      continue;
    }
    // `npm exec`, `bun x`, `pnpm dlx`: only right after a runner, so a program named `x` counts.
    if (subcommandNext && runner !== undefined && RUN_SUBCOMMANDS[runner]?.has(word) === true) {
      subcommandNext = false;
      continue;
    }
    subcommandNext = false;
    if (ENV_WRAPPERS.has(word)) {
      // `dotenv -e .env -- cmd`: the program follows `--` when there is one.
      const end = parts.indexOf("--", i + 1);
      if (end !== -1) i = end;
      continue;
    }
    // A trailing @version, keeping a scope's leading @.
    const name = word.replace(/(?<=.)@[^/@]*$/, "");
    return posix.basename(name);
  }
  return undefined;
}

/** The words of one command, with simple single and double quotes undone. */
function words(command: string): string[] {
  const out: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    out.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return out;
}

/**
 * A flag's value as a repository path to a file inside the package folder, or undefined when it
 * isn't one: a URL, an absolute or home path, a shell variable or glob, a path that leaves the
 * package, or a word with neither a slash nor an extension, which is more likely a pattern or an
 * option value than a file.
 */
function insidePackage(dir: string, value: string): string | undefined {
  if (value === "" || value.startsWith("-")) return undefined;
  if (/[$`*?{}[\]~<>]|:\/\//.test(value) || value.startsWith("/")) return undefined;
  const clean = value.replace(/\/+$/, "");
  if (!clean.includes("/") && !posix.extname(clean)) return undefined;
  const joined = posix.normalize(posix.join(dir === "" ? "." : dir, clean));
  if (joined === "." || joined === ".." || joined.startsWith("../")) return undefined;
  if (dir !== "" && !joined.startsWith(`${dir}/`)) return undefined;
  return joined;
}

/**
 * The files one package's scripts write, as repository paths. Each script is split into commands
 * on `&&`, `||`, `;` and `|`: `--output x`, `--output=x`, `--outfile x`, `--out-file x` count in
 * any of them, `-o x` only for `DASH_O_PROGRAMS`. A path the same command also reads
 * (`x -o f f`) is an input written in place, not output. Pure.
 */
export function scriptOutputs(dir: string, scripts: Readonly<Record<string, unknown>>): string[] {
  const files = new Set<string>();
  for (const script of Object.values(scripts)) {
    if (typeof script !== "string") continue;
    for (const command of script.split(/&&|\|\||;|\|/)) {
      const parts = words(command);
      const dashO = DASH_O_PROGRAMS.has(programOf(parts) ?? "");
      const outputs: { at: number; value: string }[] = [];
      for (let i = 0; i < parts.length; i++) {
        const word = parts[i] as string;
        const eq = word.indexOf("=");
        const flag = eq > 0 && word.startsWith("--") ? word.slice(0, eq) : word;
        const inline = eq > 0 && word.startsWith("--") ? word.slice(eq + 1) : undefined;
        if (!FILE_FLAGS.has(flag) && !(dashO && flag === "-o")) continue;
        const value = inline ?? parts[i + 1];
        if (value !== undefined) outputs.push({ at: inline === undefined ? i + 1 : i, value });
        if (inline === undefined) i++;
      }
      const valueAt = new Set(outputs.map((output) => output.at));
      const inputs = new Set(
        parts
          .filter((word, i) => !valueAt.has(i) && !word.startsWith("-"))
          .map((word) => insidePackage(dir, word))
          .filter((path): path is string => path !== undefined),
      );
      for (const { value } of outputs) {
        const path = insidePackage(dir, value);
        if (path !== undefined && !inputs.has(path)) files.add(path);
      }
    }
  }
  return [...files];
}

/** A matcher over many packages' outputs. */
export function scriptOutputMatcher(
  packages: readonly { dir: string; scripts: Readonly<Record<string, unknown>> }[],
): ScriptOutput {
  const files = new Set<string>();
  for (const { dir, scripts } of packages) {
    for (const file of scriptOutputs(dir === "." ? "" : dir, scripts)) files.add(file);
  }
  return (path) => files.has(path);
}

/** No package scripts read: nothing is a script output. */
export const NO_SCRIPT_OUTPUTS: ScriptOutput = () => false;
