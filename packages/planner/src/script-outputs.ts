import { posix } from "node:path";

/**
 * Files a package's own scripts write (NIC-1201): the value of an output flag in any command of
 * a `package.json` script, such as `openapi-typescript ./openapi.json -o ./src/generated.d.ts`
 * or `curl ... -o ./openapi.json`. Such a file is generated even without a header. Read from the
 * base commit's `package.json` files, never the PR head's, which the PR controls.
 */
export type ScriptOutput = (path: string) => boolean;

/** Long flags whose value is a file the command writes, whatever the program. */
const FILE_FLAGS = new Set(["--output", "--outfile", "--out-file"]);
/** Flags whose value is a directory the command writes into. */
const DIR_FLAGS = new Set(["--outdir", "--outDir", "--out-dir"]);

/**
 * Programs whose `-o` means "write the output to". Elsewhere `-o` means something else
 * (`jest -o` only changed tests, `grep -o` only the match, `sort -o f f` sorts in place), so it
 * counts only for these.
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
  "swagger-codegen",
  "openapi-generator",
  "openapi-generator-cli",
  "quicktype",
  "graphql-codegen",
  "flatc",
  "buf",
]);

/** Runners that start the program named after them: `npx x`, `pnpm exec x`, `yarn x`. */
const RUNNERS = new Set(["npx", "pnpx", "bunx", "yarn", "exec", "dlx", "pnpm", "bun", "npm"]);

/** The program a command runs: past env assignments and package-runner words, its base name. */
function programOf(parts: readonly string[]): string | undefined {
  for (const word of parts) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || RUNNERS.has(word) || word.startsWith("-")) {
      continue;
    }
    return posix.basename(word);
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
 * A flag's value as a repository path inside the package folder, or undefined when it isn't
 * one: a URL, an absolute or home path, a shell variable or glob, a path that leaves the package,
 * or (for a file) a word with neither a slash nor an extension, which is more likely a pattern
 * or an option value than a file.
 */
function insidePackage(dir: string, value: string, kind: "file" | "dir"): string | undefined {
  if (value === "" || value.startsWith("-")) return undefined;
  if (/[$`*?{}[\]~<>]|:\/\//.test(value) || value.startsWith("/")) return undefined;
  const clean = value.replace(/\/+$/, "");
  if (kind === "file" && !clean.includes("/") && !posix.extname(clean)) return undefined;
  const joined = posix.normalize(posix.join(dir === "" ? "." : dir, clean));
  if (joined === "." || joined === ".." || joined.startsWith("../")) return undefined;
  if (dir !== "" && joined !== dir && !joined.startsWith(`${dir}/`)) return undefined;
  // The package itself (`--outDir .`) is never all output.
  if (joined === dir) return undefined;
  return joined;
}

/**
 * Whether an output folder holds the package's own sources: its `src` folder, or the file its
 * `source` field names. Such a folder isn't all output, whatever a script writes into it.
 */
function holdsSources(dir: string, output: string, sources: readonly string[]): boolean {
  const own = [posix.join(dir === "" ? "." : dir, "src"), ...sources].map((path) =>
    posix.normalize(path),
  );
  return own.some((path) => path === output || path.startsWith(`${output}/`));
}

/**
 * The files and folders one package's scripts write, as repository paths. Each script is split
 * into commands on `&&`, `||`, `;` and `|`, and an output flag in any of them counts: `-o x`,
 * `--output x`, `--output=x`, `--outdir x`. Pure.
 */
export function scriptOutputs(
  dir: string,
  scripts: Readonly<Record<string, unknown>>,
  /** The package's own source entries as repository paths (its `source` field). */
  sources: readonly string[] = [],
): { files: string[]; dirs: string[] } {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const script of Object.values(scripts)) {
    if (typeof script !== "string") continue;
    for (const command of script.split(/&&|\|\||;|\|/)) {
      const parts = words(command);
      const dashO = DASH_O_PROGRAMS.has(programOf(parts) ?? "");
      const outputs: { at: number; kind: "file" | "dir"; value: string }[] = [];
      for (let i = 0; i < parts.length; i++) {
        const word = parts[i] as string;
        const eq = word.indexOf("=");
        const flag = eq > 0 && word.startsWith("--") ? word.slice(0, eq) : word;
        const inline = eq > 0 && word.startsWith("--") ? word.slice(eq + 1) : undefined;
        let kind: "file" | "dir";
        if (FILE_FLAGS.has(flag) || (dashO && flag === "-o")) kind = "file";
        else if (DIR_FLAGS.has(flag)) kind = "dir";
        else continue;
        const value = inline ?? parts[i + 1];
        if (value !== undefined)
          outputs.push({ at: inline === undefined ? i + 1 : i, kind, value });
        if (inline === undefined) i++;
      }
      // A path the same command also reads (`x -o f f`) is an input written in place, not output.
      const valueAt = new Set(outputs.map((output) => output.at));
      const inputs = new Set(
        parts
          .filter((word, i) => !valueAt.has(i) && !word.startsWith("-"))
          .map((word) => insidePackage(dir, word, "file"))
          .filter((path): path is string => path !== undefined),
      );
      for (const { kind, value } of outputs) {
        const path = insidePackage(dir, value, kind);
        if (path === undefined || inputs.has(path)) continue;
        if (kind === "dir" && holdsSources(dir, path, sources)) continue;
        (kind === "file" ? files : dirs).add(path);
      }
    }
  }
  return { files: [...files], dirs: [...dirs] };
}

/** A matcher over many packages' outputs. */
export function scriptOutputMatcher(
  packages: readonly {
    dir: string;
    scripts: Readonly<Record<string, unknown>>;
    /** Its `package.json` `source` field, relative to the package, when there is one. */
    source?: string | undefined;
  }[],
): ScriptOutput {
  const files = new Set<string>();
  const dirs: string[] = [];
  for (const { dir, scripts, source } of packages) {
    const root = dir === "." ? "" : dir;
    const sources = source === undefined ? [] : [posix.join(root === "" ? "." : root, source)];
    const outputs = scriptOutputs(root, scripts, sources);
    for (const file of outputs.files) files.add(file);
    dirs.push(...outputs.dirs);
  }
  return (path) => files.has(path) || dirs.some((dir) => path.startsWith(`${dir}/`));
}

/** No package scripts read: nothing is a script output. */
export const NO_SCRIPT_OUTPUTS: ScriptOutput = () => false;
