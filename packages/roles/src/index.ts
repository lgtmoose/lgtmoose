/**
 * @lgtmoose/roles: the agent roles' prompts. A role turns a batch of diffs, the PR's text, the
 * repo's conventions and the selected rule packs into one prompt. The model reads it and
 * returns JSON (the reviewer's findings, the verifier's verdicts); plain code does the rest.
 */
export {
  directoryConventionsFor,
  readConventionFiles,
  readConventionFilesAt,
  readDirectoryConventionsAt,
  readReviewConventionsAt,
  scopedConventionsFor,
  type ConventionFile,
  type ConventionFiles,
  type ReadConventionsOptions,
  type ReviewConventions,
} from "./conventions.js";
export { placeFindings, quotes, type PlacedFindings } from "./placement.js";
export {
  formatRanges,
  renderBatch,
  renderBatchFile,
  relatedCodeIn,
  renderRelated,
  type BatchFile,
  type RelatedCode,
  type ReviewBatch,
  type ReviewDepth,
} from "./diff.js";
export {
  buildReviewerParts,
  buildReviewerPrompt,
  renderLearnings,
  type GeneratedChange,
  type PromptLearning,
  type ReviewerPromptParts,
  type PullRequestComment,
  type PullRequestInfo,
  type ReviewerPromptInput,
} from "./reviewer.js";
export {
  DEFAULT_EXCERPT_CONTEXT,
  DEFAULT_NITS_PER_RUN,
  VERIFIER_TIER,
  applyVerdicts,
  buildVerifierPrompt,
  codeExcerpt,
  hunkExcerpt,
  markUnverified,
  settleFindings,
  verdictsForRun,
  verificationNotice,
  verifierRuns,
  type AppliedVerdicts,
  type CodeExcerpt,
  type DroppedFinding,
  type VerificationStats,
  type VerifierPromptInput,
  type VerifyTarget,
} from "./verifier.js";
export {
  TICKET_CHECKER_TIER,
  buildTicketCoveragePrompt,
  type CheckedTicket,
  type TicketCoverageInput,
} from "./ticket-coverage.js";
export {
  NAMED_CHECKS_TIER,
  buildNamedChecksPrompt,
  type NamedCheckPrompt,
  type NamedChecksPromptInput,
} from "./named-checks.js";
export {
  VERIFY_PLANNER_TIER,
  buildVerifyPlanPrompt,
  verifyPlanAnswerSchema,
  type PlannedTicket,
  type VerifyPlanInput,
} from "./verify-plan.js";
export {
  REPLY_JUDGE_TIER,
  buildReplyJudgePrompt,
  type JudgedFinding,
  type ReplyJudgeInput,
} from "./reply-judge.js";
export { EXPLAINER_TIER, buildExplainPrompt, type ExplainInput } from "./explainer.js";
export { WALKTHROUGH_TIER, buildWalkthroughPrompt, type WalkthroughInput } from "./walkthrough.js";
export {
  MAX_RECHECK_FINDINGS,
  RECHECK_TIER,
  buildRecheckPrompt,
  type ClaimDiff,
  type RecheckPromptInput,
  type RecheckTarget,
} from "./recheck.js";
export {
  BOOTSTRAPPER_TIER,
  bootstrapPromptTexts,
  buildBootstrapPrompt,
  type BootstrapComment,
  type BootstrapPromptInput,
} from "./bootstrapper.js";
export {
  CROSS_FILE_LIMITS,
  CROSS_FILE_TIER,
  buildCrossFilePrompt,
  clipBatchNotes,
  collectBatchNotes,
  type BatchNotes,
  type CrossFilePromptInput,
  type ReviewedBatch,
  type SkippedPath,
} from "./cross-file.js";
export {
  BUILTIN_RULE_PACK_CATALOG,
  MANDATORY_RULE_PACKS,
  PRIVATE_RULE_PACK_DIR,
  REPO_RULE_PACK_LIMITS,
  RULE_PACK_DIR,
  RulePackError,
  availableRulePacks,
  loadRulePack,
  loadRulePacks,
  normalizeSelectedRulePacks,
  parseRulePack,
  selectRulePacks,
  type BuiltinRulePackSummary,
  type PackRule,
  type RulePack,
  type RulePackDirs,
  type RulePackSource,
  type SelectRulePacksOptions,
  type SelectedRulePacks,
} from "./rule-packs.js";
export {
  UNTRUSTED_TAG,
  escapeAttribute,
  escapeUntrusted,
  wrapUntrusted,
  type UntrustedAttributes,
} from "./untrusted.js";
export {
  FINDING_LIMITS,
  findingSchema,
  reviewerOutputSchema,
  verifierOutputSchema,
  type Finding,
  type ReviewerOutput,
  type Verdict,
  type VerifierOutput,
} from "@lgtmoose/core";
