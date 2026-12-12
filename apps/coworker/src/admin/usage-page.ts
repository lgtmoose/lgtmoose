import { monthName, monthProgress, usd } from "../chat/slack/index.js";
import type { DaySpend, SpendReport } from "../model/index.js";
import { escapeHtml } from "./http.js";

/** The month's spend, as the admin page shows it (NIC-1636). */
export interface UsageFigures {
  readonly report: SpendReport;
  readonly days: readonly DaySpend[];
  readonly capUsd: number;
}

/**
 * The body of the usage page: the month against the cap, each day's spend, and the channels and
 * people that spent the most. Spend counts finished turns at their cost and running ones at their
 * reservation, as the cap and `/coworker spend` do. Every value from the database is escaped.
 */
export function usageHtml(figures: UsageFigures, exportForm: string): string {
  const { report, days, capUsd } = figures;
  const usedUsd = report.settledUsd + report.openUsd;
  const percent = Math.round((usedUsd / capUsd) * 100);
  const { elapsedDays, daysInMonth } = monthProgress(report.period, report.asOf);
  const perDayUsd = usedUsd / Math.max(1, elapsedDays);
  const projectedUsd = perDayUsd * daysInMonth;
  const parts = [
    `<h2>${escapeHtml(monthName(report.period))}</h2>`,
    `<p><strong>${usd(usedUsd)}</strong> of the ${usd(capUsd)} monthly limit (${percent}%).</p>`,
    `<p><meter min="0" max="${capUsd}" low="${capUsd * 0.75}" high="${capUsd * 0.9}" optimum="0" value="${Math.min(usedUsd, capUsd)}">${percent}%</meter></p>`,
    "<ul>",
    `<li>${usd(report.settledUsd)} from finished turns, ${usd(report.openUsd)} held by turns still running.</li>`,
    `<li>${report.turns} ${report.turns === 1 ? "turn" : "turns"}, about ${usd(perDayUsd)} a day. At that rate the month ends near ${usd(projectedUsd)}${projectedUsd > capUsd ? ", past the limit" : ""}.</li>`,
    `<li>As of ${escapeHtml(report.asOf.toISOString().slice(0, 16).replace("T", " "))} UTC.</li>`,
    "</ul>",
    "<h2>Each day</h2>",
    dayTable(days),
    "<h2>Top channels</h2>",
    spendTable(
      "Channel",
      report.topChannels.map((c) => [c.channelId, c.costUsd]),
    ),
    "<h2>Top people</h2>",
    spendTable(
      "Person",
      report.topPeople.map((p) => [p.userId, p.costUsd]),
    ),
    "<h2>Every turn</h2>",
    "<p>The month's turns as a CSV, sent to you in Slack by DM.</p>",
    exportForm,
  ];
  return parts.join("");
}

function dayTable(days: readonly DaySpend[]): string {
  if (days.length === 0) return "<p>No turns yet this month.</p>";
  const most = Math.max(...days.map((d) => d.costUsd));
  const rows = days.map((d) => {
    const width = most > 0 ? Math.round((d.costUsd / most) * 100) : 0;
    return `<tr><td>${escapeHtml(d.day)}</td><td class="n">${d.turns}</td><td class="n">${usd(d.costUsd)}</td><td class="bar"><span style="width:${width}%"></span></td></tr>`;
  });
  return `<table><thead><tr><th>Day (UTC)</th><th class="n">Turns</th><th class="n">Spend</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function spendTable(label: string, rows: ReadonlyArray<readonly [string, number]>): string {
  if (rows.length === 0) return "<p>None yet this month.</p>";
  const body = rows
    .map(
      ([id, cost]) =>
        `<tr><td><code>${escapeHtml(id)}</code></td><td class="n">${usd(cost)}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>${label}</th><th class="n">Spend</th></tr></thead><tbody>${body}</tbody></table>`;
}

/** The usage page's styles, inline: the page's CSP allows inline styles and nothing else. */
export const USAGE_STYLES =
  "table{border-collapse:collapse;width:100%;margin:0 0 1rem}th,td{text-align:left;padding:.25rem .5rem;border-bottom:1px solid #ddd}.n{text-align:right;font-variant-numeric:tabular-nums}.bar{width:40%}.bar span{display:block;height:.75rem;background:#4a7bd0;min-width:1px}meter{width:100%;height:1.25rem}";
