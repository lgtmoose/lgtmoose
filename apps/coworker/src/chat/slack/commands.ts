import type { SpendReport } from "../../model/index.js";
import type { ChannelPauses, PauseSwitch } from "../../pause/index.js";
import type { SlackHandlerDeps, SlackResponse } from "./handler.js";
import { verifySlackRequest, type SignedRequest } from "./verify.js";

export interface SlackCommandDeps extends SlackHandlerDeps {
  /** The month's spend so far (`SpendBudget.report`). */
  readonly spendReport: () => Promise<SpendReport>;
  /** `coworker.monthlyCapUsd`. */
  readonly capUsd: number;
  /** `coworker.admins`: the Slack user ids who see the breakdown and may export it. */
  readonly admins: ReadonlySet<string>;
  /**
   * Asks for this month's spend CSV to be sent to `userId` by DM (NIC-1635). It only queues the
   * export, so the reply stays within Slack's three seconds.
   */
  readonly requestSpendExport: (userId: string) => Promise<void>;
  /**
   * Queues `/coworker export` or `/coworker forget` of `subject` for the admin `userId` (NIC-1698).
   * The export queue runs it and tells the admin by DM.
   */
  readonly requestPersonJob: (
    kind: "export" | "forget",
    userId: string,
    subject: string,
  ) => Promise<void>;
  /** The kill switch (NIC-1661), which `/coworker pause` and `/coworker resume` turn on and off. */
  readonly pauseSwitch: Pick<PauseSwitch, "pause" | "resume">;
  /**
   * The per-channel pause (NIC-1673), which `/coworker allow` lifts in the channel it's run in, and
   * the opt-in (NIC-1687), which `/coworker on` and `/coworker off` turn on and off there.
   */
  readonly channelPauses: Pick<ChannelPauses, "allow" | "turnOn" | "turnOff">;
}

export const HELP_TEXT =
  "Try `/coworker spend` to see this month's spend, or `/coworker spend csv` for a CSV by DM (admins only). " +
  "Admins can stop me everywhere with `/coworker pause` and turn me back on with `/coworker resume`. " +
  "I answer only in channels an admin has turned on: an admin runs `/coworker on` in a channel to turn me on there, and `/coworker off` to turn me off. DMs always work. " +
  "If I'm paused in a channel because it was made public, an admin can run `/coworker allow` there. " +
  "For a privacy request, an admin runs `/coworker export @person` for what I keep about someone, or `/coworker forget @person` to delete it.";

export const PAUSE_REFUSED_TEXT = "Only the coworker's admins can pause or resume it.";
export const PAUSED_TEXT =
  "Paused. I won't start any new turns, here or anywhere, until an admin runs `/coworker resume`. Turns already running finish.";
export const ALREADY_PAUSED_TEXT =
  "I was already paused. An admin can turn me back on with `/coworker resume`.";
export const RESUMED_TEXT = "Resumed. I'm answering again.";
export const NOT_PAUSED_TEXT = "I wasn't paused, so nothing changed.";
export const ALLOW_REFUSED_TEXT = "Only the coworker's admins can lift my pause in a channel.";
export const ALLOWED_TEXT = "I'm no longer paused in this channel.";
export const NOT_CHANNEL_PAUSED_TEXT = "I wasn't paused in this channel, so nothing changed.";
/**
 * Added to the `/coworker allow` reply in a channel that is off (NIC-1689): lifting a pause doesn't
 * turn the coworker on.
 */
export const STILL_OFF_TEXT =
  "I'm still off in this channel, so I won't answer here until an admin runs `/coworker on`.";
/** `/coworker allow` in a channel that hadn't paused yet but would have once found public. */
export const PAUSE_CLEARED_TEXT =
  "I wasn't paused in this channel. I won't pause here if it's made public, until someone asks me here while it's private and I'm on.";

export const SWITCH_REFUSED_TEXT = "Only the coworker's admins can turn me on or off in a channel.";
export const TURNED_ON_TEXT =
  "I'm on in this channel now. If I'm paused here because it was made public, an admin also needs to run `/coworker allow`. I never answer in a channel shared with another workspace.";
export const ALREADY_ON_TEXT = "I was already on in this channel, so nothing changed.";
export const TURNED_OFF_TEXT =
  "I'm off in this channel now: I won't answer here until an admin runs `/coworker on`. Answers already being written finish.";
export const ALREADY_OFF_TEXT = "I wasn't on in this channel, so nothing changed.";
export const DIRECT_SWITCH_TEXT = "DMs are always on, so there's nothing to turn on or off here.";

export const SPEND_EXPORT_QUEUED_TEXT =
  "I'll send you this month's spend as a CSV by DM in a moment.";

export const SPEND_EXPORT_REFUSED_TEXT = "Only the coworker's admins can export the spend.";

export const PERSON_REFUSED_TEXT =
  "Only the coworker's admins can export or forget what I keep about a person.";
export const PERSON_USAGE_TEXT =
  "Name one person: `/coworker export @person` or `/coworker forget @person`. If a mention doesn't work, give their Slack user id (it starts with U or W) instead.";
export const PERSON_EXPORT_QUEUED_TEXT =
  "I'll send you what I keep about them as a JSON file by DM in a moment.";
export const PERSON_FORGET_QUEUED_TEXT =
  "I'm forgetting them now, and I'll tell you by DM what I deleted.";

/** `/coworker forget @person` without `confirm`: what it would do, and how to go ahead (NIC-1698). */
export function forgetConfirmText(subject: string): string {
  return (
    `This deletes what I keep about <@${subject}> (${subject}): their people-list entry when Slack shows a confirmed email for them (so I stop answering them), their privacy notice record and the tool calls in the audit log I can link to them, and it blanks their user id on spend rows. Some calls I can link only through run records the daily prune deletes, for example every call when Slack shows no confirmed email for this person; calls I can't link stay until they are \`coworker.auditRetentionDays\` old. It can't be undone. ` +
    `To go ahead, run \`/coworker forget ${subject} confirm\`.`
  );
}

/** A Slack user mention as a command escapes it (`<@U123|name>`), or a bare user id. */
const SUBJECT = /^(?:<@([UW][A-Z0-9]{2,})(?:\|[^>]*)?>|([UW][A-Z0-9]{2,}))$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The Slack slash command endpoint (NIC-1633): verify, then answer `/coworker spend` with an
 * ephemeral reply, which only the person who typed it sees. A request that fails verification gets
 * 401 and nothing else happens. No model runs. Anything other than `spend`, `spend csv`, `pause`,
 * `resume`, `allow`, `on`, `off`, `export` or `forget` gets the help text.
 *
 * An admin (`coworker.admins`) sees the month's breakdown; anyone else sees only the total against
 * the cap. `spend csv` queues the month's CSV for an admin, which the export sends by DM
 * (NIC-1635), and is refused to anyone else.
 *
 * `pause` and `resume` turn the kill switch on and off for an admin (NIC-1661), and are refused to
 * anyone else. A pause stops every turn that hasn't started yet, everywhere; the worker checks the
 * switch as each turn starts.
 *
 * `allow` lifts the per-channel pause (NIC-1673) in the channel it's run in, for an admin, and is
 * refused to anyone else. It also forgets that the channel was private, so run before anyone asks in
 * a channel just made public, it keeps the channel from pausing at all (NIC-1675). It doesn't turn
 * the channel on, and says so when the channel is off (NIC-1689). In a DM or group DM, which is
 * never paused, it changes nothing.
 *
 * `on` and `off` turn the coworker on and off in the channel they're run in (NIC-1687), for an
 * admin, and are refused to anyone else. It answers only in channels turned on. In a DM or group
 * DM, which are always on, they change nothing and say so.
 *
 * `export @person` queues, for an admin, a JSON file by DM of what the coworker keeps about the
 * person, and `forget @person` deletes it (NIC-1698). Forget first replies with what it deletes, and
 * runs only as `forget @person confirm`. The person is a mention, which Slack escapes as
 * `<@U123|name>` when the command's `should_escape` is on, or a bare Slack user id. Both are refused
 * to anyone else.
 *
 * If the report can't be read, the export can't be queued or the switch can't be changed, the
 * error is thrown: the caller answers with a server error, and Slack tells the person
 * the command failed.
 */
export async function handleSlackCommands(
  request: SignedRequest,
  deps: SlackCommandDeps,
): Promise<SlackResponse> {
  if (!verifySlackRequest(request, deps.signingSecret, deps.now()).ok) {
    return { status: 401, body: "" };
  }
  const form = new URLSearchParams(request.rawBody);
  const words = (form.get("text") ?? "").trim().split(/\s+/);
  const text = words.join(" ").toLowerCase();
  const userId = form.get("user_id") ?? "";
  const admin = deps.admins.has(userId);
  const verb = words[0]?.toLowerCase();
  if (verb === "export" || verb === "forget") {
    if (!admin) return ephemeral(PERSON_REFUSED_TEXT);
    const match = SUBJECT.exec(words[1] ?? "");
    const subject = match?.[1] ?? match?.[2];
    const confirm = words[2]?.toLowerCase() === "confirm";
    if (subject === undefined || words.length > (verb === "forget" ? 3 : 2)) {
      return ephemeral(PERSON_USAGE_TEXT);
    }
    if (words.length === 3 && !confirm) return ephemeral(PERSON_USAGE_TEXT);
    if (verb === "forget" && !confirm) return ephemeral(forgetConfirmText(subject));
    await deps.requestPersonJob(verb, userId, subject);
    console.warn(`coworker: an admin asked to ${verb} a person's data`, { by: userId, subject });
    return ephemeral(verb === "export" ? PERSON_EXPORT_QUEUED_TEXT : PERSON_FORGET_QUEUED_TEXT);
  }
  if (text === "spend csv") {
    if (!admin) return ephemeral(SPEND_EXPORT_REFUSED_TEXT);
    await deps.requestSpendExport(userId);
    return ephemeral(SPEND_EXPORT_QUEUED_TEXT);
  }
  if (text === "pause" || text === "resume") {
    if (!admin) return ephemeral(PAUSE_REFUSED_TEXT);
    if (text === "pause") {
      return ephemeral((await deps.pauseSwitch.pause(userId)) ? PAUSED_TEXT : ALREADY_PAUSED_TEXT);
    }
    return ephemeral((await deps.pauseSwitch.resume(userId)) ? RESUMED_TEXT : NOT_PAUSED_TEXT);
  }
  if (text === "allow") {
    if (!admin) return ephemeral(ALLOW_REFUSED_TEXT);
    const channelId = form.get("channel_id") ?? "";
    const direct = channelId === "" || isDirect(channelId, form.get("channel_name") ?? "");
    const { result, enabled } = direct
      ? { result: "none" as const, enabled: true }
      : await deps.channelPauses.allow(channelId);
    if (result !== "none") {
      console.warn("coworker: an admin ran /coworker allow in a channel", {
        channel: channelId,
        by: userId,
        result,
      });
    }
    const reply = {
      lifted: ALLOWED_TEXT,
      cleared: PAUSE_CLEARED_TEXT,
      none: NOT_CHANNEL_PAUSED_TEXT,
    }[result];
    return ephemeral(enabled ? reply : `${reply} ${STILL_OFF_TEXT}`);
  }
  if (text === "on" || text === "off") {
    if (!admin) return ephemeral(SWITCH_REFUSED_TEXT);
    const channelId = form.get("channel_id") ?? "";
    if (channelId === "" || isDirect(channelId, form.get("channel_name") ?? "")) {
      return ephemeral(DIRECT_SWITCH_TEXT);
    }
    const changed =
      text === "on"
        ? await deps.channelPauses.turnOn(channelId, userId)
        : await deps.channelPauses.turnOff(channelId);
    if (changed) {
      console.warn(`coworker: an admin turned the coworker ${text} in a channel`, {
        channel: channelId,
        by: userId,
      });
    }
    if (text === "on") return ephemeral(changed ? TURNED_ON_TEXT : ALREADY_ON_TEXT);
    return ephemeral(changed ? TURNED_OFF_TEXT : ALREADY_OFF_TEXT);
  }
  if (text !== "spend") return ephemeral(HELP_TEXT);
  const report = await deps.spendReport();
  return ephemeral(spendReportText(report, deps.capUsd, admin));
}

/**
 * A DM or group DM, as a slash command names it: a DM's id starts with `D`, and Slack names a DM
 * `directmessage` and a group DM `mpdm-…`.
 */
function isDirect(channelId: string, channelName: string): boolean {
  return (
    channelId.startsWith("D") || channelName === "directmessage" || channelName.startsWith("mpdm-")
  );
}

function ephemeral(text: string): SlackResponse {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ response_type: "ephemeral", text }),
  };
}

/**
 * The reply to `/coworker spend`. Spend counts finished turns at their cost and running ones at
 * their reservation, as the cap does. With `breakdown`, it adds what running turns hold, the turn
 * count, the average a day, the month-end projection at that average, and the top channels and
 * people.
 *
 * With `final`, the report is of a month that has ended (NIC-1645): it says "final", and with
 * `breakdown` gives the turn count and the average a day over the whole month, with no projection
 * and no line on running turns.
 */
export function spendReportText(
  report: SpendReport,
  capUsd: number,
  breakdown: boolean,
  final = false,
): string {
  const usedUsd = report.settledUsd + report.openUsd;
  const percent = Math.round((usedUsd / capUsd) * 100);
  const lines = [
    `*The coworker's ${final ? "final " : ""}spend for ${monthName(report.period)}*`,
    `Used ${usd(usedUsd)} of the ${usd(capUsd)} monthly limit (${percent}%).`,
  ];
  if (!breakdown) return lines.join("\n");

  const { elapsedDays, daysInMonth } = monthProgress(report.period, report.asOf);
  const turns = `${report.turns} ${report.turns === 1 ? "turn" : "turns"}`;
  if (final) {
    lines.push(`${turns}, about ${usd(usedUsd / daysInMonth)} a day.`);
  } else {
    const perDayUsd = usedUsd / Math.max(1, elapsedDays);
    const projectedUsd = perDayUsd * daysInMonth;
    if (report.openUsd > 0)
      lines.push(`${usd(report.openUsd)} of it is held by turns still running.`);
    lines.push(
      `${turns}, about ${usd(perDayUsd)} a day. ` +
        `At that rate the month ends near ${usd(projectedUsd)}` +
        (projectedUsd > capUsd ? ", past the limit." : "."),
    );
  }
  if (report.topChannels.length > 0) {
    lines.push("*Top channels*");
    for (const channel of report.topChannels) {
      lines.push(`• <#${channel.channelId}> ${usd(channel.costUsd)}`);
    }
  }
  if (report.topPeople.length > 0) {
    lines.push("*Top people*");
    for (const person of report.topPeople) {
      lines.push(`• <@${person.userId}> ${usd(person.costUsd)}`);
    }
  }
  return lines.join("\n");
}

export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** `2026-12` as `December 2026`. */
export function monthName(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, 1)).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** How far into the month (UTC) `asOf` is, in days, and how many days the month has. */
export function monthProgress(
  period: string,
  asOf: Date,
): { elapsedDays: number; daysInMonth: number } {
  const [year, month] = period.split("-").map(Number);
  const start = Date.UTC(year ?? 1970, (month ?? 1) - 1, 1);
  const end = Date.UTC(year ?? 1970, month ?? 1, 1);
  return { elapsedDays: (asOf.getTime() - start) / DAY_MS, daysInMonth: (end - start) / DAY_MS };
}
