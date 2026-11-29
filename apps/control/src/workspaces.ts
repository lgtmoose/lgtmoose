import { posix } from "node:path";
import type { Repo } from "@lgtmoose/git";

/**
 * A monorepo's workspace packages at head (NIC-1201), so a bare import of one
 * (`@acme/schemas`, `@acme/schemas/day-part`) relates the importing file to that package's
 * files, as a relative import does. Read from `pnpm-workspace.yaml`, or else the root
 * `package.json`'s `workspaces`, and each package's own `package.json` name.
 */
export interface WorkspaceLayout {
  /** The package folder a bare import specifier names, or undefined when it isn't one of ours. */
  packageOf(specifier: string): string | undefined;
  /** The workspace package folder a file is in (the deepest one), or undefined. */
  dirOf(path: string): string | undefined;
}

/** No workspace packages: bare imports relate nothing. */
export const NO_WORKSPACES: WorkspaceLayout = {
  packageOf: () => undefined,
  dirOf: () => undefined,
};

/** The most workspace packages read: a monorepo bigger than this relates by relative import only. */
const MAX_PACKAGES = 500;

/** A workspace glob as a regular expression: `*` is one path segment, `**` any number. */
export function globRegex(glob: string): RegExp {
  const clean = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  const source = clean
    .split("/")
    .map((segment, i, all) => {
      if (segment === "**") {
        // Zero or more whole segments: written with the separator that follows (or precedes).
        if (all.length === 1) return ".*";
        return i === all.length - 1 ? "\u0001" : "\u0002";
      }
      return (
        segment
          .split("*")
          // Regex characters literal, then `?` as one character of the segment.
          .map((piece) => piece.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("?", "[^/]"))
          .join("[^/]*")
      );
    })
    .join("/")
    .replaceAll("\u0002/", "(?:[^/]+/)*")
    // A trailing `**` is at least one folder: `packages/**` isn't `packages` itself.
    .replaceAll("/\u0001", "(?:/[^/]+)+");
  return new RegExp(`^${source}$`);
}

/**
 * The `packages:` list of a `pnpm-workspace.yaml`. A small reader for that one key (a block
 * list of plain or quoted strings, or a flow list), not a YAML parser: anything else in the file
 * is ignored.
 */
export function pnpmWorkspaceGlobs(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start === -1) return [];
  const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");
  const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(lines[start] ?? "");
  if (inline !== null) {
    return (inline[1] ?? "").split(",").map(unquote).filter(Boolean);
  }
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    // A sequence item, indented or at the key's own indentation (`packages:\n- a`).
    const item = /^\s*-\s*(.+?)\s*(?:#.*)?$/.exec(line);
    if (item === null) break;
    globs.push(unquote(item[1] ?? ""));
  }
  return globs.filter(Boolean);
}

/** The globs of a root `package.json`'s `workspaces` (an array, or `{ packages: [...] }`). */
export function packageJsonWorkspaces(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { workspaces?: unknown };
    const field = parsed.workspaces;
    let list: unknown = [];
    if (Array.isArray(field)) list = field;
    else if (field !== null && typeof field === "object" && "packages" in field) {
      list = (field as { packages: unknown }).packages;
    }
    return Array.isArray(list)
      ? list.filter((glob): glob is string => typeof glob === "string")
      : [];
  } catch {
    return [];
  }
}

/** Whether a folder is a workspace package folder by the globs; `!` exclusions win. */
function workspaceDirTest(globs: readonly string[]): (dir: string) => boolean {
  const include = globs.filter((glob) => !glob.startsWith("!")).map(globRegex);
  const exclude = globs
    .filter((glob) => glob.startsWith("!"))
    .map((glob) => globRegex(glob.slice(1)));
  return (dir) =>
    dir !== "" && include.some((test) => test.test(dir)) && !exclude.some((test) => test.test(dir));
}

/**
 * The layout from the package folders and their names. Pure. `globs` may hold `!` exclusions,
 * which win, as in pnpm and npm.
 */
export function workspaceLayout(
  globs: readonly string[],
  packages: readonly { dir: string; name: string | undefined }[],
): WorkspaceLayout {
  const inWorkspace = workspaceDirTest(globs);
  const byName = new Map<string, string>();
  const dirs: string[] = [];
  for (const { dir, name } of packages) {
    // A package is a folder whose package.json has a name: nothing can import one without.
    if (!inWorkspace(dir) || name === undefined) continue;
    dirs.push(dir);
    if (!byName.has(name)) byName.set(name, dir);
  }
  if (byName.size === 0) return NO_WORKSPACES;
  // Deepest first, so a nested package wins over the one around it.
  dirs.sort((a, b) => b.length - a.length);
  return {
    packageOf(specifier) {
      const parts = specifier.split("/");
      const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      return name === undefined ? undefined : byName.get(name);
    },
    dirOf(path) {
      return dirs.find((dir) => path.startsWith(`${dir}/`));
    },
  };
}

async function show(
  repo: Pick<Repo, "git">,
  headSha: string,
  path: string,
): Promise<string | undefined> {
  try {
    return await repo.git(["show", `${headSha}:${path}`]);
  } catch {
    return undefined;
  }
}

/**
 * The workspace layout at head. Never fails: one that can't be read is `NO_WORKSPACES`, and the
 * recheck relates by relative imports only, as before.
 */
export async function readWorkspaces(
  repo: Pick<Repo, "git" | "readBlobs">,
  headSha: string,
): Promise<WorkspaceLayout> {
  try {
    // pnpm's list, or, when there's none (no file, or no `packages:` key), the root package.json's.
    const pnpm = await show(repo, headSha, "pnpm-workspace.yaml");
    let globs = pnpm === undefined ? [] : pnpmWorkspaceGlobs(pnpm);
    if (globs.length === 0) {
      const root = await show(repo, headSha, "package.json");
      if (root !== undefined) globs = packageJsonWorkspaces(root);
    }
    if (globs.filter((glob) => !glob.startsWith("!")).length === 0) return NO_WORKSPACES;
    // Every package.json at head in a workspace folder, outside node_modules, with its blob: one
    // listing. The globs apply before the cap, and past the cap nothing is related by package.
    const inWorkspace = workspaceDirTest(globs);
    const listing = await repo.git(["ls-tree", "-r", "-z", headSha]);
    const manifests: { dir: string; blob: string }[] = [];
    for (const entry of listing.split("\0")) {
      const match = /^\d+ blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
      if (match === null) continue;
      const path = match[2] as string;
      if (!path.endsWith("/package.json") || path.split("/").includes("node_modules")) continue;
      const dir = posix.dirname(path);
      if (!inWorkspace(dir)) continue;
      manifests.push({ dir, blob: match[1] as string });
      if (manifests.length > MAX_PACKAGES) return NO_WORKSPACES;
    }
    const blobs = await repo.readBlobs(manifests.map((manifest) => manifest.blob));
    const packages = manifests.map(({ dir, blob }) => {
      try {
        const name = (JSON.parse(blobs.get(blob)?.toString("utf8") ?? "{}") as { name?: unknown })
          .name;
        return { dir, name: typeof name === "string" ? name : undefined };
      } catch {
        return { dir, name: undefined };
      }
    });
    return workspaceLayout(globs, packages);
  } catch {
    return NO_WORKSPACES;
  }
}
