import { LINK_MINUTES } from "../../connect/handler.js";
import type { FollowUpStore } from "../../followups/index.js";
import type { SpendReport } from "../../model/index.js";
import type { ChannelPauses, PauseSwitch, WritesOff, WritesSwitch } from "../../pause/index.js";
import {
  ROUTINE_REFUSED_TEXT,
  routineCommand,
  type RoutineCosts,
  type RoutineStore,
  type RoutineWebhooks,
} from "../../routines/index.js";
import type { SlackHandlerDeps, SlackResponse } from "./handler.js";
import {
  IF_PAUSED_TEXT,
  PEOPLE_REFUSED_TEXT,
  PEOPLE_UNAVAILABLE_TEXT,
  SLACK_SUBJECT,
} from "./people.js";
import { signedBySlack, type SignedRequest } from "./verify.js";

export interface SlackCommandDeps extends SlackHandlerDeps {
  /** The month's spend so far (`SpendBudget.report`). */
  readonly spendReport: () => Promise<SpendReport>;
  /** `coworker.monthlyCapUsd`. */
  readonly capUsd: number;
  /** `coworker.admins`: the Slack user ids who see the breakdown and may export it. */
  readonly admins: ReadonlySet<string>;
  /**
   * Asks for the spend CSV of this month, or of the one before, to be sent to `userId` by DM
   * (NIC-1635). It only queues the export, so the reply stays within Slack's three seconds.
   */
  readonly requestSpendExport: (userId: string, month?: "last") => Promise<void>;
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
  /** Ambient follow-ups (NIC-1982), which `/coworker followups on` and `off` switch in a channel. */
  readonly followUps: Pick<FollowUpStore, "turnOn" | "turnOff">;
  /**
   * The writes-off switch (NIC-1900), which `/coworker writes off` and `/coworker writes on` turn
   * off and on, everywhere or for one of `sources` (the configured sources' names). Undefined, the
   * command says writes can't be switched here.
   */
  readonly writes?:
    | {
        readonly switch: Pick<WritesSwitch, "state" | "turnOff" | "turnOn">;
        readonly sources: readonly string[];
      }
    | undefined;
  /**
   * Connecting people to custom MCP sources (NIC-1871): `/coworker connect` and `/coworker
   * disconnect`. Undefined when the deployment can't: no custom source, or no Slack OAuth client.
   */
  readonly connections?: SourceConnections | undefined;
  /**
   * Deletes this Slack user's sign-in to a source `connections` doesn't list, such as one no longer
   * in the config (NIC-2149), and returns whether there was one.
   */
  readonly forgetSignIn: (userId: string, source: string) => Promise<boolean>;
  /**
   * The routines (NIC-1943), which `/coworker routine add`, `list` and `delete` change and read.
   * Undefined, the command says routines aren't set up here.
   */
  readonly routines?: (Pick<RoutineStore, "add" | "list" | "remove"> & RoutineCosts) | undefined;
  /**
   * `/coworker people` (NIC-2056) for an admin: takes the words after `people` and who ran it, and
   * returns the reply. Undefined when the chat secret has no bot token or bot user id.
   */
  readonly people?: ((words: readonly string[], adminId: string) => Promise<string>) | undefined;
  /** `/coworker routine webhook` (NIC-1973). Undefined when there is no grant key. */
  readonly routineWebhooks?: RoutineWebhooks | undefined;
}

export const ROUTINES_UNAVAILABLE_TEXT = "Routines aren't set up here.";

/** What `/coworker connect` and `/coworker disconnect` do, for the person who runs them. */
export interface SourceConnections {
  /** The custom sources' names. */
  readonly sources: readonly string[];
  /**
   * Those of `sources` with no tool in `coworker.allowedTools`. The coworker can't read them, so
   * it doesn't offer to connect them (NIC-2458). A sign-in made before can still be disconnected.
   */
  readonly withoutTools: ReadonlySet<string>;
  /** A connect link for this Slack user and source, or the reply that refuses them. */
  link(
    userId: string,
    source: string,
  ): Promise<
    { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reply: string }
  >;
  /**
   * Deletes this Slack user's grant for the source, and asks the source to revoke it. `removed` is
   * false when there was none; `revoked` is true only when the source confirmed it.
   */
  disconnect(
    userId: string,
    source: string,
  ): Promise<
    | { readonly ok: true; readonly removed: boolean; readonly revoked: boolean }
    | { readonly ok: false; readonly reply: string }
  >;
}

export const NO_SOURCES_TEXT =
  "I can't connect any source yet. An admin adds a custom source to `coworker.sources`, and my chat secret needs the Slack app's OAuth client and my bot user id (`U…`).";

/** The sources that take the team's token, named in the config's schema (`TEAM_SOURCES`). */
const TEAM_SOURCES: readonly string[] = ["github", "linear", "sentry"];

/** The reply to `/coworker connect` with a team source, which nobody connects (NIC-2705). */
export function teamSourceText(source: string): string {
  return `\`${source}\` needs no connecting: once an admin has set it up, I read it with the team's token. If I can't answer from it, ask an admin.`;
}

/** Logged so an operator who restores an older database knows who to tell (NIC-2159). */
function logDisconnect(userId: string, source: string): void {
  console.warn("coworker: a person disconnected a source", { by: userId, source });
}

/** The reply that names the sources a person can connect. */
export function sourceUsageText(
  verb: "connect" | "disconnect",
  sources: readonly string[],
): string {
  return `Name a source: \`/coworker ${verb} <source>\`. The sources are ${sources.map((name) => `\`${name}\``).join(", ")}.`;
}

/** The reply when none of a source's tools are allowed, so a sign-in wouldn't help (NIC-2458). */
export function withoutToolsText(source: string): string {
  return `I can't read ${source} yet, so there's nothing to connect: an admin hasn't allowed any of its tools for me. They do that in \`coworker.allowedTools\`.`;
}

/** The reply with a connect link, which only the person who asked sees. */
export function connectLinkText(source: string, url: string, minutes: number): string {
  return `<${url}|Connect ${source}> within ${minutes} minutes. The link asks you to sign in with Slack, then with ${source}, and works only for you. After that, I read ${source} as you when you ask me something.`;
}

/**
 * Ends each reply to a disconnect that found nothing to delete. Slack shows one that took over
 * three seconds as failed, though the sign-in was deleted (NIC-2464).
 */
export const EARLIER_DISCONNECT_TEXT =
  "If Slack said that an earlier disconnect failed, it may have worked: to be sure, remove my access in your account's settings at the source.";

export function disconnectedText(source: string, removed: boolean, revoked: boolean): string {
  if (!removed) {
    return `You aren't connected to ${source}, so there was nothing to disconnect. ${EARLIER_DISCONNECT_TEXT}`;
  }
  return revoked
    ? `Disconnected ${source}. I no longer read it as you, and ${source} has ended my latest sign-in. If you connected it more than once, an earlier one may still work: to be sure, remove my access in your ${source} account's settings.`
    : `Disconnected ${source}. I no longer read it as you. ${source} didn't confirm it ended my sign-in, so to be sure, remove my access in your ${source} account's settings.`;
}

export const HELP_TEXT =
  "To ask me something, mention me in a channel where I'm on, or write to me in a DM: I don't answer questions typed after `/coworker`. " +
  "Try `/coworker spend` to see this month's spend, or `/coworker spend csv` for a CSV by DM, and `/coworker spend csv last` for last month's (admins only). " +
  "I answer only people an admin has added with `/coworker people add @person`; admins see them with `/coworker people list`. " +
  "Admins can stop me everywhere with `/coworker pause` and turn me back on with `/coworker resume`. " +
  "I answer only in channels an admin has turned on: an admin runs `/coworker on` in a channel to turn me on there, and `/coworker off` to turn me off. DMs always work. " +
  "Admins can have me offer help on unanswered questions in a channel with `/coworker followups on`. " +
  "If I'm paused in a channel because it was made public, an admin can run `/coworker allow` there. " +
  "For a privacy request, an admin runs `/coworker export @person` for what I keep about someone, or `/coworker forget @person` to delete it. " +
  "To let me read a custom source as you, run `/coworker connect <source>`, and `/coworker disconnect <source>` to stop. " +
  "Admins can stop every write with `/coworker writes off`, or one source's with `/coworker writes off <source>`, and see what is off with `/coworker writes`. " +
  "Admins can set me a prompt to run on a schedule in a channel with `/coworker routine add <schedule> | <prompt>`, and see them with `/coworker routine list`.";

export const WRITES_REFUSED_TEXT =
  "Only the coworker's admins can see or change whether writes are on.";
export const WRITES_UNAVAILABLE_TEXT = "Writes can't be switched on or off here.";

/** `/coworker writes` used wrongly: the forms it takes, and the sources it knows. */
export function writesUsageText(sources: readonly string[]): string {
  const known = sources.length === 0 ? "none" : sources.join(", ");
  return `Use \`/coworker writes\` to see what is off, \`/coworker writes off\` or \`/coworker writes on\` for every write, or add a source, as in \`/coworker writes off <source>\`. Sources: ${known}.`;
}

/** The reply to `/coworker writes off`, everywhere or for `source`. */
export function writesOffText(changed: boolean, source: string | undefined): string {
  const where = source === undefined ? "everywhere" : `for ${source}`;
  if (!changed) return `Writes were already off ${where}, so nothing changed.`;
  return `Writes are off ${where}. I won't hold or run a write ${source === undefined ? "" : `to ${source} `}until an admin turns writes back on; an approved write fails and its asker is told. Reads go on.`;
}

/**
 * The reply to `/coworker writes on`, everywhere or for `source`, given what is off after it. The
 * switch for every write and each source's are apart, so it lists what is still off (NIC-2260), or
 * says that it couldn't read that (`left` undefined).
 */
export function writesOnText(
  changed: boolean,
  source: string | undefined,
  left: WritesOff | undefined,
): string {
  const where = source === undefined ? "everywhere" : `for ${source}`;
  if (left === undefined) {
    return `Writes ${changed ? "are on again" : "were already on"} ${where}, unless another switch is off. I couldn't read which are: check with \`/coworker writes\`.`;
  }
  if (left.all === undefined && left.sources.size === 0) {
    return changed
      ? `Writes are on again ${where}.`
      : `Writes were already on ${where}, so nothing changed.`;
  }
  const turnedOn = source === undefined ? "the switch for every write" : `the switch for ${source}`;
  return [
    changed
      ? `I turned on ${turnedOn}. Still off:`
      : `Nothing changed: ${turnedOn} was already on. Still off:`,
    writesStateText(left),
    "Use `/coworker writes on` to turn on the switch for every write, and `/coworker writes on <source>` for a source's own.",
  ].join("\n");
}

/** What `/coworker writes` shows: whether every write is off, and which sources are. */
export function writesStateText(state: WritesOff): string {
  const lines: string[] = [];
  if (state.all !== undefined) {
    lines.push(
      `Writes are off everywhere, since ${state.all.at.toISOString()}, by <@${state.all.by}>.`,
    );
  }
  for (const [source, off] of state.sources) {
    lines.push(`Writes to ${source} are off, since ${off.at.toISOString()}, by <@${off.by}>.`);
  }
  return lines.length === 0 ? "Writes are on everywhere." : lines.join("\n");
}

export const PAUSE_REFUSED_TEXT = "Only the coworker's admins can pause or resume it.";
export const PAUSED_TEXT =
  "Paused. I won't start any new turns, here or anywhere, until an admin runs `/coworker resume`. Turns already running finish. A write approved meanwhile fails and has to be asked for again, and a routine's run due then is skipped.";
export const ALREADY_PAUSED_TEXT =
  "I was already paused. An admin can turn me back on with `/coworker resume`.";
export const RESUMED_TEXT = "Resumed. I'm answering again.";
export const NOT_PAUSED_TEXT = "I wasn't paused, so nothing changed.";
export const ALLOW_REFUSED_TEXT = "Only the coworker's admins can lift my pause in a channel.";
export const ALLOWED_TEXT = `I'm no longer paused in this channel. ${IF_PAUSED_TEXT}`;
export const NOT_CHANNEL_PAUSED_TEXT = `I wasn't paused in this channel, so nothing changed. ${IF_PAUSED_TEXT}`;
/**
 * Added to the `/coworker allow` reply in a channel that is off (NIC-1689): lifting a pause doesn't
 * turn the coworker on.
 */
export const STILL_OFF_TEXT =
  "I'm still off in this channel, so I won't answer here until an admin runs `/coworker on`.";
/** `/coworker allow` in a channel that hadn't paused yet but would have once found public. */
export const PAUSE_CLEARED_TEXT = `I wasn't paused in this channel. I won't pause here if it's made public, until someone asks me here while it's private and I'm on. ${IF_PAUSED_TEXT}`;

export const SWITCH_REFUSED_TEXT = "Only the coworker's admins can turn me on or off in a channel.";
/** Slack sends no mention from a channel the app isn't in (NIC-2587). */
const INVITE_ME =
  "If I'm not in this channel yet, invite me too: I don't see mentions here until then.";
export const TURNED_ON_TEXT =
  `I'm on in this channel now. ${INVITE_ME} ` +
  "If I'm paused here because it was made public, an admin also needs to run `/coworker allow`. I never answer in a channel shared with another workspace. " +
  IF_PAUSED_TEXT;
export const ALREADY_ON_TEXT = `I was already on in this channel, so nothing changed. ${INVITE_ME} ${IF_PAUSED_TEXT}`;
export const TURNED_OFF_TEXT =
  "I'm off in this channel now: I won't answer here until an admin runs `/coworker on`. Answers already being written finish.";
export const ALREADY_OFF_TEXT = "I wasn't on in this channel, so nothing changed.";
export const DIRECT_SWITCH_TEXT =
  "I'm always on in a DM with me and in a group DM I'm in, so there's nothing to turn on or off here. I can't join a DM between two people: ask me in our own DM, a group DM or a channel.";

export const FOLLOWUPS_REFUSED_TEXT =
  "Only the coworker's admins can turn follow-ups on or off in a channel.";
export const FOLLOWUPS_USAGE_TEXT =
  "Use `/coworker followups on` or `/coworker followups off` in a channel. When they're on, I look for questions there that nobody has answered and offer once to help. They're off unless an admin turns them on.";
export const FOLLOWUPS_ON_TEXT =
  "Follow-ups are on in this channel. I'll post a message here to say so in the next few minutes, and then read new messages for questions nobody has answered. If this month's spending limit is reached, both wait until there's room again. If I'm not in this channel, invite me first and run this again: I turn follow-ups off where I can't post. If I'm paused here because the channel was made public, an admin also needs to run `/coworker allow`. I never read a channel shared with another workspace this way. " +
  IF_PAUSED_TEXT;
export const FOLLOWUPS_ALREADY_ON_TEXT = `Follow-ups were already on in this channel, so nothing changed. ${IF_PAUSED_TEXT}`;
export const FOLLOWUPS_OFF_TEXT =
  "Follow-ups are off in this channel. I read messages here only when someone mentions me.";
export const FOLLOWUPS_ALREADY_OFF_TEXT =
  "Follow-ups weren't on in this channel, so nothing changed.";
export const FOLLOWUPS_CHANNEL_OFF_TEXT =
  "I'm off in this channel, so follow-ups can't be on. Run `/coworker on` here first.";
export const FOLLOWUPS_DIRECT_TEXT = "Follow-ups work only in channels, not in DMs.";

export const SPEND_EXPORT_QUEUED_TEXT =
  "I'll send you this month's spend as a CSV by DM in a moment. For last month's (UTC), use `/coworker spend csv last`.";
export const SPEND_EXPORT_LAST_QUEUED_TEXT =
  "I'll send you last month's (UTC) spend as a CSV by DM in a moment.";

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
    `This deletes what I keep about <@${subject}> (${subject}): their people-list entry when Slack shows a confirmed email for them (so I stop answering them), their privacy notice record, their sign-ins to custom sources, the writes held for their approval (one they approved that no worker has started yet won't run), the routines they created and the tool calls in the audit log I can link to them, and it blanks their user id on spend rows. Some calls I can link only through run records the daily prune deletes, for example every call when Slack shows no confirmed email for this person; calls I can't link stay until they are \`coworker.auditRetentionDays\` old. It can't be undone. ` +
    `To go ahead, run \`/coworker forget ${subject} confirm\`.`
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The Slack slash command endpoint (NIC-1633): verify, then answer `/coworker spend` with an
 * ephemeral reply, which only the person who typed it sees. A request that fails verification gets
 * 401 and nothing else happens. No model runs. Anything other than `spend`, `spend csv`, `spend csv last`, `pause`,
 * `resume`, `allow`, `on`, `off`, `followups`, `export`, `forget`, `people`, `writes`, `routine`,
 * `connect` or `disconnect` gets the help text.
 *
 * An admin (`coworker.admins`) sees the month's breakdown; anyone else sees only the total against
 * the cap. `spend csv` queues the month's CSV for an admin, and `spend csv last` the one before (NIC-2582), which the export sends by DM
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
 * `connect <source>` replies with a link that connects the person to a custom MCP source, and
 * `disconnect <source>` deletes their grant for it (NIC-1871). Each works only for a person the
 * coworker would answer (`connectingPerson`); anyone else gets the reply a question would.
 *
 * `writes` shows an admin what is off, `writes off` and `writes on` turn every write off and on, and
 * `writes off <source>` and `writes on <source>` one configured source's (NIC-1900). All are refused
 * to anyone else.
 *
 * `people add @person`, `people remove @person` and `people list` change and show who the coworker
 * answers (`peopleCommand`, NIC-2056), for an admin, and are refused to anyone else.
 *
 * `routine add <schedule> | <prompt>` adds a routine in the channel it's run in, `routine list`
 * lists the workspace's routines and `routine delete <number>` deletes one (NIC-1943). `routine
 * webhook <number>` makes a signed webhook that starts one, and `off` after it turns the webhook off
 * (NIC-1973). All are for admins and refused to anyone else. The prompt keeps its letter case.
 *
 * If the report can't be read, the export can't be queued or the switch can't be changed, the
 * error is thrown: the caller answers with a server error, and Slack tells the person
 * the command failed.
 */
export async function handleSlackCommands(
  request: SignedRequest,
  deps: SlackCommandDeps,
): Promise<SlackResponse> {
  if (!signedBySlack(request, deps.signingSecret, deps.now())) {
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
    const match = SLACK_SUBJECT.exec(words[1] ?? "");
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
  if (verb === "people") {
    if (!admin) return ephemeral(PEOPLE_REFUSED_TEXT);
    if (deps.people === undefined) return ephemeral(PEOPLE_UNAVAILABLE_TEXT);
    return ephemeral(await deps.people(words.slice(1), userId));
  }
  if (verb === "routine") {
    if (!admin) return ephemeral(ROUTINE_REFUSED_TEXT);
    if (deps.routines === undefined) return ephemeral(ROUTINES_UNAVAILABLE_TEXT);
    const raw = (form.get("text") ?? "").trim();
    return ephemeral(
      await routineCommand(deps.routines, deps.routineWebhooks, {
        text: raw.slice(raw.search(/\s|$/)),
        workspaceId: form.get("team_id") ?? "",
        channelId: form.get("channel_id") ?? "",
        userId,
        now: deps.now(),
      }),
    );
  }
  if (verb === "writes") {
    if (!admin) return ephemeral(WRITES_REFUSED_TEXT);
    const writes = deps.writes;
    if (writes === undefined) return ephemeral(WRITES_UNAVAILABLE_TEXT);
    const turned = words[1]?.toLowerCase();
    const source = words[2]?.toLowerCase();
    if (words.length === 1) return ephemeral(writesStateText(await writes.switch.state()));
    // `on` also takes a source that left the config while its writes were off (NIC-2169).
    const known =
      source === undefined ||
      writes.sources.includes(source) ||
      (turned === "on" && (await writes.switch.state()).sources.has(source));
    if ((turned !== "off" && turned !== "on") || words.length > 3 || !known) {
      return ephemeral(writesUsageText(writes.sources));
    }
    const changed =
      turned === "off"
        ? await writes.switch.turnOff(userId, source)
        : await writes.switch.turnOn(source);
    if (changed) {
      console.warn(`coworker: an admin turned writes ${turned}`, {
        by: userId,
        source: source ?? "all",
      });
    }
    return ephemeral(
      turned === "off"
        ? writesOffText(changed, source)
        : writesOnText(
            changed,
            source,
            // The switch is already turned, so a failed read mustn't say that the command failed.
            await writes.switch.state().catch(() => undefined),
          ),
    );
  }
  if (verb === "connect" || verb === "disconnect") {
    const connections = deps.connections;
    const source = words[1]?.toLowerCase() ?? "";
    if (
      verb === "disconnect" &&
      words.length === 2 &&
      connections?.sources.includes(source) !== true &&
      (await deps.forgetSignIn(userId, source))
    ) {
      logDisconnect(userId, source);
      return ephemeral(disconnectedText(source, true, false));
    }
    // It names a source that isn't set up, or isn't any more.
    const earlier =
      verb === "disconnect" && words.length === 2 ? ` ${EARLIER_DISCONNECT_TEXT}` : "";
    if (
      verb === "connect" &&
      words.length === 2 &&
      TEAM_SOURCES.includes(source) &&
      connections?.sources.includes(source) !== true
    ) {
      return ephemeral(teamSourceText(source));
    }
    if (connections === undefined || connections.sources.length === 0) {
      return ephemeral(NO_SOURCES_TEXT + earlier);
    }
    if (words.length !== 2 || !connections.sources.includes(source)) {
      return ephemeral(sourceUsageText(verb, connections.sources) + earlier);
    }
    if (verb === "connect") {
      if (connections.withoutTools.has(source)) return ephemeral(withoutToolsText(source));
      const link = await connections.link(userId, source);
      return ephemeral(link.ok ? connectLinkText(source, link.url, LINK_MINUTES) : link.reply);
    }
    const result = await connections.disconnect(userId, source);
    if (result.ok && result.removed) logDisconnect(userId, source);
    return ephemeral(
      result.ok
        ? disconnectedText(source, result.removed, result.revoked)
        : `${result.reply} ${EARLIER_DISCONNECT_TEXT}`,
    );
  }
  if (text === "spend csv last") {
    if (!admin) return ephemeral(SPEND_EXPORT_REFUSED_TEXT);
    await deps.requestSpendExport(userId, "last");
    return ephemeral(SPEND_EXPORT_LAST_QUEUED_TEXT);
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
  if (verb === "followups") {
    if (!admin) return ephemeral(FOLLOWUPS_REFUSED_TEXT);
    const turned = words[1]?.toLowerCase();
    if (words.length !== 2 || (turned !== "on" && turned !== "off")) {
      return ephemeral(FOLLOWUPS_USAGE_TEXT);
    }
    const channelId = form.get("channel_id") ?? "";
    if (channelId === "" || isDirect(channelId, form.get("channel_name") ?? "")) {
      return ephemeral(FOLLOWUPS_DIRECT_TEXT);
    }
    const turnOff = async () =>
      (await deps.followUps.turnOff(channelId)) ? ("off" as const) : ("already-off" as const);
    const outcome = await (turned === "on" ? deps.followUps.turnOn(channelId) : turnOff());
    if (outcome === "on" || outcome === "off") {
      console.warn(`coworker: an admin turned follow-ups ${outcome} in a channel`, {
        channel: channelId,
        by: userId,
      });
    }
    const replies = {
      on: FOLLOWUPS_ON_TEXT,
      "already-on": FOLLOWUPS_ALREADY_ON_TEXT,
      "channel-off": FOLLOWUPS_CHANNEL_OFF_TEXT,
      off: FOLLOWUPS_OFF_TEXT,
      "already-off": FOLLOWUPS_ALREADY_OFF_TEXT,
    };
    return ephemeral(replies[outcome]);
  }
  if (text === "on" || text === "off") {
    if (!admin) return ephemeral(SWITCH_REFUSED_TEXT);
    const channelId = form.get("channel_id") ?? "";
    if (channelId === "" || isDirect(channelId, form.get("channel_name") ?? "")) {
      return ephemeral(DIRECT_SWITCH_TEXT);
    }
    // Follow-ups end with the coworker there, so turning it on again doesn't bring them back.
    if (text === "off") await deps.followUps.turnOff(channelId);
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
 * The reply to `/coworker spend`. Spend counts finished turns at their cost and others at
 * their reservation, as the cap does. With `breakdown`, it adds what unfinished turns hold, the turn
 * count, the average a day, the month-end projection at that average, and the top channels and
 * people.
 *
 * DMs are added up in one line, not listed as channels (NIC-2265).
 *
 * With `final`, the report is of a month that has ended (NIC-1645): it says "final" and leaves out
 * the limit, since `capUsd` is today's and may not be the one that month had (NIC-2430). With
 * `breakdown` it gives the average a day over the whole month, with no projection.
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
    final
      ? `Used ${usd(usedUsd)}.`
      : `Used ${usd(usedUsd)} of the ${usd(capUsd)} monthly limit (${percent}%).`,
  ];
  if (!breakdown) return lines.join("\n");

  const { elapsedDays, daysInMonth } = monthProgress(report.period, report.asOf);
  const turns = `${report.turns} ${report.turns === 1 ? "turn" : "turns"} (each try counts)`;
  if (final) {
    if (report.openUsd > 0)
      lines.push(`${usd(report.openUsd)} of it is held by turns that never recorded their cost.`);
    lines.push(`${turns}, about ${usd(usedUsd / daysInMonth)} a day.`);
  } else {
    const perDayUsd = usedUsd / Math.max(1, elapsedDays);
    const projectedUsd = perDayUsd * daysInMonth;
    if (report.openUsd > 0)
      lines.push(`${usd(report.openUsd)} of it is held by turns that are running or crashed.`);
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
  if (report.dmUsd > 0) lines.push(`*DMs, all together:* ${usd(report.dmUsd)}`);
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
