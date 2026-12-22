import { isTimeZone, nextRun, parseSchedule } from "./schedule.js";
import { MAX_ROUTINES, type Routine, type RoutineStore } from "./store.js";
import { WEBHOOK_WINDOW_MS, type RoutineWebhooks } from "./webhook.js";

/** The longest a routine's prompt may be. */
export const MAX_PROMPT_CHARS = 2000;

/** An IANA `Area/Location` name, such as `Europe/London` or `America/Argentina/Salta`. */
const ZONE_NAME = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/;

/** How much of a prompt `/coworker routine list` shows. */
const LIST_PROMPT_CHARS = 80;

export const ROUTINE_REFUSED_TEXT =
  "Only the coworker's admins can add, list, change or delete routines.";
export const ROUTINE_USAGE_TEXT =
  "Use `/coworker routine add <schedule> | <prompt>` to add a routine in this channel, `/coworker routine list` to see them, and `/coworker routine delete <number>` to delete one. " +
  "`/coworker routine webhook <number>` makes a signed webhook that starts one, and `/coworker routine webhook <number> off` turns it off. " +
  "A schedule is `daily at 09:00`, `weekdays at 09:00`, `weekly on monday at 09:00`, or five-field cron such as `0 9 * * 1-5`, read in UTC unless you add a time zone, as in `weekdays at 09:00 in Europe/London`.";
export const ROUTINES_FULL_TEXT = `This workspace already has ${String(MAX_ROUTINES)} routines, the most it can hold. Delete one with \`/coworker routine delete <number>\` first.`;
export const NO_ROUTINES_TEXT =
  "There are no routines here yet. Add one with `/coworker routine add <schedule> | <prompt>`.";

/** What `/coworker routine add` asks for, once read. */
export type RoutineAdd =
  | {
      readonly ok: true;
      readonly schedule: string;
      readonly timeZone: string;
      readonly prompt: string;
      readonly nextRunAt: Date;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Reads the text after `/coworker routine add`: a schedule, an optional ` in <Zone>`, a `|`, then
 * the prompt. Returns the routine's first run after `now`, or the reason it is refused.
 */
export function readRoutineAdd(text: string, now: Date): RoutineAdd {
  const bar = text.indexOf("|");
  if (bar < 0) return { ok: false, reason: ROUTINE_USAGE_TEXT };
  let when = text.slice(0, bar).trim();
  const prompt = unescapeSlack(text.slice(bar + 1)).trim();
  if (prompt === "") return { ok: false, reason: "Give the routine a prompt after the `|`." };
  if (prompt.length > MAX_PROMPT_CHARS) {
    return {
      ok: false,
      reason: `A routine's prompt is at most ${String(MAX_PROMPT_CHARS)} characters.`,
    };
  }
  let timeZone = "UTC";
  const zone = /\s+in\s+(\S+)$/i.exec(when);
  if (zone?.[1] !== undefined) {
    // Only an `Area/Location` name or UTC: an abbreviation such as `BST` or `EST` names another
    // zone than people mean (`BST` is Bangladesh's, and `EST` has no daylight saving).
    const named = ZONE_NAME.test(zone[1]) || zone[1].toUpperCase() === "UTC";
    if (!named || !isTimeZone(zone[1])) {
      return {
        ok: false,
        reason: `I don't know the time zone \`${zone[1]}\`. Use an IANA name, such as \`Europe/London\` or \`America/New_York\`.`,
      };
    }
    timeZone = new Intl.DateTimeFormat("en-US", { timeZone: zone[1] }).resolvedOptions().timeZone;
    when = when.slice(0, zone.index).trim();
  }
  const parsed = parseSchedule(when);
  if (!parsed.ok) return parsed;
  const nextRunAt = nextRun(parsed.schedule, now, timeZone);
  if (nextRunAt === undefined) {
    return { ok: false, reason: "That schedule has no run in the next nine years." };
  }
  return { ok: true, schedule: when.replace(/\s+/g, " "), timeZone, prompt, nextRunAt };
}

/**
 * Slack escapes `&`, `<` and `>` in a slash command's text as `&amp;`, `&lt;` and `&gt;`. Reading
 * them back gives the prompt the admin typed, which the model is asked and the length limit counts.
 */
function unescapeSlack(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** Escapes text for a Slack message, so a prompt shown back is text, not a mention or a link. */
function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** An instant as people in `timeZone` read it, such as `Mon 4 Jan 2027, 09:00 Europe/London`. */
export function localTime(at: Date, timeZone: string): string {
  const text = at.toLocaleString("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return `${text} ${timeZone}`;
}

/** The reply to a routine added. */
export function routineAddedText(
  id: number,
  schedule: string,
  timeZone: string,
  next: Date,
): string {
  return (
    `Added routine ${String(id)}: \`${schedule}\` in ${timeZone}, first at ${localTime(next, timeZone)}. ` +
    "Each run asks me the prompt here, with your rights as they are then, and only while I'm on and not paused here. " +
    `Delete it with \`/coworker routine delete ${String(id)}\`.`
  );
}

export const WEBHOOKS_UNAVAILABLE_TEXT =
  "Webhooks need the coworker's grant key, which isn't set up here.";

/** The reply to a webhook turned on: the one time its secret is shown. */
export function webhookOnText(id: number, webhook: { url: string; secret: string }): string {
  return (
    `Routine ${String(id)} now starts when a signed request is sent to its webhook:\n` +
    `• URL: \`${webhook.url}\`\n• Secret: \`${webhook.secret}\`\n` +
    "Copy the secret now: I won't show it again, and any earlier one has stopped working. " +
    "Send a POST with `X-Coworker-Timestamp`, the time in Unix seconds, and `X-Coworker-Signature`, `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>` with the secret. " +
    `The body must be text, or empty. I don't read it, and I start at most one run every ${String(WEBHOOK_WINDOW_MS / 60_000)} minutes. ` +
    `Turn it off with \`/coworker routine webhook ${String(id)} off\`.`
  );
}

/** What `/coworker routine list` shows. */
export function routineListText(routines: readonly Routine[]): string {
  if (routines.length === 0) return NO_ROUTINES_TEXT;
  return routines
    .map((routine) => {
      const prompt =
        routine.prompt.length > LIST_PROMPT_CHARS
          ? `${routine.prompt.slice(0, LIST_PROMPT_CHARS)}…`
          : routine.prompt;
      const state =
        routine.pausedAt === undefined
          ? `next at ${localTime(routine.nextRunAt, routine.timeZone)}`
          : `paused: ${routine.pausedReason ?? "no reason recorded"}`;
      return `• ${String(routine.id)} in <#${routine.channelId}> by <@${routine.createdBy}>: \`${routine.schedule}\` in ${routine.timeZone}, ${state}${routine.webhook === true ? ", webhook on" : ""}. "${escapeSlack(prompt)}"`;
    })
    .join("\n");
}

/** What `/coworker routine` does for one admin's command, given its text after `routine`. */
export async function routineCommand(
  store: Pick<RoutineStore, "add" | "list" | "remove">,
  webhooks: RoutineWebhooks | undefined,
  request: {
    readonly text: string;
    readonly workspaceId: string;
    readonly channelId: string;
    readonly userId: string;
    readonly now: Date;
  },
): Promise<string> {
  const [verb = "", ...rest] = request.text.trim().split(/\s+/);
  const action = verb.toLowerCase();
  if (action === "list" && rest.length === 0) {
    return routineListText(await store.list("slack", request.workspaceId));
  }
  if (action === "delete" && rest.length === 1) {
    const id = /^\d{1,15}$/.test(rest[0] ?? "") ? Number(rest[0]) : undefined;
    if (id === undefined) return ROUTINE_USAGE_TEXT;
    const removed = await store.remove("slack", request.workspaceId, id);
    if (removed) {
      console.warn("coworker: an admin deleted a routine", { by: request.userId, routine: id });
    }
    return removed
      ? `Deleted routine ${String(id)}.`
      : `There's no routine ${String(id)} here, so nothing changed.`;
  }
  if (action === "webhook" && (rest.length === 1 || rest.length === 2)) {
    const id = /^\d{1,15}$/.test(rest[0] ?? "") ? Number(rest[0]) : undefined;
    const off = rest[1]?.toLowerCase() === "off";
    if (id === undefined || (rest.length === 2 && !off)) return ROUTINE_USAGE_TEXT;
    if (webhooks === undefined) return WEBHOOKS_UNAVAILABLE_TEXT;
    const missing = `There's no routine ${String(id)} here, so nothing changed.`;
    if (off) {
      if (!(await webhooks.turnOff("slack", request.workspaceId, id))) return missing;
      console.warn("coworker: an admin turned a routine's webhook off", {
        by: request.userId,
        routine: id,
      });
      return `Routine ${String(id)} has no webhook now. It still runs on its schedule.`;
    }
    const made = await webhooks.turnOn("slack", request.workspaceId, id);
    if (made === undefined) return missing;
    // Never the secret.
    console.warn("coworker: an admin made a routine's webhook", {
      by: request.userId,
      routine: id,
    });
    return webhookOnText(id, made);
  }
  if (action === "add" && request.channelId !== "") {
    const added = readRoutineAdd(request.text.trim().slice(verb.length), request.now);
    if (!added.ok) return added.reason;
    const stored = await store.add({
      platform: "slack",
      workspaceId: request.workspaceId,
      channelId: request.channelId,
      createdBy: request.userId,
      schedule: added.schedule,
      timeZone: added.timeZone,
      prompt: added.prompt,
      nextRunAt: added.nextRunAt,
    });
    if (!stored.ok) return ROUTINES_FULL_TEXT;
    console.warn("coworker: an admin added a routine", {
      by: request.userId,
      routine: stored.id,
      channel: request.channelId,
    });
    return routineAddedText(stored.id, added.schedule, added.timeZone, added.nextRunAt);
  }
  return ROUTINE_USAGE_TEXT;
}
