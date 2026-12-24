import type { FileDiff, Hunk } from "@lgtmoose/git";

/**
 * Hosts packages normally download from. A lockfile line that resolves a package anywhere else
 * is worth a look; it may be a private registry (add it to `registries` in .lgtmoose.yaml), or
 * a dependency swapped for a lookalike.
 */
export const KNOWN_PACKAGE_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "registry.npmmirror.com",
  "npm.pkg.github.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
  "index.rubygems.org",
  "repo.packagist.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "api.nuget.org",
  "pub.dev",
  "jsr.io",
  "deno.land",
];

/** Composer installs most packages straight from their Git host, so these are normal there. */
const COMPOSER_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "gitlab.com",
  "bitbucket.org",
];

/** The path of Cargo's default registry index, which lives on GitHub (`)` ends old lockfiles'). */
const CARGO_INDEX = /^\/rust-lang\/crates\.io-index\)?$/;

/** An address: its scheme, all it has before the first slash (see `hidesHost`), host and path. */
const URL_PATTERN =
  /\b((?:git\+)?(?:https?|ssh|git)):\/\/(?=([^/]*))(?:[^@/\s"']+@)?([^/:\s"']*)(?::\d+)?([^\s"'#?]*)/gi;

/**
 * A value that starts with an address without `scheme://`, such as `//host/x.tgz` or
 * `https:host/x.tgz`, but not with a word such as `//comment`. Some package managers download
 * from that host, and others from their registry.
 */
const PARTIAL_URL =
  /(?:"\s*|(?:["']:|[:=]\s)\s*(?:'\s*)?)(?:[/\\]{2,}|https?:(?!\/\/)[/\\]*)(?![\s/\\])(?:'?[^\s"']*[./\\?#:][^\s"',}]|[^"/\\]*@)/i;

/** A download key's quoted value with an escape JSON doesn't have, on the line as written. */
const OTHER_ESCAPE =
  /\b(?:resolved|tarball|resolution|repo|url)["']?\s*(?:[:=]\s*)?"(?:[^"\\]|\\["\\/bfnrtu])*\\[^"\\/bfnrtu]/i;

/** Stands in for the host in a note, when the line may hide it. Never a trusted host. */
const HIDDEN_HOST = "an address that may hide its host";

/**
 * Lines whose URL is where a package is downloaded from. Other URLs (npm's `funding`,
 * `homepage`, `bugs`) are metadata and aren't checked. A bare `url` key only counts inside a
 * `dist` or `source` block: composer's JSON objects, or poetry's `[package.source]` table.
 */
const DOWNLOAD_KEY = /\b(resolved|tarball|resolution|remote|registry\+|git\+|git:\/\/|ssh:\/\/)/i;
const URL_KEY = /^\s*"?url"?\s*[:=]/i;
const BLOCK_OPEN = /"?([\w-]+)"?\s*[:=]\s*[{[]\s*$/;
/** A TOML table header such as `[package.source]` or `[[package]]`; its last segment names it. */
const TOML_TABLE = /^\s*\[{1,2}\s*(?:[\w-]+\.)*([\w-]+)\s*\]{1,2}\s*$/;

/** A quoted string as written, with its escapes. */
const QUOTED = /"(?:[^"\\]|\\.)*"/.source;
/** A package in bun.lock: `"a": ["a@1.0.0", "https://…"` or `"a": ["a@https://…"`. */
const BUN_ENTRY = new RegExp(
  String.raw`^\s*${QUOTED}\s*:\s*\[\s*(${QUOTED})(?:\s*,\s*(${QUOTED}))?`,
);
/** The name before a bun.lock package's version or address. */
const BUN_NAME = /^"(?:@[^"@/:\\]+\/)?[^"@/:\\]+@/;
/** A Yarn 4 package's resolution, up to its version or address. */
const YARN_NAME = /\s*resolution: "(?:@[^"@/]+\/)?[^"@/]+@/.source;
/** Git's short form of an SSH address in one: `"a@git@host:owner/repo.git#commit=…"`. */
const YARN_GIT_REPO = new RegExp(`^(${YARN_NAME})(?=git@)`);
/**
 * Bun's and Yarn 4's `git+ssh://git@host:owner/repo.git`, up to the colon. Not before a port
 * (`:22/`), nor a password (`user:password@host`), where the host comes later. An escape could
 * spell that `@`.
 */
const SSH_HOST = new RegExp(
  String.raw`^((?:"|${YARN_NAME})(?:git\+)?ssh:\/\/(?:[\w.-]+@)?[\w.-]+):(?!\d+\/|[^/"]*[@\\])`,
);
/**
 * Where uv.lock says a package comes from: its `source`, `sdist` and `wheels`. A `{ name = …`
 * line only refers to a package, which has its own entry.
 */
const UV_LINE = /^\s*(?:(?:source|sdist|wheels)\s*=|\{(?!\s*name\b))/;
const UV_ADDRESS = new RegExp(String.raw`[{,]\s*(?:url|git|registry)\s*=\s*(${QUOTED})`, "g");
/** Yarn 4's address of a tarball that isn't at its registry's usual path, percent-encoded. */
const YARN_ARCHIVE = /^\s*resolution: "[^"]*[:&]__archiveUrl=([^"&#]*)/;
/** Git's short form of an SSH address, as pnpm writes it: `repo: git@host:owner/repo.git`. */
const PNPM_GIT_REPO = /^(\s*resolution: \{(?:.*, )?repo: '?)([\w.-]+@[\w.-]+):/;

/** Schemes with no TLS: what they download can be replaced in transit. */
const PLAIN_SCHEMES = new Set(["http", "git"]);

/** Git hosts where the owner/repo in the path says whose code it is. */
const GIT_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "gitlab.com",
  "bitbucket.org",
]);

const INTEGRITY = /\b(integrity|checksum|shasum|resolution|sha(?:1|256|384|512)-|h1:)/i;
/** A checksum token on a line, removed before looking for versions (go.sum holds both). */
const CHECKSUM_TOKEN =
  /\b(?:h1:|sha(?:1|256|384|512)[-:=]|10c0\/)[A-Za-z0-9+/=_.-]+|\b(?:integrity|checksum|shasum)\b["':=\s]+[A-Za-z0-9+/=_.-]+/gi;
/** In `PYTHON_LOCKS`, a package's version, which needn't be semver-like, and a file's checksum. */
const TOML_VERSION = /^version = "([^"]*)"/;
const FILE_HASH = /\bhash = "(\w+):(\w+)"/;
/** The file's name: all of a `file` or `filename`, or the end of a `url` or `path`. */
const FILE_NAME = /\b(?:url|file|filename|path) = "(?:[^"?#]*\/)?([^"?#/]+)/;
/** A semver-like version, with any pre-release and build parts (not a following `.tgz`). */
const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?/g;

export interface LockfileNoteOptions {
  /**
   * Extra hosts to trust, and GitHub owners or repositories (`github.com/acme`,
   * `github.com/acme/tool`), from the repo's `registries` setting (base commit).
   */
  trustedHosts?: readonly string[];
}

interface DownloadUrl {
  scheme: string;
  host: string;
  path: string;
  line: number | undefined;
  /** See `githubRepo`. */
  github: string | undefined;
  /** The uv.lock package it belongs to, which has an address for each of its files. */
  entry: string | undefined;
}

/** Lockfiles that list a package's files, each with its name and `hash = "sha256:…"`. */
const PYTHON_LOCKS = ["uv.lock", "poetry.lock", "pdm.lock"];

function isPythonLock(path: string): boolean {
  return PYTHON_LOCKS.some((name) => isNamed(path, name));
}

function isNamed(path: string, name: string): boolean {
  return path === name || path.endsWith(`/${name}`);
}

/**
 * The line as the check reads it. Where a package manager writes an address another way, each
 * address becomes a `resolved "…"` line of its own, so it goes through the same checks and one
 * address's trust never covers another.
 */
function addressLines(path: string, text: string): string[] {
  if (isNamed(path, "bun.lock")) {
    const [, first, second] = BUN_ENTRY.exec(text) ?? [];
    if (first === undefined) return [text];
    const address = first
      .replace(BUN_NAME, '"')
      .replace(/^"github:/, '"https://github.com/')
      .replace(SSH_HOST, "$1/");
    return [address, second ?? '""'].map((value) => `resolved ${value}`);
  }
  if (isNamed(path, "uv.lock") && UV_LINE.test(text)) {
    return [...text.matchAll(UV_ADDRESS)].map(([, value]) => `resolved ${value}`);
  }
  const archive = YARN_ARCHIVE.exec(text)?.[1];
  if (archive !== undefined) {
    // Byte by byte, as a malformed escape makes decodeURIComponent throw.
    const url = archive.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    return [text, `resolved ${JSON.stringify(url)}`];
  }
  const pnpm = text.replace(PNPM_GIT_REPO, "$1ssh://$2/");
  // Decoding can hide such an escape from the check for it.
  if (OTHER_ESCAPE.test(text)) return [pnpm];
  const decoded = decodeStrings(text);
  const yarn = decoded.replace(YARN_GIT_REPO, "$1ssh://").replace(SSH_HOST, "$1/");
  return [yarn === decoded ? pnpm : yarn];
}

/**
 * The line with its double-quoted strings decoded, and without the characters a URL parser drops.
 * JSON and Yarn 1 write JSON's escapes. YAML and TOML have others too: a string with one of those
 * stays as written (see `OTHER_ESCAPE`).
 */
function decodeStrings(text: string): string {
  const decoded = text.replace(/"(?:[^"\\]|\\.?)*"?/g, (string) => {
    // A raw tab is dropped before the escapes are read, as JSON refuses it.
    const quoted = string.replace(/\p{Cc}/gu, "");
    let value = quoted;
    try {
      if (quoted.includes("\\")) {
        value = `"${String(JSON.parse(quoted)).replaceAll('"', "%22")}"`;
      }
    } catch {
      // Not JSON's: left as written.
    }
    return value.replace(/\p{Cc}/gu, "");
  });
  return decoded.replaceAll("\uFEFF", "");
}

/**
 * Whether an address's host could be read as another than the one `URL_PATTERN` finds, from what
 * comes before its first slash (`authority`) and before the address (`before`). `?`, `#` and a
 * backslash end the host for some readers; a space, a quote or a second `@` before the last `@`
 * puts the real host after it; and a host can go on after a single quote. A space counts only
 * where the address starts a value, not in prose.
 */
function hidesHost(authority: string, before: string): boolean {
  const user = authority.slice(0, Math.max(0, authority.lastIndexOf("@")));
  if (/\s/.test(user)) return /["'@+:=]/.test(before.trimEnd().slice(-1));
  return (
    /^[^\s"']*\\/.test(authority) ||
    /["'?#@]/.test(user) ||
    /^[^\s"']*'[^\s"]*\.[^\s"',.]/.test(authority)
  );
}

/** Download URLs on the hunk's added or removed lines. */
function downloadUrls(path: string, hunk: Hunk, kind: "add" | "del"): DownloadUrl[] {
  const found: DownloadUrl[] = [];
  let block = "";
  let entry = 0;
  for (const line of hunk.lines) {
    const whole = decodeStrings(line.text);
    const opened = BLOCK_OPEN.exec(whole) ?? TOML_TABLE.exec(whole);
    if (opened?.[1] !== undefined) block = opened[1].toLowerCase();
    if (line.text.trim() === "[[package]]") entry += 1;
    if (line.kind !== kind) continue;
    for (const written of addressLines(path, line.text)) {
      const urls = lineUrls(written, block);
      found.push(
        ...urls.map((url) => ({
          ...url,
          line: kind === "add" ? line.newLine : line.oldLine,
          entry: isNamed(path, "uv.lock") ? `${hunk.newStart}:${entry}` : undefined,
        })),
      );
    }
  }
  return found;
}

/** Download URLs on one line, `block` being the block it's in (see `URL_KEY`). */
function lineUrls(line: string, block: string): Omit<DownloadUrl, "line" | "entry">[] {
  const text = decodeStrings(line);
  const isDownload =
    DOWNLOAD_KEY.test(text) || (URL_KEY.test(text) && (block === "dist" || block === "source"));
  if (!isDownload) return [];
  const found: Omit<DownloadUrl, "line" | "entry">[] = [];
  const hidden = { scheme: "", host: HIDDEN_HOST, path: "", github: undefined };
  if (PARTIAL_URL.test(text) || OTHER_ESCAPE.test(line)) found.push(hidden);
  const github = githubRepo(line);
  for (const match of text.matchAll(URL_PATTERN)) {
    const [, scheme = "", authority = "", host = "", path = ""] = match;
    const start = match.index + scheme.length + "://".length;
    if (
      hidesHost(authority, text.slice(0, match.index)) ||
      (host === "" && (text[start] === "/" || match[0].includes("@")))
    ) {
      found.push(hidden);
      continue;
    }
    // No host: prose, such as "over https:// only".
    if (host === "") continue;
    if (host.toLowerCase() === "github.com" && CARGO_INDEX.test(path)) continue;
    found.push({
      scheme: scheme.toLowerCase().replace(/^git\+/, ""),
      host: host.toLowerCase(),
      path,
      github,
    });
  }
  return found;
}

/** `owner/repo` of a Git host URL (`/repos/owner/repo/...` on api.github.com). */
function repoOf(url: DownloadUrl): string | undefined {
  if (!GIT_HOSTS.has(url.host)) return undefined;
  const parts = url.path.split("/").filter((part) => part !== "");
  const [owner, repo] =
    url.host === "api.github.com" && parts[0] === "repos" ? parts.slice(1) : parts;
  if (owner === undefined || repo === undefined) return undefined;
  return `${owner}/${repo.replace(/\.git$/, "")}`.toLowerCase();
}

/** A GitHub download: a plain path under `owner/repo`, and a query or fragment at most. */
const GITHUB_URL =
  /(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?(?:api\.github\.com\/repos|codeload\.github\.com|github\.com)\/([a-z0-9-]+\/[a-z0-9._-]+)(?:\/[a-z0-9._+@~=-]+)*(?:[?#][^\s"'\\,{}]*)?/
    .source;

/** The whole lines a package manager writes one in: a quoted value or pnpm's braces. */
const GITHUB_LINES = [
  String.raw`"?\w+"?(?: ?[:=])? "(?:(?:@[\w.-]+\/)?[\w.-]+@)?${GITHUB_URL}",?`,
  String.raw`resolution: \{(?:\w+: [\w.+/=-]*, )*\w+: ${GITHUB_URL}(?:, \w+: [\w.+/=-]*)*\}`,
].map((line) => new RegExp(String.raw`^\s*${line}\s*$`, "i"));

/**
 * The `owner/repo` on GitHub a line downloads from, for `registries` (NIC-2272). The whole line
 * must match: a space, a quote or a dot segment may lead a package manager to another repository.
 * Any other line, as most of a git dependency's are, gives undefined and so keeps its note.
 */
function githubRepo(text: string): string | undefined {
  if (/\/\.{1,2}(?![^/"?#,}\s])/.test(text)) return undefined;
  return GITHUB_LINES.map((line) => line.exec(text)?.[1])
    .find((repo) => repo !== undefined)
    ?.replace(/\.git$/i, "")
    .toLowerCase();
}

/** Counts by key, keeping the first line each was seen on. An `entry` counts once for a key. */
function tally(
  items: { key: string; line: number | undefined; entry: string | undefined }[],
): { key: string; count: number; firstLine: number | undefined }[] {
  const byKey = new Map<string, { key: string; count: number; firstLine: number | undefined }>();
  const entries = new Set<string>();
  for (const { key, line, entry } of items) {
    if (entry !== undefined && entries.has(`${entry} ${key}`)) continue;
    entries.add(`${entry} ${key}`);
    const seen = byKey.get(key);
    if (seen === undefined) byKey.set(key, { key, count: 1, firstLine: line });
    else seen.count += 1;
  }
  return [...byKey.values()];
}

function packages(count: number, verb: string): string {
  return count === 1 ? `1 package ${verb}s` : `${count} packages ${verb}`;
}

/**
 * Added downloads of a repository whose owner changed in the same hunk: the same repo name
 * from a different owner, as when a package is swapped for a fork. A different repo name is a
 * different package (an add next to an update), not a swap.
 */
function repoChanges(path: string, hunk: Hunk): string[] {
  const ownersByName = new Map<string, Set<string>>();
  for (const url of downloadUrls(path, hunk, "del")) {
    const [owner, name] = repoOf(url)?.split("/") ?? [];
    if (owner === undefined || name === undefined) continue;
    ownersByName.set(name, (ownersByName.get(name) ?? new Set()).add(owner));
  }
  return downloadUrls(path, hunk, "add").flatMap((url) => {
    const [owner, name] = repoOf(url)?.split("/") ?? [];
    const before = name === undefined ? undefined : ownersByName.get(name);
    if (owner === undefined || before === undefined || before.has(owner)) return [];
    const was = [...before].map((o) => `${o}/${name}`).join(", ");
    return [
      `line ${url.line ?? "?"}: now downloads from ${url.host}/${owner}/${name}, replacing ${was}`,
    ];
  });
}

/**
 * A line that names a package entry: package-lock's `"node_modules/x": {`, Cargo's and poetry's
 * `name = "x"`, a yarn or pnpm entry header (`x@^1.0.0:`, `/x@1.0.0:`). Checksums are paired
 * with the nearest one, so two packages with the same version aren't mixed up.
 */
const PACKAGE_LINE = /^\s*"[^"]+"\s*:\s*\{\s*$|^\s*name\s*=|^\S.*:\s*$|^\s+\/?[^\s:]+@[^\s:]+:\s*$/;

/** The last version string on a line, ignoring checksum tokens (go.sum holds both). */
function lineVersion(text: string): string | undefined {
  return text.replace(CHECKSUM_TOKEN, " ").match(VERSION)?.at(-1);
}

/**
 * The checksum on a line, and what it is of: the rest of the line, or in `PYTHON_LOCKS` the file's
 * name and the kind of checksum. These add and drop a version's files, and an index can move them.
 * Older poetry.lock and pdm.lock files list them away from the version, so there the file's name
 * must hold one (`a-1.0.tar.gz`): `main.zip` may be of another version.
 */
function checksumOf(path: string, text: string): { of: string; value: string } | undefined {
  if (isPythonLock(path)) {
    const [, kind, value] = FILE_HASH.exec(text) ?? [];
    const file = FILE_NAME.exec(text)?.[1];
    if (value === undefined || file === undefined) return undefined;
    if (!isNamed(path, "uv.lock") && !/-\d/.test(file)) return undefined;
    return { of: `${kind} ${file}`, value };
  }
  if (!INTEGRITY.test(text)) return undefined;
  return { of: text.replace(CHECKSUM_TOKEN, " ").trim(), value: text.trim() };
}

/**
 * Checksums that changed while the version they belong to didn't. Each checksum line is paired
 * with the version nearest above it on its own side (or on its own line), so a checksum swap
 * next to a legitimate bump in the same hunk is still found.
 */
function sameVersionChecksums(path: string, hunk: Hunk): string[] {
  const before = new Map<string, Set<string>>();
  const after = new Map<string, { value: string; line: number | undefined; version: string }>();
  // Per side: the nearest package identity line and version above the current line.
  const old = { name: "", version: "" };
  const now = { name: "", version: "" };
  for (const line of hunk.lines) {
    const sides = { add: [now], del: [old], context: [old, now] }[line.kind];
    const version = isPythonLock(path) ? TOML_VERSION.exec(line.text)?.[1] : lineVersion(line.text);
    const name = PACKAGE_LINE.test(line.text) ? line.text.trim() : undefined;
    for (const side of sides) {
      if (name !== undefined) side.name = name;
      if (version !== undefined) side.version = version;
    }
    const checksum = checksumOf(path, line.text);
    if (line.kind === "context" || checksum === undefined) continue;
    if (line.kind === "del") {
      const key = `${old.name}|${old.version}|${checksum.of}`;
      before.set(key, (before.get(key) ?? new Set()).add(checksum.value));
    } else {
      after.set(`${now.name}|${now.version}|${checksum.of}`, {
        value: checksum.value,
        line: line.newLine,
        version: now.version,
      });
    }
  }
  return [...after].flatMap(([key, { value, line, version }]) => {
    const was = before.get(key);
    if (was === undefined || was.has(value)) return [];
    const of = version === "" ? "" : ` (version ${version})`;
    return [`line ${line ?? "?"}: a checksum changed with no version change${of}`];
  });
}

/**
 * What a reviewer should know about a lockfile change without reading it: packages resolved
 * from hosts that aren't known or trusted (one note per host), downloads without TLS, downloads
 * moved to a fork (same repo, new owner), and checksums that changed without a version change
 * (the same version from different contents). Lockfiles stay out of
 * the prompt; these notes go in the review summary.
 */
export function lockfileNotes(file: FileDiff, options: LockfileNoteOptions = {}): string[] {
  const trusted = new Set([
    ...KNOWN_PACKAGE_HOSTS,
    ...(isNamed(file.path, "composer.lock") ? COMPOSER_HOSTS : []),
    ...(options.trustedHosts ?? []).map((host) => host.toLowerCase()),
  ]);
  const added = file.hunks.flatMap((hunk) => downloadUrls(file.path, hunk, "add"));
  const hostNotes = tally(
    added
      .filter(({ host, github = "" }) => {
        const from = [host, `github.com/${github.split("/")[0]}`, `github.com/${github}`];
        return !from.some((source) => trusted.has(source));
      })
      .map((url) => ({ key: url.host, line: url.line, entry: url.entry })),
  ).map(
    ({ key, count, firstLine }) =>
      `${packages(count, "resolve")} from ${key}${key === HIDDEN_HOST ? "" : ", not a known registry"} (first at line ${firstLine ?? "?"})`,
  );
  const plainNotes = tally(
    added
      .filter((url) => PLAIN_SCHEMES.has(url.scheme))
      .map((url) => ({ key: `${url.scheme}://${url.host}`, line: url.line, entry: url.entry })),
  ).map(
    ({ key, count, firstLine }) =>
      `${packages(count, "download")} over ${key} without TLS (first at line ${firstLine ?? "?"})`,
  );
  const repoNotes = [...new Set(file.hunks.flatMap((hunk) => repoChanges(file.path, hunk)))];
  const checksumNotes = file.hunks.flatMap((hunk) => sameVersionChecksums(file.path, hunk));
  return [...hostNotes, ...plainNotes, ...repoNotes, ...checksumNotes];
}

/**
 * Whether a note is one `registries` can clear: an unknown host, in a form the setting accepts.
 * The other notes (no TLS, a changed owner or checksum, a binary lockfile) stay whatever it lists.
 */
export function clearedByRegistries(note: string): boolean {
  return / from [a-z0-9-]+(?:\.[a-z0-9-]+)+, not a known registry \(/.test(note);
}

/** The note for a binary lockfile, which can't be scanned. */
export const BINARY_LOCKFILE_NOTE =
  "binary lockfile changed and can't be checked for swapped dependencies; consider the text lockfile (bun.lock for Bun)";
