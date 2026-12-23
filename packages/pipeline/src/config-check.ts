import { ConfigError, formatPath, parseRepoConfigYaml, yamlKeyLine } from "@lgtmoose/config";
import type { Finding } from "@lgtmoose/core";
import { hasTextAtHead, type FileDiff } from "@lgtmoose/git";
import { redactSensitive } from "@lgtmoose/learnings";
import { codeText, inline } from "@lgtmoose/summary";

/**
 * Checks a copy of `.lgtmoose.yaml` (NIC-2112): plain code, no model. A pull request's own copy is
 * untrusted. It's parsed only to say whether it's valid, and nothing in it is ever applied: the
 * base's config decides everything.
 *
 * What's said about a copy is its key paths and the schema's rules, never a value in it, and
 * never the YAML parser's message, which quotes the file.
 */

export const REPO_CONFIG_PATH = ".lgtmoose.yaml";

/** A copy longer than this (in UTF-16 code units) isn't checked. */
export const MAX_CHECKED_CONFIG = 64 * 1024;

/** The most problems named; the rest are counted. */
const MAX_PROBLEMS = 5;
/** Longest a key path or a rule may be. */
const MAX_KEY = 100;
const MAX_RULE = 300;

interface ConfigProblem {
  /** The key's path in the file; undefined for the file as a whole. */
  path?: readonly PropertyKey[];
  /** The rule it breaks, as the schema says it: not escaped. */
  rule: string;
  /** The line, from 1, where the file stops being YAML. */
  line?: number;
}

function safeKey(path: readonly PropertyKey[]): string {
  // A credential typed where a key goes is replaced before the cut, which could hide its shape.
  return codeText(redactSensitive(formatPath(path)).text.slice(0, MAX_KEY));
}

/** Why `parseRepoConfigYaml` refuses this text; empty when it doesn't. */
function configProblems(text: string | undefined): ConfigProblem[] {
  try {
    parseRepoConfigYaml(text);
    return [];
  } catch (error) {
    // Too many aliases, an unknown one or too much nesting: thrown as other errors.
    if (!(error instanceof ConfigError)) return [{ rule: "can't be read as YAML" }];
    return error.issues.flatMap(({ keys, unknownKeys, message, line }): ConfigProblem[] => {
      if (keys === undefined) {
        return [
          line === undefined
            ? { rule: "not valid YAML" }
            : { rule: `not valid YAML (line ${line})`, line },
        ];
      }
      return unknownKeys === undefined
        ? [{ path: keys, rule: message }]
        : unknownKeys.map((key) => ({ path: [...keys, key], rule: "unknown key" }));
    });
  }
}

/**
 * The first problems, as a list. `escape` is for text that goes to GitHub as it is: a finding's
 * body is escaped when its comment is written.
 */
function problemList(problems: readonly ConfigProblem[], escape = (text: string) => text): string {
  const lines = problems.slice(0, MAX_PROBLEMS).map(({ path, rule }) => {
    const said = escape(redactSensitive(rule).text.slice(0, MAX_RULE).replace(/\s+/g, " "));
    // The root itself has no key to show: a file that's a list, say.
    const key = safeKey(path ?? []);
    return key === "" ? `- ${said}` : `- \`${key}\`: ${said}`;
  });
  if (problems.length > MAX_PROBLEMS) lines.push(`- and ${problems.length - MAX_PROBLEMS} more`);
  return lines.join("\n");
}

/**
 * The finding's own category: the reviewer's findings are never merged into it, or it into them,
 * which would lose the problems its fingerprint is made of.
 */
const CONFIG_CATEGORY = "repo_config";
/** How its title opens. Stored findings are recognised by it, so don't change it. */
const TITLE_START = `This \`${REPO_CONFIG_PATH}\` is invalid: `;

/**
 * The problems the check's finding lists, for its fingerprint: its cited line can't tell two bad
 * keys apart, since a fingerprint ignores names. Read from the body, which is stored, so a new
 * finding and a stored one give the same. Two problems that read the same still match, such as
 * `can't be read as YAML` twice, and a syntax error whose line number changes is a new one.
 * Undefined for any other finding.
 */
export function configFindingProblems(finding: Finding): string | undefined {
  if (finding.rule_category !== CONFIG_CATEGORY || !finding.title.startsWith(TITLE_START)) {
    return undefined;
  }
  const list = finding.body.split("\n\n").find((part) => part.startsWith("- "));
  return list?.split("\n").sort().join("\n");
}

/** An older deployment refuses a key that a newer version added. */
const VERSION_NOTE =
  "This is what the version of LGTMoose running here accepts: if a newer version added a key, upgrade LGTMoose before using it.";

/**
 * The finding on the pull request's own copy, when it changes the file and `text`, its text at
 * head, is invalid. It's on an added line, as the credential detector's are: the first listed bad
 * key's that was added, else the first added line. A fix that doesn't touch that line, such as
 * adding a missing key, leaves it to the recheck to close. A change that only deletes lines has no
 * added line: it's then on the bad key's line, outside the diff.
 */
export function checkChangedConfig(
  file: FileDiff,
  text: string,
): { finding: Finding; inline: boolean } | undefined {
  if (!hasTextAtHead(file) || text.length > MAX_CHECKED_CONFIG) return undefined;
  const problems = configProblems(text);
  if (problems.length === 0) return undefined;
  const added = file.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line) =>
      line.kind === "add" && line.newLine !== undefined ? [line.newLine] : [],
    ),
  );
  // Only the listed ones: finding a key's line parses the file again.
  const listed = problems.slice(0, MAX_PROBLEMS).map(({ path, line }) => ({
    key: path === undefined ? "" : safeKey(path),
    line: path === undefined ? line : yamlKeyLine(text, path),
  }));
  const onAdded = listed.find(({ line }) => line !== undefined && added.includes(line));
  const named = onAdded ?? listed[0];
  const line = onAdded?.line ?? added[0];
  return {
    inline: line !== undefined,
    finding: {
      rule_category: CONFIG_CATEGORY,
      severity: "should_fix",
      path: file.path,
      line: line ?? named?.line ?? 1,
      side: "RIGHT",
      title: `${TITLE_START}${named?.key ? `\`${named.key}\`` : "the file as a whole"}`,
      body: `LGTMoose can't use this copy of \`${REPO_CONFIG_PATH}\`:\n\n${problemList(problems)}\n\nThis review used the base branch's config, so nothing here was applied. Once this copy is on the base branch, every review of a pull request into it fails until it's fixed. ${VERSION_NOTE}`,
      evidence: "(not shown: values in the config aren't repeated)",
    },
  };
}

/**
 * The failed check's summary when the config at the pull request's base is invalid; undefined when
 * it's valid. `headCopy` reads the copy at the pull request's head, for whether it's the fix: a
 * failed read leaves that out.
 */
export async function invalidBaseConfigSummary(
  base: string | undefined,
  headCopy: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const problems = configProblems(base);
  if (problems.length === 0) return undefined;
  const parts = [
    `\`${REPO_CONFIG_PATH}\` at this pull request's base is invalid, so LGTMoose can't review it:\n\n${problemList(problems, inline)}`,
    `Fix it on the base branch. LGTMoose reads its config only from there, so it can't review the pull request that fixes it either: a person has to review and merge that one. Then merge the base branch into this pull request's branch, or rebase onto it, to start another review: without that, this pull request can still be read at its old base. ${VERSION_NOTE}`,
  ];
  const head = await headCopy().then(
    (text) => ({ text }),
    () => undefined,
  );
  if (head !== undefined && head.text !== base && (head.text?.length ?? 0) <= MAX_CHECKED_CONFIG) {
    const own = configProblems(head.text);
    parts.push(
      own.length === 0
        ? "The copy on this pull request's branch is valid: if this pull request changes the file, merging it fixes this."
        : `The copy on this pull request's branch is invalid too:\n\n${problemList(own, inline)}`,
    );
  }
  return parts.join("\n\n");
}
