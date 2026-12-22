import { globMatcher } from "@lgtmoose/planner";
import type { HumanApprovalMatch } from "@lgtmoose/summary";
import type { PreparedReview } from "./pipeline.js";

/**
 * Whether a PR needs a person's approval by its base commit's `gate.human_approval` (NIC-1983),
 * and what matched; undefined when nothing did, or it isn't set.
 *
 * It judges the whole PR on every run, an incremental one included: `paths` against `prFiles`,
 * git's own list of the files between the merge base and the head (never GitHub's paged one),
 * skipped, deleted and binary files among them, with a renamed file matching on either name;
 * `over_lines` against the additions plus deletions GitHub gives for the PR. Either one unknown
 * while its key is set counts as matching, so a missing list or count never lets a PR through.
 */
export function humanApprovalMatch(
  prepared: Pick<PreparedReview, "config" | "prFiles" | "kind" | "files"> & {
    pr: Pick<PreparedReview["pr"], "changedLines">;
  },
): HumanApprovalMatch | undefined {
  const { paths: globs = [], over_lines: over } = prepared.config.gate.human_approval ?? {};
  // `files` is the whole PR on a full review only.
  const files = prepared.prFiles ?? (prepared.kind === "full" ? prepared.files : undefined);
  const matches = globMatcher(globs);
  const paths = (files ?? []).flatMap((file) => {
    const hit = [file.path, file.oldPath].find(
      (path) => path !== undefined && matches(path) !== undefined,
    );
    return hit === undefined ? [] : [hit];
  });
  const pathsUnknown = globs.length > 0 && files === undefined;
  const { changedLines } = prepared.pr;
  const large = over !== undefined && (changedLines === undefined || changedLines > over);
  if (paths.length === 0 && !pathsUnknown && !large) return undefined;
  return {
    paths,
    ...(pathsUnknown ? { pathsUnknown: true as const } : {}),
    ...(large
      ? { lines: { over, ...(changedLines === undefined ? { unknown: true as const } : {}) } }
      : {}),
  };
}
