import { csvField } from "../model/index.js";
import { escapeHtml } from "./http.js";
import type { WriteOutcome, WriteRow, WritesFilter, WritesView } from "./writes.js";

/** The Writes tab, on the page's own route: `/admin?tab=writes` (NIC-1901). */
export const WRITES_TAB = "/admin?tab=writes";

/** What each outcome means, as the tab's legend says it. */
const OUTCOME_TEXT: Readonly<Record<WriteOutcome, string>> = {
  pending: "waiting for the asker to approve or deny it",
  expired: "no one decided in time; nothing ran",
  denied: "the asker denied it; nothing ran",
  approved: "approved, waiting for a worker to run it",
  running: "a worker took it to run and hasn't recorded how it ended",
  done: "it ran, and the source answered",
  failed: "it didn't run, or the source failed; the reason says which",
  forgotten:
    "the asker was forgotten before it ended; forgetting deleted it, so it never ran, unless a worker had already taken it",
};

/** Who asked, for a write whose asker `/coworker forget` forgot (NIC-1902). */
export const FORGOTTEN_ASKER = "a forgotten person";

export const WRITES_CSV_HEADER = [
  "held_at",
  "id",
  "platform",
  "asker",
  "tool",
  "source",
  "title",
  "outcome",
  "failure",
  "decided_by",
  "decided_at",
  "finished_at",
] as const;

/** The query string that keeps `filter`, for the tab's links. */
export function filterQuery(filter: WritesFilter): string {
  const params = new URLSearchParams();
  if (filter.person !== undefined) params.set("person", filter.person);
  if (filter.source !== undefined) params.set("source", filter.source);
  const query = params.toString();
  return query === "" ? "" : `&${query}`;
}

/**
 * The body of the Writes tab (NIC-1901). Every value from the database is escaped: a card's title
 * is the model's text. The tab shows titles, never a call's arguments.
 */
export function writesHtml(view: WritesView): string {
  const keep = filterQuery(view.filter);
  return [
    `<p>Writes held since ${time(view.since)} UTC, newest first, as of ${time(view.asOf)} UTC.</p>`,
    "<h2>Writes on or off</h2>",
    offHtml(view),
    "<h2>Writes</h2>",
    view.refused.length === 0
      ? ""
      : `<p><strong>The ${view.refused.join(" and ")} filter isn't one this tab knows, so it shows writes without it.</strong></p>`,
    filterForm(view),
    `<p><a href="${WRITES_TAB}&amp;format=csv${escapeHtml(keep)}">Download these writes as CSV</a></p>`,
    view.truncated
      ? `<p><strong>There are more writes than the tab reads: it shows the newest ${view.rows.length}.</strong></p>`
      : "",
    view.rows.length === 0 ? "<p>No write was held.</p>" : rowsTable(view.rows),
    "<h2>About these writes</h2>",
    "<ul>",
    ...Object.entries(OUTCOME_TEXT).map(
      ([outcome, text]) => `<li><code>${outcome}</code>: ${escapeHtml(text)}.</li>`,
    ),
    "<li>Decided by <em>asker</em> means the person who asked approved or denied it; another value is the deciding person's id on the people list.</li>",
    `<li>A write is listed until the daily prune deletes it, <code>coworker.auditRetentionDays</code> after its approval would expire. <code>/coworker forget</code> deletes a person's writes and keeps only when each was held, its tool and how it ended, shown as asked by <em>${FORGOTTEN_ASKER}</em>; the person filter leaves these out.</li>`,
    "</ul>",
  ].join("");
}

/** The tab's rows as CSV, one write each, in the order shown. Each line ends in CRLF. */
export function writesCsv(rows: readonly WriteRow[]): string {
  const lines = [WRITES_CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.heldAt.toISOString(),
        row.id,
        row.platform,
        row.askerId ?? FORGOTTEN_ASKER,
        row.tool,
        row.source,
        row.title,
        row.outcome,
        row.failure ?? "",
        row.decidedBy ?? "",
        row.decidedAt?.toISOString() ?? "",
        row.finishedAt?.toISOString() ?? "",
      ]
        .map(csvField)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

function offHtml(view: WritesView): string {
  const lines: string[] = [];
  if (view.off.all !== undefined) {
    lines.push(
      `<p><strong>Writes are off everywhere</strong>, by <code>${escapeHtml(view.off.all.by)}</code> at ${time(view.off.all.at)} UTC.</p>`,
    );
  }
  for (const [source, off] of view.off.sources) {
    lines.push(
      `<p><strong>Writes to <code>${escapeHtml(source)}</code> are off</strong>, by <code>${escapeHtml(off.by)}</code> at ${time(off.at)} UTC.</p>`,
    );
  }
  if (lines.length === 0) lines.push("<p>Writes are on everywhere.</p>");
  lines.push(
    "<p>An admin turns writes off with <code>/coworker writes off</code>, or one source's with <code>/coworker writes off &lt;source&gt;</code>, in Slack.</p>",
  );
  return lines.join("");
}

function filterForm(view: WritesView): string {
  const options = [
    `<option value=""${view.filter.source === undefined ? " selected" : ""}>Every source</option>`,
    ...view.sources.map(
      (source) =>
        `<option value="${escapeHtml(source)}"${view.filter.source === source ? " selected" : ""}>${escapeHtml(source)}</option>`,
    ),
  ];
  return [
    '<form method="get" action="/admin">',
    '<input type="hidden" name="tab" value="writes">',
    `<label>Asked by (Slack user id) <input name="person" value="${escapeHtml(view.filter.person ?? "")}" pattern="[UW][A-Z0-9]{2,}"></label> `,
    `<label>Source <select name="source">${options.join("")}</select></label> `,
    '<button type="submit">Filter</button>',
    "</form>",
  ].join("");
}

function rowsTable(rows: readonly WriteRow[]): string {
  const body = rows.map(
    (row) =>
      `<tr><td>${time(row.heldAt)}</td><td>${row.askerId === null ? `<em>${FORGOTTEN_ASKER}</em>` : `<code>${escapeHtml(row.askerId)}</code>`}</td><td><code>${escapeHtml(row.tool)}</code></td><td>${escapeHtml(row.title)}</td><td><code>${row.outcome}</code>${row.failure === null ? "" : ` (<code>${escapeHtml(row.failure)}</code>)`}</td><td>${row.decidedBy === null ? "" : `<code>${escapeHtml(row.decidedBy)}</code>`}${row.decidedAt === null ? "" : ` at ${time(row.decidedAt)}`}</td><td>${row.finishedAt === null ? "" : time(row.finishedAt)}</td></tr>`,
  );
  return `<table><thead><tr><th>Held (UTC)</th><th>Asked by</th><th>Tool</th><th>Title</th><th>Outcome</th><th>Decided</th><th>Finished</th></tr></thead><tbody>${body.join("")}</tbody></table>`;
}

function time(at: Date): string {
  return escapeHtml(at.toISOString().slice(0, 19).replace("T", " "));
}
