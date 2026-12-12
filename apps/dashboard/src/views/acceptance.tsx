import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, Table } from "../components.js";
import { count, percent, severityLabel, when } from "../format.js";
import type { FeedbackReport } from "../types.js";
import { Badge, EmptyState, PageHeader } from "../ui/kit.js";
import { Section } from "../ui/section.js";

export function loadAcceptance(): Promise<{ report: FeedbackReport | null }> {
  return api<{ report: FeedbackReport | null }>("/api/acceptance");
}

/** Acceptance by rule category, from the reconciler's daily feedback report. */
export function Acceptance({
  report,
  multiTenant,
}: {
  report: FeedbackReport | null;
  multiTenant?: boolean | undefined;
}): ReactNode {
  if (report === null) {
    return (
      <>
        <PageHeader title="Acceptance by rule category" />
        <EmptyState title="No feedback report yet">The reconciler writes one each day.</EmptyState>
      </>
    );
  }
  const scopeLead =
    multiTenant === true
      ? "Across your organization's repositories"
      : "Across every repository LGTMoose reviews";
  return (
    <>
      <PageHeader
        title="Acceptance by rule category"
        description={`${scopeLead}, findings raised in the ${report.windowDays} days to ${when(report.generatedAt)}. Flagged: below ${percent(report.threshold)} with at least ${report.minSamples} answers.`}
      />
      {report.categories.length === 0 ? (
        <EmptyState title="No findings in the window" />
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
            <span className="cell-badges">
              <strong>{category.category}</strong>
              {category.protected ? <Badge>Protected</Badge> : undefined}
            </span>,
            count(category.findings),
            count(category.fixed),
            count(category.declined),
            count(category.disputed),
            `${count(category.thumbsUp)} / ${count(category.thumbsDown)}`,
            <strong>{percent(category.acceptance ?? undefined)}</strong>,
            category.flagged ? <Badge tone="warning">Flagged</Badge> : "",
          ])}
        />
      )}
      <Section title="Declined in your repositories">
        {report.declined.length === 0 ? (
          <EmptyState title="None" />
        ) : (
          <Table
            headings={["Pull request", "Where", "Category", "Severity", "Finding"]}
            rows={report.declined.map((entry) => [
              <PrLink repo={entry.repo} number={entry.prNumber} />,
              <code>{`${entry.path}:${entry.line}`}</code>,
              entry.category,
              <span className={`sev-${entry.severity}`}>{severityLabel(entry.severity)}</span>,
              entry.title,
            ])}
          />
        )}
      </Section>
    </>
  );
}
