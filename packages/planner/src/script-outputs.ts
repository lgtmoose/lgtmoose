import { posix } from "node:path";

/**
 * Files a package's own scripts write (NIC-1201): the value of an output flag in any command of
 * a `package.json` script, such as `openapi-typescript ./openapi.json -o ./src/generated.d.ts`
 * or `curl ... -o ./openapi.json`. Such a file is generated even without a header. Read from the
 * base commit's `package.json` files, never the PR head's, which the PR controls.
 */
export type ScriptOutput = (path: string) => boolean;

/** Flags whose value is a file the command writes. */
const FILE_FLAGS = new Set(["-o", "--output", "--outfile", "--out-file"]);
/** Flags whose value is a directory the command writes into. */
const DIR_FLAGS = new Set(["--outdir", "--outDir", "--out-dir"]);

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
  if (kind === "file" && joined === dir) return undefined;
  return joined;
}

/**
 * The files and folders one package's scripts write, as repository paths. Each script is split
 * into commands on `&&`, `||`, `;` and `|`, and an output flag in any of them counts: `-o x`,
 * `--output x`, `--output=x`, `--outdir x`. Pure.
 */
export function scriptOutputs(
  dir: string,
  scripts: Readonly<Record<string, unknown>>,
): { files: string[]; dirs: string[] } {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const script of Object.values(scripts)) {
    if (typeof script !== "string") continue;
    for (const command of script.split(/&&|\|\||;|\|/)) {
      const parts = words(command);
      for (let i = 0; i < parts.length; i++) {
        const word = parts[i] as string;
        const eq = word.indexOf("=");
        const flag = eq > 0 && word.startsWith("--") ? word.slice(0, eq) : word;
        const inline = eq > 0 && word.startsWith("--") ? word.slice(eq + 1) : undefined;
        let kind: "file" | "dir";
        if (FILE_FLAGS.has(flag)) kind = "file";
        else if (DIR_FLAGS.has(flag)) kind = "dir";
        else continue;
        const value = inline ?? parts[i + 1];
        if (inline === undefined) i++;
        const path = value === undefined ? undefined : insidePackage(dir, value, kind);
        if (path === undefined) continue;
        (kind === "file" ? files : dirs).add(path);
      }
    }
  }
  return { files: [...files], dirs: [...dirs] };
}

/** A matcher over many packages' outputs. */
export function scriptOutputMatcher(
  packages: readonly { dir: string; scripts: Readonly<Record<string, unknown>> }[],
): ScriptOutput {
  const files = new Set<string>();
  const dirs: string[] = [];
  for (const { dir, scripts } of packages) {
    const outputs = scriptOutputs(dir === "." ? "" : dir, scripts);
    for (const file of outputs.files) files.add(file);
    dirs.push(...outputs.dirs);
  }
  return (path) => files.has(path) || dirs.some((dir) => path.startsWith(`${dir}/`));
}

/** No package scripts read: nothing is a script output. */
export const NO_SCRIPT_OUTPUTS: ScriptOutput = () => false;
