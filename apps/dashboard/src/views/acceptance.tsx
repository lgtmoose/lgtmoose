import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, Table } from "../components.js";
import { count, percent, severityLabel, when } from "../format.js";
import type { FeedbackReport } from "../types.js";

export function loadAcceptance(): Promise<{ report: FeedbackReport | null }> {
  return api<{ report: FeedbackReport | null }>("/api/acceptance");
}

/** Acceptance by rule category, from the reconciler's daily feedback report. */
export function Acceptance({ report }: { report: FeedbackReport | null }): ReactNode {
  if (report === null) {
    return (
      <>
        <h1>Acceptance by rule category</h1>
        <p className="muted">No feedback report yet. The reconciler writes one each day.</p>
      </>
    );
  }
  return (
    <>
      <h1>Acceptance by rule category</h1>
      <p className="muted">
        {`Across every repository LGTMoose reviews, findings raised in the ${report.windowDays} days to ${when(report.generatedAt)}. Flagged: below ${percent(report.threshold)} with at least ${report.minSamples} answers.`}
      </p>
      {report.categories.length === 0 ? (
        <p className="muted">No findings in the window.</p>
      ) : (
        <Table
          headings={[
            "Category",
            "Findings",
            "Fixed",
            "Declined",
            "Disputed",
            "👍 / 👎",
            "Acceptance",
            "",
          ]}
          rows={report.categories.map((category) => [
            category.protected ? `${category.category} (protected)` : category.category,
            count(category.findings),
            count(category.fixed),
            count(category.declined),
            count(category.disputed),
            `${count(category.thumbsUp)} / ${count(category.thumbsDown)}`,
            percent(category.acceptance ?? undefined),
            category.flagged ? <span className="sev-should_fix">Flagged</span> : "",
          ])}
        />
      )}
      <h2>Declined in your repositories</h2>
      {report.declined.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <Table
          headings={["Pull request", "Where", "Category", "Severity", "Finding"]}
          rows={report.declined.map((entry) => [
            <PrLink repo={entry.repo} number={entry.prNumber} />,
            `${entry.path}:${entry.line}`,
            entry.category,
            <span className={`sev-${entry.severity}`}>{severityLabel(entry.severity)}</span>,
            entry.title,
          ])}
        />
      )}
    </>
  );
}
