import { usd } from "../chat/slack/index.js";
import type { PauseState } from "../pause/index.js";
import { escapeHtml } from "./http.js";
import type { LiveState, LiveTurn, LiveView } from "./live.js";

/** What each state means, as the Live tab's legend says it. */
const STATE_TEXT: Readonly<Record<LiveState, string>> = {
  queued: "waiting to start",
  retrying: "waiting to start again after a start that crashed or failed",
  running: "a worker is running it",
  stopping: "asked to stop; its worker stops within a minute",
  stalled: "its worker stopped past its lease without finishing; the queue takes it back soon",
  done: "finished, whether it answered or was refused",
  dropped: "removed without finishing: stopped or replaced by a newer message",
  failed: "out of attempts",
};

/**
 * The body of the Live tab (NIC-1867). Every value from the database is escaped; the page shows
 * ids, states, times and amounts, never message text.
 */
export function liveHtml(view: LiveView, paused: PauseState | undefined): string {
  const { caps } = view;
  return [
    `<p>As of ${time(view.asOf)} UTC. Caps on one turn: ${caps.maxToolCalls} tool calls, ${caps.maxTokens} tokens, ${caps.maxSeconds} seconds, ${usd(caps.maxCostUsd)}.</p>`,
    view.truncated
      ? "<p><strong>There are more rows than the tab reads, so some turns or calls are missing.</strong></p>"
      : "",
    "<h2>Today (UTC)</h2>",
    totalsHtml(view),
    "<h2>Pauses</h2>",
    pausesHtml(view, paused),
    "<h2>Now</h2>",
    view.open.length === 0
      ? "<p>No turn is queued or running.</p>"
      : turnTable(view.open, view, true),
    ...view.open.map(callsHtml),
    "<h2>Queued today and finished</h2>",
    view.finished.length === 0
      ? "<p>No turn queued today has finished.</p>"
      : turnTable(view.finished, view, false),
    view.finishedCount > view.finished.length
      ? `<p>The newest ${view.finished.length} of ${view.finishedCount} finished turns that were queued today.</p>`
      : "",
    ...view.finished.map(callsHtml),
    "<h2>About these figures</h2>",
    "<ul>",
    ...Object.entries(STATE_TEXT).map(
      ([state, text]) => `<li><code>${state}</code>: ${escapeHtml(text)}.</li>`,
    ),
    "<li>A turn's spend and tool calls are matched to it by channel, asker and time, since the tables share no turn id. If one person has two turns going at once, they can show on the wrong one, and the other then reads as done with no start matched.</li>",
    "<li>A turn started again after a crash shows the crashed start's Ran and tool calls until the new start reserves its cost.</li>",
    "<li>Tokens are counted only inside a turn and aren't stored, so the tab can't show them. A running turn's cost is known when it ends; until then it holds its cost cap.</li>",
    "<li>The audit log keeps when the gateway answered each tool call, not how long it took, and never its values. A call's tool is named only when the gateway matched it to a tool offered to the turn.</li>",
    "<li>Tool calls are found through each start's run record, which the daily prune deletes once the start has ended. A turn that ended before the last prune shows no tool calls.</li>",
    "</ul>",
  ].join("");
}

function totalsHtml(view: LiveView): string {
  const t = view.today;
  return [
    "<ul>",
    `<li>${t.turns} ${t.turns === 1 ? "turn" : "turns"}: ${t.done} done, ${t.open} queued or running, ${t.dropped} dropped, ${t.failed} failed.</li>`,
    `<li>${t.spentNothing} done with no start matched: refused, paused, over the limit, or failed before it reserved its cost, or its start shows on another turn (see below).</li>`,
    `<li>${usd(t.costUsd)} spent by finished turns, ${usd(t.heldUsd)} held by reservations not yet settled, which count against the month's cap. A start that stopped without settling, such as one that crashed, stays held.</li>`,
    "</ul>",
  ].join("");
}

function pausesHtml(view: LiveView, paused: PauseState | undefined): string {
  const global =
    paused === undefined
      ? "<p>The coworker is answering.</p>"
      : `<p><strong>Paused everywhere</strong> by <code>${escapeHtml(paused.pausedBy)}</code> at ${time(paused.pausedAt)} UTC.</p>`;
  const pausedRows = view.pausedChannels.map(
    (c) => `<tr><td><code>${escapeHtml(c.channelId)}</code></td><td>${time(c.pausedAt)}</td></tr>`,
  );
  const onRows = view.enabledChannels.map(
    (c) =>
      `<tr><td><code>${escapeHtml(c.channelId)}</code></td><td>${time(c.enabledAt)}</td><td>${c.enabledBy === null ? "" : `<code>${escapeHtml(c.enabledBy)}</code>`}</td></tr>`,
  );
  return [
    global,
    "<h3>Channels paused after being made public</h3>",
    pausedRows.length === 0
      ? "<p>None.</p>"
      : `<table><thead><tr><th>Channel</th><th>Paused (UTC)</th></tr></thead><tbody>${pausedRows.join("")}</tbody></table>`,
    "<h3>Channels turned on with <code>/coworker on</code></h3>",
    onRows.length === 0
      ? "<p>None. The coworker answers only in DMs.</p>"
      : `<table><thead><tr><th>Channel</th><th>On since (UTC)</th><th>By</th></tr></thead><tbody>${onRows.join("")}</tbody></table>`,
  ].join("");
}

function turnTable(turns: readonly LiveTurn[], view: LiveView, open: boolean): string {
  const { caps } = view;
  const rows = turns.map((turn) => {
    const ran = turn.ranSeconds === undefined ? "" : `${secs(turn.ranSeconds)}`;
    const spend =
      open || turn.heldUsd > 0
        ? `${usd(turn.costUsd)} + ${usd(turn.heldUsd)} held`
        : usd(turn.costUsd);
    return [
      "<tr>",
      `<td><a href="#turn-${escapeHtml(turn.id)}">${escapeHtml(turn.id)}</a></td>`,
      `<td><code>${escapeHtml(turn.channelId)}</code></td>`,
      `<td><code>${escapeHtml(turn.userId)}</code></td>`,
      `<td>${stateText(turn, view.maxAttempts)}</td>`,
      `<td>${time(turn.enqueuedAt)}</td>`,
      `<td class="n">${secs(turn.waitedSeconds)}</td>`,
      `<td class="n">${open && ran !== "" ? `${ran} / ${caps.maxSeconds}s` : ran}</td>`,
      `<td class="n">${open ? `${turn.latestCalls} / ${caps.maxToolCalls}` : turn.calls.length}</td>`,
      `<td class="n">${spend}${open ? "" : ` / ${usd(caps.maxCostUsd)}`}</td>`,
      "</tr>",
    ].join("");
  });
  return `<table><thead><tr><th>Turn</th><th>Channel</th><th>Asker</th><th>State</th><th>Queued (UTC)</th><th class="n">Waited</th><th class="n">Ran</th><th class="n">Tool calls</th><th class="n">Spend</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function stateText(turn: LiveTurn, maxAttempts: number): string {
  const parts = [`<code>${turn.state}</code>`];
  if (turn.reason !== undefined) parts.push(`(${escapeHtml(turn.reason)})`);
  if (turn.spentNothing) parts.push("with no start matched");
  if (turn.attempts > 1) parts.push(`start ${turn.attempts} of ${maxAttempts}`);
  return parts.join(" ");
}

function callsHtml(turn: LiveTurn): string {
  if (turn.calls.length === 0) return "";
  const rows = turn.calls.map(
    (call) =>
      `<tr><td><code>${escapeHtml(call.tool)}</code></td><td>${escapeHtml(call.outcome)}</td><td>${time(call.at)}</td><td class="n">${call.resultBytes === null ? "" : call.resultBytes}</td></tr>`,
  );
  return `<h3 id="turn-${escapeHtml(turn.id)}">Turn ${escapeHtml(turn.id)}: tool calls</h3><table><thead><tr><th>Tool</th><th>Outcome</th><th>Answered (UTC)</th><th class="n">Result bytes</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function time(at: Date): string {
  return escapeHtml(at.toISOString().slice(0, 19).replace("T", " "));
}

function secs(value: number): string {
  return `${Math.round(value)}s`;
}
