import { isTimeZone, busiestMonthRuns, nextRun, parseSchedule } from "./schedule.js";
import { MAX_ROUTINES, type Routine, type RoutineStore } from "./store.js";
import { MAX_WEBHOOK_BODY_CHARS, WEBHOOK_WINDOW_MS, type RoutineWebhooks } from "./webhook.js";

/** The longest a routine's prompt may be. */
export const MAX_PROMPT_CHARS = 2000;

/**
 * An IANA `Area/Location` name, such as `Europe/London` or `America/Argentina/Salta`. Not one such as
 * `Etc/GMT+2`: its sign is reversed, so it is two hours behind UTC (NIC-2402).
 */
const ZONE_NAME = /^(?!Etc\/GMT[+-])[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/i;

/** How much of a prompt `/coworker routine list` shows, unless the routine is paused. */
const LIST_PROMPT_CHARS = 80;

export const ROUTINE_REFUSED_TEXT =
  "Only the coworker's admins can add, list, change or delete routines.";
export const ROUTINE_USAGE_TEXT =
  "Use `/coworker routine add <schedule> | <prompt>` to add a routine in this channel, `/coworker routine list` to see them, and `/coworker routine delete <number>` to delete one. " +
  "`/coworker routine webhook <number>` makes a signed webhook that starts one (add `body` to let its run read the request), and `/coworker routine webhook <number> off` turns it off. " +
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
      /** The runs in its busiest month (`busiestMonthRuns`). */
      readonly monthlyRuns: number;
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
    // The name in its usual case, but never swapped for an older one: Node calls Asia/Kolkata
    // Asia/Calcutta (NIC-2179).
    const known = new Intl.DateTimeFormat("en-US", { timeZone: zone[1] }).resolvedOptions()
      .timeZone;
    timeZone = known.toLowerCase() === zone[1].toLowerCase() ? known : zone[1];
    when = when.slice(0, zone.index).trim();
  }
  const parsed = parseSchedule(when);
  if (!parsed.ok) return parsed;
  const nextRunAt = nextRun(parsed.schedule, now, timeZone);
  if (nextRunAt === undefined) {
    return { ok: false, reason: "That schedule has no run in the next nine years." };
  }
  const monthlyRuns = busiestMonthRuns(parsed.schedule, now);
  return {
    ok: true,
    schedule: when.replace(/\s+/g, " "),
    timeZone,
    prompt,
    nextRunAt,
    monthlyRuns,
  };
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

/**
 * What the first run needs (NIC-2252): without it the run pauses the routine, which nothing undoes.
 * Slack lets nobody add an app to a DM between two people (NIC-2422), and a DM's id doesn't say
 * whose it is, so in any DM the text says where to add the routine instead.
 */
function firstRunText(channelId: string): string {
  const people = "check that you're on my people list with `/coworker people list`";
  const stops = "the routine stops for good, and you'd have to add it again.";
  return channelId.startsWith("D")
    ? `Before its first run, ${people}. Without that, ${stops} ` +
        "It only works in a DM with me: I can't join a DM between two people. If this is one, delete the routine and add it in a channel, or in your DM with me."
    : `Before its first run, invite me here if I'm not in yet, and ${people}. Without both, ${stops}`;
}

/** The reply to a routine added. */
export function routineAddedText(
  id: number,
  schedule: string,
  timeZone: string,
  next: Date,
  cost: string,
  channelId: string,
): string {
  return (
    `Added routine ${String(id)}: \`${schedule}\` in ${timeZone}, first at ${localTime(next, timeZone)}. ` +
    "Each run asks me the prompt here, with your rights as they are then, and only while I'm on and not paused here. " +
    "When a run looks something up with a tool, its answer goes to you by DM, unless only you can read this channel. " +
    `${cost} ` +
    `${firstRunText(channelId)} ` +
    `Delete it with \`/coworker routine delete ${String(id)}\`.`
  );
}

export const WEBHOOKS_UNAVAILABLE_TEXT =
  "Webhooks need the coworker's grant key, which isn't set up here.";

/** The reply to a webhook turned on: the one time its secret is shown. */
export function webhookOnText(
  id: number,
  webhook: { url: string; secret: string },
  readsBody: boolean,
): string {
  const body = readsBody
    ? `The run reads the body, text of at most ${String(MAX_WEBHOOK_BODY_CHARS)} characters, as data from outside: anyone with the secret can write it. Links are removed from its answers. `
    : "The body must be text, or empty, and I don't read it. ";
  return (
    `Routine ${String(id)} now starts when a signed request is sent to its webhook:\n` +
    `• URL: \`${webhook.url}\`\n• Secret: \`${webhook.secret}\`\n` +
    "Copy the secret now: I won't show it again, and any earlier one has stopped working. " +
    "Send a POST with `X-Coworker-Timestamp`, the time in Unix seconds, and `X-Coworker-Signature`, `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>` with the secret. " +
    body +
    `I start at most one run every ${String(WEBHOOK_WINDOW_MS / 60_000)} minutes. ` +
    `Turn it off with \`/coworker routine webhook ${String(id)} off\`.`
  );
}

/** What the list says of a routine's webhook, or nothing when it has none. */
function webhookState(routine: Routine): string {
  if (routine.webhook !== true) return "";
  return routine.webhookReadsBody === true ? ", webhook on, reads the body" : ", webhook on";
}

/** What routines may cost and have cost, for `add` and `list` (NIC-1979). */
export interface RoutineCosts {
  /** What each routine's finished runs have cost this month, by its id (`readRoutinesSpend`). */
  readonly spentByRoutine: () => Promise<ReadonlyMap<number, number>>;
  /** The monthly spend at which a routine stops (`routineCapUsd`). */
  readonly routineCapUsd: number;
  /** The cost at which a run stops: `coworker.caps.maxCostUsd`. */
  readonly runCapUsd: number;
}

/**
 * About what a schedule may cost in a month: its busiest month's runs, each at the cost at which a
 * run stops. An estimate: a run's last model call can take it a little over.
 */
export function routineCostText(
  runs: number,
  costs: Pick<RoutineCosts, "routineCapUsd" | "runCapUsd">,
): string {
  const often = runs === 1 ? "once" : `${String(runs)} times`;
  const cost = runs * costs.runCapUsd;
  return (
    `It runs about ${often} in its busiest month, and a run stops once it has cost ${dollars(costs.runCapUsd)}, ` +
    (cost > costs.routineCapUsd
      ? `but no more runs start in a month once they have cost ${dollars(costs.routineCapUsd)}.`
      : `so a month may cost about ${dollars(cost)}.`)
  );
}

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** Why a routine isn't running, or when it runs next. */
function routineState(routine: Routine, capped: boolean): string {
  if (routine.pausedAt !== undefined) {
    return `paused: ${routine.pausedReason ?? "no reason recorded"}`;
  }
  if (capped) return "stopped until next month (UTC) at its spend cap";
  return `next due ${localTime(routine.nextRunAt, routine.timeZone)}`;
}

/** Under the 40,000 characters that Slack documents for a message, with room for the notes. */
const LIST_MAX_CHARS = 39_000;
const CUT_TEXT =
  "To fit, I cut the prompts of some paused routines. Once you have dealt with others and deleted them, list again to see more.";
const SKIPPED_TEXT =
  "A run is skipped while I'm paused, off in its channel, or at my own monthly spending limit, which `/coworker spend` shows.";
/** Its prompt is listed whole while there is room, so the admin can add it again. */
const PAUSED_ROUTINE_TEXT =
  "A paused routine doesn't start again. Once its reason is fixed, add it again in its own channel, set up its webhook again if it had one, then delete the old one.";

/** What `/coworker routine list` shows. */
export function routineListText(
  routines: readonly Routine[],
  spent: ReadonlyMap<number, number>,
  capUsd: number,
): string {
  const line = (routine: Routine, whole: boolean): string => {
    const full = escapeSlack(routine.prompt);
    const prompt =
      !whole && full.length > LIST_PROMPT_CHARS
        ? // Without the part of an emoji or of `&amp;` that the cut splits (NIC-2518).
          `${full.slice(0, LIST_PROMPT_CHARS).replace(/(?:[\uD800-\uDBFF]|&[a-z]*)$/, "")}…`
        : full;
    const cost = spent.get(routine.id) ?? 0;
    const state = routineState(routine, cost >= capUsd);
    return `• ${String(routine.id)} in <#${routine.channelId}> by <@${routine.createdBy}>: \`${routine.schedule}\` in ${routine.timeZone}, ${state}${webhookState(routine)}; ${dollars(cost)} of ${dollars(capUsd)} spent this month. "${prompt}"`;
  };
  const lines = routines.map((routine) => line(routine, false));
  const notes = [SKIPPED_TEXT];
  if (routines.some((routine) => routine.pausedAt !== undefined)) notes.push(PAUSED_ROUTINE_TEXT);
  // Whole prompts for the first paused routines that fit, so each listing has some to deal with.
  let room = LIST_MAX_CHARS - [...lines, ...notes, CUT_TEXT].join("\n").length;
  let cut = false;
  for (const [index, routine] of routines.entries()) {
    if (routine.pausedAt === undefined) continue;
    const whole = line(routine, true);
    const more = whole.length - (lines[index]?.length ?? 0);
    if (more > room) {
      cut = true;
      continue;
    }
    lines[index] = whole;
    room -= more;
  }
  if (cut) notes.push(CUT_TEXT);
  lines.push(...notes);
  return lines.join("\n");
}

/** What `/coworker routine` does for one admin's command, given its text after `routine`. */
export async function routineCommand(
  store: Pick<RoutineStore, "add" | "list" | "remove"> & RoutineCosts,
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
    // One after the other, so a cold pool opens one connection: Slack gives a command 3 s.
    const routines = await store.list("slack", request.workspaceId);
    if (routines.length === 0) return NO_ROUTINES_TEXT;
    return routineListText(routines, await store.spentByRoutine(), store.routineCapUsd);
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
    const option = rest[1]?.toLowerCase();
    const off = option === "off";
    const readsBody = option === "body";
    if (id === undefined || (option !== undefined && !off && !readsBody)) return ROUTINE_USAGE_TEXT;
    if (webhooks === undefined) return WEBHOOKS_UNAVAILABLE_TEXT;
    const missing = `There's no routine ${String(id)} here, so nothing changed.`;
    const routines = await store.list("slack", request.workspaceId);
    const routine = routines.find((listed) => listed.id === id);
    const paused = routine?.pausedAt !== undefined;
    if (off) {
      if (!(await webhooks.turnOff("slack", request.workspaceId, id))) return missing;
      console.warn("coworker: an admin turned a routine's webhook off", {
        by: request.userId,
        routine: id,
      });
      return `Routine ${String(id)} has no webhook now. ${paused ? "It is paused, so it doesn't run on its schedule either." : "Its schedule is unchanged: `/coworker routine list` shows when it runs next."}`;
    }
    // A paused routine never starts again, so a webhook would only be refused (NIC-2433).
    if (paused) {
      return `I made no webhook: routine ${String(id)} is paused: ${routine?.pausedReason ?? "no reason recorded"}. ${PAUSED_ROUTINE_TEXT}`;
    }
    const made = await webhooks.turnOn("slack", request.workspaceId, id, readsBody);
    if (made === undefined) return missing;
    // Never the secret.
    console.warn("coworker: an admin made a routine's webhook", {
      by: request.userId,
      routine: id,
      readsBody,
    });
    return webhookOnText(id, made, readsBody);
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
    if (stored.existed) {
      return `You already have this routine here: routine ${String(stored.id)}. I didn't add another. \`/coworker routine list\` shows when it runs next. ${firstRunText(request.channelId)}`;
    }
    console.warn("coworker: an admin added a routine", {
      by: request.userId,
      routine: stored.id,
      channel: request.channelId,
    });
    return routineAddedText(
      stored.id,
      added.schedule,
      added.timeZone,
      added.nextRunAt,
      routineCostText(added.monthlyRuns, store),
      request.channelId,
    );
  }
  return ROUTINE_USAGE_TEXT;
}
