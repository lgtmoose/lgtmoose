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
  /** The key's path, safe in a code span; empty for the file as a whole. */
  key: string;
  /** The rule it breaks, as Markdown. */
  rule: string;
  /** Its line in the file, from 1, when known. */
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
    if (!(error instanceof ConfigError)) return [{ key: "", rule: "can't be read as YAML" }];
    return error.issues.flatMap((issue): ConfigProblem[] => {
      const { keys, unknownKeys } = issue;
      if (keys === undefined) {
        const { line } = issue;
        return [
          line === undefined
            ? { key: "", rule: "not valid YAML" }
            : { key: "", rule: `not valid YAML (line ${line})`, line },
        ];
      }
      const at = (path: readonly PropertyKey[], rule: string): ConfigProblem => {
        const line = yamlKeyLine(text ?? "", path);
        return { key: safeKey(path), rule, ...(line === undefined ? {} : { line }) };
      };
      return unknownKeys === undefined
        ? [at(keys, inline(redactSensitive(issue.message).text.slice(0, MAX_RULE)))]
        : unknownKeys.map((key) => at([...keys, key], "unknown key"));
    });
  }
}

function problemList(problems: readonly ConfigProblem[]): string {
  const lines = problems
    .slice(0, MAX_PROBLEMS)
    .map(({ key, rule }) => (key === "" ? `- ${rule}` : `- \`${key}\`: ${rule}`));
  if (problems.length > MAX_PROBLEMS) lines.push(`- and ${problems.length - MAX_PROBLEMS} more`);
  return lines.join("\n");
}

/** An older deployment refuses a key that a newer version added. */
const VERSION_NOTE =
  "This is what the version of LGTMoose running here accepts: if a newer version added a key, upgrade LGTMoose before using it.";

/**
 * The finding on the pull request's own copy, when it changes the file and `text`, its text at
 * head, is invalid. It's on an added line, as the credential detector's are, so a fix outdates it:
 * the first bad key's that was added, else the first added line. A change that only deletes lines
 * has none: it's then on the bad key's line, outside the diff.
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
  const onAdded = problems.find(({ line }) => line !== undefined && added.includes(line));
  const named = onAdded ?? problems[0];
  const line = onAdded?.line ?? added[0];
  return {
    inline: line !== undefined,
    finding: {
      rule_category: "correctness",
      severity: "should_fix",
      path: file.path,
      line: line ?? named?.line ?? 1,
      side: "RIGHT",
      title: `This \`${REPO_CONFIG_PATH}\` is invalid: ${named?.key ? `\`${named.key}\`` : "it can't be read as YAML"}`,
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
    `\`${REPO_CONFIG_PATH}\` at this pull request's base is invalid, so LGTMoose can't review it:\n\n${problemList(problems)}`,
    `Fix it on the base branch. LGTMoose reads its config only from there, so it can't review the pull request that fixes it either: a person has to review and merge that one. A push or a review command then starts another review here. ${VERSION_NOTE}`,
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
        : `The copy on this pull request's branch is invalid too:\n\n${problemList(own)}`,
    );
  }
  return parts.join("\n\n");
}
