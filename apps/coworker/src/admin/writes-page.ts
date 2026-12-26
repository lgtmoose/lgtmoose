import { csvField } from "../model/index.js";
import { escapeHtml } from "./http.js";
import { idHtml, pill, table, type Names, type Tone } from "./layout.js";
import {
  WRITES_TAB_DAYS,
  type WriteOutcome,
  type WriteRow,
  type WritesFilter,
  type WritesView,
} from "./writes.js";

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

const OUTCOME_TONE: Readonly<Record<WriteOutcome, Tone>> = {
  pending: "warn",
  expired: "",
  denied: "",
  approved: "info",
  running: "info",
  done: "ok",
  failed: "bad",
  forgotten: "",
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
export function writesHtml(view: WritesView, names: Names): string {
  const keep = filterQuery(view.filter);
  return [
    offHtml(view, names),
    view.refused.length === 0
      ? ""
      : `<p class="note"><strong>The ${view.refused.join(" and ")} filter isn't one this tab knows, so it shows writes without it.</strong></p>`,
    filterForm(view),
    view.truncated
      ? `<p class="note"><strong>There are more writes than the tab reads: it and its CSV show the newest ${view.rows.length}.</strong></p>`
      : "",
    `<p class="quiet">Held since ${time(view.since)} UTC, newest first, as of ${time(view.asOf)} UTC. <a href="${WRITES_TAB}&amp;format=csv${escapeHtml(keep)}">Download these writes as CSV</a></p>`,
    view.rows.length === 0 ? "<p>No write was held.</p>" : rowsTable(view.rows, names),
    "<details><summary>What the outcomes mean</summary><ul>",
    ...Object.entries(OUTCOME_TEXT).map(
      ([outcome, text]) =>
        `<li>${pill(outcome, OUTCOME_TONE[outcome as WriteOutcome])} ${escapeHtml(text)}.</li>`,
    ),
    "<li>Decided by <em>asker</em> means the person who asked approved or denied it; another value is the deciding person's id on the people list.</li>",
    `<li>A write is listed for ${WRITES_TAB_DAYS} days, or until the daily prune deletes it if that is sooner: <code>coworker.auditRetentionDays</code> after its approval would expire. <code>/coworker forget</code> deletes a person's writes and keeps only when each was held, its tool and how it ended, shown as asked by <em>${FORGOTTEN_ASKER}</em>; the person filter leaves these out.</li>`,
    "</ul></details>",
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

function offHtml(view: WritesView, names: Names): string {
  const lines: string[] = [];
  if (view.off.all !== undefined) {
    lines.push(
      `<h2>Writes are off everywhere</h2><p>By ${idHtml(view.off.all.by, names)} at ${time(view.off.all.at)} UTC.</p>`,
    );
  }
  for (const [source, off] of view.off.sources) {
    lines.push(
      `<h2>Writes to <code>${escapeHtml(source)}</code> are off</h2><p>By ${idHtml(off.by, names)} at ${time(off.at)} UTC.</p>`,
    );
  }
  const off = lines.length > 0;
  if (!off) lines.push("<h2>Writes are on everywhere</h2>");
  lines.push(
    '<p class="quiet">An admin turns writes off with <code>/coworker writes off</code>, or one source\'s with <code>/coworker writes off &lt;source&gt;</code>, in Slack.</p>',
  );
  return `<section class="${off ? "panel is-warn" : "panel"}"><div>${lines.join("")}</div></section>`;
}

function filterForm(view: WritesView): string {
  // With the sources of the writes shown, as one may have been removed since (NIC-2531).
  const sources = new Set([
    ...view.sources,
    ...view.rows.map((row) => row.source).filter((source) => source !== ""),
    ...(view.filter.source === undefined ? [] : [view.filter.source]),
  ]);
  const options = [
    `<option value=""${view.filter.source === undefined ? " selected" : ""}>Every source</option>`,
    ...[...sources].map(
      (source) =>
        `<option value="${escapeHtml(source)}"${view.filter.source === source ? " selected" : ""}>${escapeHtml(source)}</option>`,
    ),
  ];
  return [
    '<form class="filters" method="get" action="/admin">',
    '<input type="hidden" name="tab" value="writes">',
    `<label>Asked by (Slack user id) <input name="person" value="${escapeHtml(view.filter.person ?? "")}" pattern="\\s*[UW][A-Z0-9]{2,}\\s*" title="A Slack user id, such as U0123ABCD"></label> `,
    `<label>Source <select name="source">${options.join("")}</select></label> `,
    '<button type="submit">Filter</button>',
    "</form>",
  ].join("");
}

function rowsTable(rows: readonly WriteRow[], names: Names): string {
  const body = rows.map(
    (row) =>
      `<tr><td data-l="Held (UTC)" class="t">${time(row.heldAt)}</td><td data-l="Asked by">${row.askerId === null ? `<em>${FORGOTTEN_ASKER}</em>` : idHtml(row.askerId, names)}</td><td data-l="Tool"><code>${escapeHtml(row.tool)}</code></td><td data-l="Title" class="title">${escapeHtml(row.title)}</td><td data-l="Outcome">${pill(row.outcome, OUTCOME_TONE[row.outcome])}${row.failure === null ? "" : ` (<code>${escapeHtml(row.failure)}</code>)`}</td><td data-l="Decided (UTC)">${row.decidedBy === null ? "" : `<code>${escapeHtml(row.decidedBy)}</code>`}${row.decidedAt === null ? "" : ` at <span class="t">${time(row.decidedAt)}</span>`}</td><td data-l="Finished (UTC)">${row.finishedAt === null ? "" : time(row.finishedAt)}</td></tr>`,
  );
  return table(
    "Writes",
    "<th>Held (UTC)</th><th>Asked by</th><th>Tool</th><th>Title</th><th>Outcome</th><th>Decided (UTC)</th><th>Finished (UTC)</th>",
    body,
    true,
  );
}

function time(at: Date): string {
  return escapeHtml(at.toISOString().slice(0, 19).replace("T", " "));
}
