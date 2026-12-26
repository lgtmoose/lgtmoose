import { usd } from "../chat/slack/index.js";
import type { PauseState } from "../pause/index.js";
import { escapeHtml } from "./http.js";
import { idHtml, pill, table, tiles, type Names, type Tone } from "./layout.js";
import type { LiveState, LiveTurn, LiveView } from "./live.js";

/** What each state means, as the Live tab's legend says it. */
const STATE_TEXT: Readonly<Record<LiveState, string>> = {
  queued: "waiting to start",
  retrying: "waiting to start again after a start that crashed or failed",
  running: "a worker is running it",
  stopping: "asked to stop; its worker stops within a minute",
  stalled: "its worker stopped past its lease without finishing; the queue takes it back soon",
  done: "finished, whether it answered, was refused or stopped on an error",
  dropped: "removed without finishing: stopped or replaced by a newer message",
  failed: "out of attempts after starts that crashed or failed",
};

const STATE_TONE: Readonly<Record<LiveState, Tone>> = {
  queued: "",
  retrying: "warn",
  running: "info",
  stopping: "warn",
  stalled: "bad",
  done: "ok",
  dropped: "",
  failed: "bad",
};

/**
 * The body of the Live tab (NIC-1867). Every value from the database is escaped; the page shows
 * ids, names, states, times and amounts, never message text.
 */
export function liveHtml(view: LiveView, paused: PauseState | undefined, names: Names): string {
  const { caps } = view;
  return [
    view.truncated
      ? '<p class="note"><strong>There are more rows than the tab reads, so some turns or calls are missing.</strong></p>'
      : "",
    "<h2>Today (UTC)</h2>",
    totalsHtml(view),
    "<h2>Now</h2>",
    view.open.length === 0
      ? "<p>No turn is queued or running.</p>"
      : turnTable(view.open, view, true, names),
    `<p class="quiet">As of ${time(view.asOf)} UTC. Caps on one turn: ${caps.maxToolCalls} tool calls, ${caps.maxTokens} tokens, ${caps.maxSeconds} seconds, ${usd(caps.maxCostUsd)}.</p>`,
    "<h2>Queued today and finished</h2>",
    view.finished.length === 0
      ? "<p>No turn queued today has finished.</p>"
      : turnTable(view.finished, view, false, names),
    view.finishedCount > view.finished.length
      ? `<p>The newest ${view.finished.length} of ${view.finishedCount} finished turns that were queued today.</p>`
      : "",
    "<h2>Pauses and channels</h2>",
    pausesHtml(view, paused, names),
    // Open, since each reload would close it again.
    "<details open><summary>About these figures</summary><ul>",
    ...Object.entries(STATE_TEXT).map(
      ([state, text]) =>
        `<li>${pill(state, STATE_TONE[state as LiveState])} ${escapeHtml(text)}.</li>`,
    ),
    "<li>A question whose asker was told that something went wrong can be either done or failed, so the failed count isn't all of them. The failed-questions alarm counts each of them.</li>",
    "<li>A turn counts on the UTC day it was queued, and its spend on the day it started. One queued before midnight and finished after it is on neither day's list of finished turns, and its spend can show today beside no turn. The Usage page counts the spend in the month it started.</li>",
    "<li>A turn's spend and tool calls are matched to it by channel, asker and time, since the tables share no turn id. If one person has two turns going at once, they can show on the wrong one, and the other then reads as done with no start matched.</li>",
    "<li>Forgetting a person (<code>/coworker forget</code>) takes their id off their spend. For the rest of that UTC day their earlier turns show no spend and no tool calls, and the finished ones read as done with no start matched.</li>",
    "<li>A turn started again after a crash shows the crashed start's Ran and tool calls until the new start reserves its cost.</li>",
    "<li>Tokens are counted only inside a turn and aren't stored, so the tab can't show them. A running turn's cost is known when it ends; until then it holds its cost cap.</li>",
    "<li>The audit log keeps when the gateway answered each tool call, not how long it took, and never its values. A call's tool is named only when the gateway matched it to a tool offered to the turn.</li>",
    "<li>Tool calls are found through each start's run record, which the daily prune deletes once the start has ended. A turn that ended before the last prune shows no tool calls.</li>",
    "</ul></details>",
  ].join("");
}

function totalsHtml(view: LiveView): string {
  const t = view.today;
  return [
    tiles([
      { label: "Queued or running", value: String(t.open) },
      { label: "Done", value: String(t.done) },
      { label: "Out of attempts", value: String(t.failed) },
      { label: "Spent", value: usd(t.costUsd), note: `${usd(t.heldUsd)} held` },
    ]),
    '<ul class="quiet">',
    `<li>${t.turns} ${t.turns === 1 ? "turn" : "turns"}: ${t.done} done, ${t.open} queued or running, ${t.dropped} dropped, ${t.failed} failed (out of attempts).</li>`,
    `<li>${t.spentNothing} done with no start matched: refused, paused, over the limit, failed before it reserved its cost, its start shows on another turn, or its asker was forgotten today (see below).</li>`,
    `<li>${usd(t.costUsd)} spent by finished turns, ${usd(t.heldUsd)} held by reservations not yet settled, which count against the month's cap. A start that stopped without settling, such as one that crashed, stays held.</li>`,
    "</ul>",
  ].join("");
}

function pausesHtml(view: LiveView, paused: PauseState | undefined, names: Names): string {
  const global =
    paused === undefined
      ? "<p>The coworker is answering.</p>"
      : `<p><strong>Paused everywhere</strong> by ${idHtml(paused.pausedBy, names)} at ${time(paused.pausedAt)} UTC.</p>`;
  const pausedRows = view.pausedChannels.map(
    (c) =>
      `<tr><td data-l="Channel">${idHtml(c.channelId, names)}</td><td data-l="Paused (UTC)">${time(c.pausedAt)}</td></tr>`,
  );
  const onRows = view.enabledChannels.map(
    (c) =>
      `<tr><td data-l="Channel">${idHtml(c.channelId, names)}</td><td data-l="On since (UTC)">${time(c.enabledAt)}</td><td data-l="By">${c.enabledBy === null ? "" : idHtml(c.enabledBy, names)}</td></tr>`,
  );
  return [
    global,
    "<h3>Channels paused after being made public</h3>",
    pausedRows.length === 0
      ? "<p>None.</p>"
      : table("Paused channels", "<th>Channel</th><th>Paused (UTC)</th>", pausedRows, true),
    "<h3>Channels turned on with <code>/coworker on</code></h3>",
    onRows.length === 0
      ? "<p>None. The coworker answers only in DMs.</p>"
      : table(
          "Channels turned on",
          "<th>Channel</th><th>On since (UTC)</th><th>By</th>",
          onRows,
          true,
        ),
  ].join("");
}

function turnTable(
  turns: readonly LiveTurn[],
  view: LiveView,
  open: boolean,
  names: Names,
): string {
  const { caps } = view;
  const rows = turns.map((turn) => {
    const ran = turn.ranSeconds === undefined ? "" : `${secs(turn.ranSeconds)}`;
    const spend =
      open || turn.heldUsd > 0
        ? `${usd(turn.costUsd)} + ${usd(turn.heldUsd)} held`
        : usd(turn.costUsd);
    return [
      "<tr>",
      `<td data-l="Turn">${escapeHtml(turn.id)}</td>`,
      `<td data-l="Channel">${idHtml(turn.channelId, names)}</td>`,
      `<td data-l="Asker">${idHtml(turn.userId, names)}</td>`,
      `<td data-l="State">${stateText(turn, view.maxAttempts)}</td>`,
      `<td data-l="Queued (UTC)" class="t">${time(turn.enqueuedAt)}</td>`,
      `<td data-l="Waited" class="n">${secs(turn.waitedSeconds)}</td>`,
      `<td data-l="Ran" class="n">${open && ran !== "" ? `${ran} / ${caps.maxSeconds}s` : ran}</td>`,
      `<td data-l="Tool calls" class="n">${open ? `${turn.latestCalls} / ${caps.maxToolCalls}` : turn.calls.length}</td>`,
      `<td data-l="Spend" class="n">${spend}${open ? "" : ` / ${usd(caps.maxCostUsd)}`}</td>`,
      "</tr>",
      callsHtml(turn),
    ].join("");
  });
  return table(
    open ? "Turns queued and running" : "Turns finished",
    `<th>Turn</th><th>Channel</th><th>Asker</th><th>State</th><th>Queued (UTC)</th><th class="n">Waited</th><th class="n">Ran</th><th class="n">Tool calls</th><th class="n">Spend</th>`,
    rows,
    true,
  );
}

function stateText(turn: LiveTurn, maxAttempts: number): string {
  const parts = [pill(turn.state, STATE_TONE[turn.state])];
  if (turn.reason !== undefined) parts.push(`(${escapeHtml(turn.reason)})`);
  if (turn.spentNothing) parts.push("with no start matched");
  if (turn.attempts > 1) parts.push(`start ${turn.attempts} of ${maxAttempts}`);
  return parts.join(" ");
}

/** A turn's tool calls, in a row of their own under it. */
function callsHtml(turn: LiveTurn): string {
  if (turn.calls.length === 0) return "";
  const calls = turn.calls.map((call) => {
    const bytes = call.resultBytes === null ? "" : `, ${call.resultBytes} bytes`;
    return `<li><code>${escapeHtml(call.tool)}</code> ${escapeHtml(call.outcome)} at ${time(call.at).slice(11)}${bytes}</li>`;
  });
  return `<tr class="calls"><td colspan="9"><ul aria-label="Tool calls of turn ${escapeHtml(turn.id)}">${calls.join("")}</ul></td></tr>`;
}

function time(at: Date): string {
  return escapeHtml(at.toISOString().slice(0, 19).replace("T", " "));
}

function secs(value: number): string {
  return `${Math.round(value)}s`;
}
