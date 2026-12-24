import { monthName, monthProgress, usd } from "../chat/slack/index.js";
import type { DaySpend, SpendReport } from "../model/index.js";
import { escapeHtml } from "./http.js";
import { idHtml, table, tiles, type Names, type Tone } from "./layout.js";

/** The month's spend, as the admin page shows it (NIC-1636). */
export interface UsageFigures {
  readonly report: SpendReport;
  readonly days: readonly DaySpend[];
  readonly capUsd: number;
  readonly names: Names;
}

/**
 * The body of the usage page: the month against the cap, each day's spend, and the channels and
 * people that spent the most. Spend counts finished turns at their cost and others at their
 * reservation, as the cap and `/coworker spend` do. Every value from the database is escaped.
 */
export function usageHtml(figures: UsageFigures, exportForm: string): string {
  const { report, days, capUsd, names } = figures;
  const usedUsd = report.settledUsd + report.openUsd;
  const percent = Math.round((usedUsd / capUsd) * 100);
  const { elapsedDays, daysInMonth } = monthProgress(report.period, report.asOf);
  const perDayUsd = usedUsd / Math.max(1, elapsedDays);
  const projectedUsd = perDayUsd * daysInMonth;
  return [
    `<h2>${escapeHtml(monthName(report.period))}</h2>`,
    `<p class="big">${usd(usedUsd)}</p>`,
    `<p>of the ${usd(capUsd)} monthly limit (${percent}%)</p>`,
    `<div class="track ${meterTone(usedUsd / capUsd)}" role="meter" aria-label="Spend against the monthly limit" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(percent, 100)}" aria-valuetext="${percent}%"><span style="width:${Math.min(percent, 100)}%"></span></div>`,
    tiles([
      {
        label: "Month ends near",
        value: usd(projectedUsd),
        note: projectedUsd > capUsd ? "past the limit, at this rate" : "at this rate",
      },
      { label: "A day, on average", value: usd(perDayUsd) },
      { label: "Turns", value: String(report.turns), note: "each try counts" },
      {
        label: "Held by unfinished turns",
        value: usd(report.openUsd),
        note: `running or crashed; finished turns spent ${usd(report.settledUsd)}`,
      },
    ]),
    `<p class="quiet">As of ${escapeHtml(report.asOf.toISOString().slice(0, 16).replace("T", " "))} UTC.</p>`,
    "<h2>Spend each day</h2>",
    daysHtml(days, report.period, daysInMonth),
    '<div class="pair"><section><h2>Top channels</h2>',
    spendTable(
      "Channel",
      report.topChannels.map((c) => [c.channelId, c.costUsd]),
      names,
    ),
    report.dmUsd > 0 ? `<p>DMs, all together: ${usd(report.dmUsd)}</p>` : "",
    "</section><section><h2>Top people</h2>",
    spendTable(
      "Person",
      report.topPeople.map((p) => [p.userId, p.costUsd]),
      names,
    ),
    "</section></div>",
    "<h2>Every turn</h2>",
    "<p>The month's turns as a CSV, sent to you in Slack by DM.</p>",
    exportForm,
  ].join("");
}

/** The meter's colour changes near the limit; the percentage beside it says how near. */
function meterTone(used: number): Tone {
  if (used >= 0.9) return "bad";
  return used >= 0.75 ? "warn" : "";
}

/** A column for each day of the month, its figures shown on hover, then the same as a table for the keyboard and screen readers. */
function daysHtml(days: readonly DaySpend[], period: string, daysInMonth: number): string {
  if (days.length === 0) return "<p>No turns yet this month.</p>";
  const most = Math.max(...days.map((d) => d.costUsd));
  const byDay = new Map(days.map((d) => [d.day, d]));
  const columns = Array.from({ length: daysInMonth }, (_, index) => {
    const spent = byDay.get(`${period.slice(0, 7)}-${String(index + 1).padStart(2, "0")}`);
    if (spent === undefined) return "<span></span>";
    const height = most > 0 ? Math.round((spent.costUsd / most) * 100) : 0;
    return `<span><b>${escapeHtml(spent.day)}: ${usd(spent.costUsd)}, ${turnCount(spent.turns)}</b><i style="height:${height}%;min-height:1px"></i></span>`;
  });
  const rows = days.map(
    (d) =>
      `<tr><td>${escapeHtml(d.day)}</td><td class="n">${d.turns}</td><td class="n">${usd(d.costUsd)}</td></tr>`,
  );
  return [
    `<figure class="chart"><div class="cols">${columns.join("")}</div><figcaption><span>1</span><span>Highest day: ${usd(most)}</span><span>${daysInMonth}</span></figcaption></figure>`,
    "<details><summary>Figures for each day</summary>",
    table(
      "Spend each day",
      '<th>Day (UTC)</th><th class="n">Turns</th><th class="n">Spend</th>',
      rows,
    ),
    "</details>",
  ].join("");
}

function turnCount(turns: number): string {
  return `${turns} ${turns === 1 ? "turn" : "turns"}`;
}

function spendTable(
  label: string,
  rows: ReadonlyArray<readonly [string, number]>,
  names: Names,
): string {
  if (rows.length === 0) return "<p>None yet this month.</p>";
  return table(
    `Spend by ${label.toLowerCase()}`,
    `<th>${label}</th><th class="n">Spend</th>`,
    rows.map(
      ([id, cost]) => `<tr><td>${idHtml(id, names)}</td><td class="n">${usd(cost)}</td></tr>`,
    ),
  );
}
