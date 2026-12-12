import { z } from "zod";

/**
 * What the walkthrough role returns for a pull request (NIC-1641): two sentences on what it does,
 * and its changes grouped by area. It's model output over the PR's untrusted text, so the summary
 * escapes every field, and files that aren't in the PR are dropped (`keepPrFiles`). It never feeds
 * into findings or the decision.
 */
export const WALKTHROUGH_LIMITS = {
  summary: 400,
  /** Sentences in `summary`. */
  sentences: 2,
  groups: 8,
  area: 60,
  filesPerGroup: 20,
  path: 300,
  change: 200,
} as const;

/** Sentences in plain text: runs ending at `.`, `!` or `?` followed by a space or the end. */
function sentenceCount(text: string): number {
  return text
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter((part) => part.trim() !== "").length;
}

export const walkthroughGroupSchema = z
  .object({
    area: z
      .string()
      .min(1)
      .max(WALKTHROUGH_LIMITS.area)
      .describe("A short name for the part of the code, such as API or Tests."),
    files: z
      .array(z.string().min(1).max(WALKTHROUGH_LIMITS.path))
      .min(1)
      .max(WALKTHROUGH_LIMITS.filesPerGroup)
      .describe("Paths of the pull request's files in this area, exactly as listed."),
    change: z
      .string()
      .min(1)
      .max(WALKTHROUGH_LIMITS.change)
      .describe("What changed in these files, in one short plain sentence."),
  })
  .strict();

export const walkthroughSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .max(WALKTHROUGH_LIMITS.summary)
      .refine((text) => sentenceCount(text) <= WALKTHROUGH_LIMITS.sentences, {
        message: `At most ${WALKTHROUGH_LIMITS.sentences} sentences.`,
      })
      .describe(
        `What the pull request does, in at most ${WALKTHROUGH_LIMITS.sentences} plain sentences.`,
      ),
    groups: z
      .array(walkthroughGroupSchema)
      .min(1)
      .max(WALKTHROUGH_LIMITS.groups)
      .describe(`The changes by area, at most ${WALKTHROUGH_LIMITS.groups} rows, largest first.`),
  })
  .strict();

export type Walkthrough = z.infer<typeof walkthroughSchema>;
export type WalkthroughGroup = z.infer<typeof walkthroughGroupSchema>;

/**
 * The walkthrough with only the files the PR changes (`paths`), each listed once across the
 * table. A row left with no file is dropped; with no row left, there's no walkthrough.
 */
export function keepPrFiles(
  walkthrough: Walkthrough,
  paths: ReadonlySet<string>,
): Walkthrough | undefined {
  const seen = new Set<string>();
  const groups = walkthrough.groups.flatMap((group) => {
    const files = group.files.filter((path) => {
      if (!paths.has(path) || seen.has(path)) return false;
      seen.add(path);
      return true;
    });
    return files.length === 0 ? [] : [{ ...group, files }];
  });
  return groups.length === 0 ? undefined : { summary: walkthrough.summary, groups };
}
