/**
 * @lgtmoose/summary: the one summary comment LGTMoose keeps on each PR, rendered from review
 * data, and the status label sync that goes with it.
 */
export {
  GITHUB_COMMENT_LIMIT,
  GROUP_FILES_OVER,
  MAX_MARKER_LENGTH,
  SUMMARY_MARKER_ROOM,
  VERIFY_PLAN_SECTION_LIMIT,
  moreReasonsText,
  openFindingsText,
  renderFailedChecks,
  renderGuardedHeld,
  renderHeadline,
  renderHeld,
  renderSummary,
  renderVerifyPlan,
  type HumanApprovalMatch,
  type MoneyReason,
  type ProviderUsage,
  type RoleBatches,
  type RenderOptions,
  type ReviewEvent,
  type SummaryCoverage,
  type SummaryDecision,
  type SummaryInput,
  type TicketCoverage,
  type TicketCoverageLevel,
} from "./render.js";
export { THREAD_NOT_RESOLVED, trimOwnComment } from "./own-comment.js";
export {
  syncStatusLabel,
  type LabelClient,
  type LabelSyncInput,
  type LabelSyncResult,
} from "./labels.js";
export {
  clip,
  codeSpan,
  codeText,
  htmlText,
  inline,
  midLine,
  inlineWithCode,
  link,
  paragraphs,
  proseWithCode,
} from "./markdown.js";
