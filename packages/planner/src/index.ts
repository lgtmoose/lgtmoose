/**
 * @lgtmoose/planner: works out what to review and in what order, without a model call.
 */
export { parseGitattributes, type GeneratedAttribute } from "./gitattributes.js";
export {
  NO_SCRIPT_OUTPUTS,
  scriptOutputMatcher,
  programOf,
  scriptOutputs,
  type ScriptOutput,
} from "./script-outputs.js";
export {
  ATTRIBUTE,
  SCRIPT_OUTPUT,
  DEFAULT_SKIP,
  TEST_GLOBS,
  globMatcher,
  hasGeneratedMarker,
  headerHasMarker,
  includeMatcher,
  isMarkedGenerated,
  skipClassifier,
  type FileHeaders,
  type Skip,
  type SkipReason,
} from "./classify.js";
export { readHeaders } from "./headers.js";
export {
  BINARY_LOCKFILE_NOTE,
  KNOWN_PACKAGE_HOSTS,
  clearedByRegistries,
  lockfileNotes,
  type LockfileNoteOptions,
} from "./lockfile.js";
export {
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_LINES,
  OTHER_TIER,
  TEST_TIER,
  changedLines,
  checkpointAfter,
  planReview,
  readingDepth,
  remainingBatches,
  tierClassifier,
  toBatches,
  type Batch,
  type Checkpoint,
  type Plan,
  type PlanOptions,
  type PlannedFile,
  type ReadingDepth,
  type SkippedFile,
  type Tier,
} from "./plan.js";
