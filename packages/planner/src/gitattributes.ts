import picomatch from "picomatch";

/**
 * Whether `.gitattributes` marks a path generated (`linguist-generated`, NIC-1201): true, false,
 * or undefined when no line says either. The file must come from the base commit, not the PR's
 * head, so a PR can't hide its own files by marking them generated.
 */
export type GeneratedAttribute = (path: string) => boolean | undefined;

interface Rule {
  test: (path: string) => boolean;
  /** null: `!linguist-generated`, which makes the attribute unspecified again. */
  value: boolean | null;
}

/**
 * The value a `linguist-generated` attribute sets on a line: true, false, null for
 * `!linguist-generated` (unspecified, which resets what earlier lines set), or undefined when
 * the line doesn't mention it.
 */
function generatedValue(attributes: readonly string[]): boolean | null | undefined {
  let value: boolean | null | undefined;
  for (const attribute of attributes) {
    if (attribute === "linguist-generated" || attribute === "linguist-generated=true") {
      value = true;
    } else if (attribute === "-linguist-generated" || attribute === "linguist-generated=false") {
      value = false;
    } else if (attribute === "!linguist-generated") {
      value = null;
    }
  }
  return value;
}

/**
 * A gitattributes pattern as a matcher, by git's rules: a pattern with no slash matches the
 * file name at any depth; one with a slash (other than a trailing one) is relative to the
 * repository root; `**` matches across directories. A pattern ending in `/` names a directory,
 * which gitattributes never applies to files, so it matches nothing.
 */
function patternTest(pattern: string): ((path: string) => boolean) | undefined {
  if (pattern.endsWith("/")) return undefined;
  const rooted = pattern.startsWith("/");
  const anchored = rooted ? pattern.slice(1) : pattern;
  const glob = rooted || anchored.includes("/") ? anchored : `**/${anchored}`;
  if (glob === "" || glob === "**/") return undefined;
  // The fnmatch gitattributes uses has no braces or extglobs: `{a,b}` and `+(x)` are literal.
  return picomatch(glob, { dot: true, nobrace: true, noextglob: true });
}

/** Splits one line into its pattern and attributes, or undefined for a comment or a blank line. */
function splitLine(line: string): { pattern: string; attributes: string[] } | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return undefined;
  let pattern: string;
  let rest: string;
  if (trimmed.startsWith('"')) {
    // A quoted pattern (one with spaces): up to the closing quote, backslash escapes undone.
    const end = trimmed.indexOf('"', 1);
    if (end === -1) return undefined;
    pattern = trimmed.slice(1, end).replace(/\\(.)/g, "$1");
    rest = trimmed.slice(end + 1);
  } else {
    const space = trimmed.search(/\s/);
    if (space === -1) return undefined;
    pattern = trimmed.slice(0, space);
    rest = trimmed.slice(space);
  }
  // `!pattern` (negative patterns) aren't allowed in gitattributes: git ignores such a line.
  if (pattern === "" || pattern.startsWith("!")) return undefined;
  return { pattern, attributes: rest.trim().split(/\s+/).filter(Boolean) };
}

/**
 * The `linguist-generated` attribute from a `.gitattributes` file's text. As in git, a later
 * line wins over an earlier one for the same path. Only the root file is read: one in a
 * subdirectory isn't.
 */
export function parseGitattributes(text: string | undefined): GeneratedAttribute {
  const rules: Rule[] = [];
  for (const line of (text ?? "").split("\n")) {
    const split = splitLine(line);
    if (split === undefined) continue;
    const value = generatedValue(split.attributes);
    if (value === undefined) continue;
    const test = patternTest(split.pattern);
    if (test !== undefined) rules.push({ test, value });
  }
  return (path) => {
    for (let i = rules.length - 1; i >= 0; i--) {
      const rule = rules[i] as Rule;
      if (rule.test(path)) return rule.value ?? undefined;
    }
    return undefined;
  };
}
