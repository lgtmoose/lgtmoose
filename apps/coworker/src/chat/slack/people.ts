import type { PersonStore } from "../../identity/index.js";
import { escapeMrkdwn } from "./home.js";
import { SlackApiError } from "./web.js";
import {
  isHome,
  slackHome,
  slackProfile,
  UnsupportedInstallError,
  type SlackUser,
  type SlackUsers,
} from "./users.js";

export const PEOPLE_REFUSED_TEXT =
  "Only the coworker's admins can see or change who is on the people list.";
export const PEOPLE_UNAVAILABLE_TEXT =
  "I can't look people up yet: my chat secret needs the bot token and my bot user id (`U…`).";
export const PEOPLE_USAGE_TEXT =
  "I answer only people on my people list, admins included. Use `/coworker people add @person` to add one, `/coworker people remove @person` to remove one, or `/coworker people list` to see everyone, with part of an email after it to see only those. To remove someone I can't look up in Slack, give the email the list shows instead of a mention. To delete everything I keep about someone, use `/coworker forget @person` instead, which also removes them.";
export const PEOPLE_EMPTY_TEXT =
  "Nobody is on the people list yet, so I don't answer anyone. Add people, yourself included, with `/coworker people add @person`.";
const UNSUPPORTED_INSTALL_TEXT =
  "I can't add anyone: my Slack app is installed across a whole Enterprise Grid org, which I don't support. Install me in one workspace.";

/** The most people `/coworker people list` shows, so the reply fits in one Slack message. */
export const PEOPLE_LIST_MAX = 100;

/** A Slack user mention as a command escapes it (`<@U123|name>`), or a bare user id. */
export const SLACK_SUBJECT = /^(?:<@([UW][A-Z0-9]{2,})(?:\|[^>]*)?>|([UW][A-Z0-9]{2,}))$/;

/** A link Slack made of part of a command's text, such as an email or a domain: target, label. */
const LINK = /<(?:mailto:|https?:\/\/)([^|>]*)(?:\|([^>]*))?>/g;

/** An email as a command sends it: plain, or as the link Slack may make of it. */
const EMAIL = /^(?:<mailto:([^|>]+)(?:\|[^>]*)?>|([^<>\s]+@[^<>\s]+))$/;

export interface PeopleCommandDeps {
  readonly users: SlackUsers;
  readonly store: Pick<PersonStore, "personByEmail" | "add" | "remove" | "list">;
  /** The bot's own user id, which names the workspace the coworker is installed in. */
  readonly botUserId: string;
  /** `coworker.admins`, which the people list doesn't change. */
  readonly admins: ReadonlySet<string>;
}

/**
 * `/coworker people add`, `remove` and `list` (NIC-2056), for an admin: the caller checks that.
 * `list <text>` shows only the emails that contain the text (NIC-2264), and with a mention, whether that person
 * is on the list. `words` is what follows `people`, and the result is the reply.
 *
 * A person is added by the confirmed email Slack shows for them, the one a question's asker is
 * matched by (`resolvePrincipal`), so nobody is added whom the coworker would still refuse: a guest,
 * a deactivated account, or an account from another workspace. An entry can outlive that email, so
 * one can also be removed by the email the list shows.
 */
export async function peopleCommand(
  deps: PeopleCommandDeps,
  words: readonly string[],
  adminId: string,
): Promise<string> {
  const verb = words[0]?.toLowerCase();
  if (verb === "list" && words.length === 1) return listText(await deps.store.list());
  if ((verb !== "add" && verb !== "remove" && verb !== "list") || words.length !== 2) {
    return PEOPLE_USAGE_TEXT;
  }
  const match = SLACK_SUBJECT.exec(words[1] ?? "");
  const subject = match?.[1] ?? match?.[2];
  if (verb === "list") {
    // Not a bare id: an email's part in capitals, such as WILSON, looks like one.
    const mentioned = match?.[1];
    return mentioned === undefined
      ? listText(await deps.store.list(), words[1])
      : isListed(deps, mentioned);
  }
  if (subject !== undefined) {
    return verb === "add" ? add(deps, subject, adminId) : removeUser(deps, subject, adminId);
  }
  const mail = EMAIL.exec(words[1] ?? "");
  // Slack escapes `&` in a command's text.
  const email = (mail?.[1] ?? mail?.[2])?.replaceAll("&amp;", "&");
  if (verb === "add" || email === undefined) return PEOPLE_USAGE_TEXT;
  if (!(await removeEmail(deps, email))) {
    return "Nobody is on the people list under that email, so nothing changed.";
  }
  // Not the email: the log would keep it past the entry.
  console.warn("coworker: an admin removed a person from the people list", {
    by: adminId,
    subject: "an email",
  });
  // The list doesn't say whose Slack account an email is.
  return `${removedText(escapeMrkdwn(email))} If they are in \`coworker.admins\`, ${STILL_ADMIN_TEXT}`;
}

/** The switch isn't read for it: that could fail once the change is made (NIC-2641). */
export const IF_PAUSED_TEXT =
  "If I'm paused everywhere, nothing starts until an admin runs `/coworker resume`.";

async function add(deps: PeopleCommandDeps, subject: string, adminId: string): Promise<string> {
  // A bot id (`B…`) or app id in the secret (NIC-2339), which names no workspace.
  if (!SLACK_SUBJECT.test(deps.botUserId)) return PEOPLE_UNAVAILABLE_TEXT;
  let workspace;
  try {
    workspace = await slackHome(deps.users, deps.botUserId);
  } catch (error) {
    if (error instanceof UnsupportedInstallError) return UNSUPPORTED_INSTALL_TEXT;
    throw error;
  }
  const who = `<@${subject}>`;
  const refused = (reason: string) => `I didn't add ${who}: ${reason}`;
  const user = await readUser(deps.users, subject);
  const profile = user && (await slackProfile(deps.users)({ ...workspace, userId: subject }));
  if (profile === undefined) return refused("they aren't a member of my workspace.");
  if (profile.deactivated) return refused("their Slack account is deactivated.");
  if (user?.isGuest === true) {
    return refused("they are a guest, and I don't answer guests.");
  }
  if (!profile.emailConfirmed || !profile.email) {
    return refused("Slack shows me no confirmed email for them.");
  }
  if ((await deps.store.personByEmail(profile.email)) !== undefined) {
    return `${who} was already on the people list, so nothing changed. ${IF_PAUSED_TEXT}`;
  }
  await deps.store.add({ email: profile.email });
  console.warn("coworker: an admin added a person to the people list", { by: adminId, subject });
  return `Added ${who} to the people list. They can ask me questions now. ${IF_PAUSED_TEXT}`;
}

/** The reply to `list` with a mention: whether that person is on the list (NIC-2641). */
async function isListed(deps: PeopleCommandDeps, subject: string): Promise<string> {
  const email = await homeEmail(deps.users, deps.botUserId, await readUser(deps.users, subject));
  if (email === undefined) {
    return `Slack shows me no confirmed email for <@${subject}> in my workspace, so I can't look them up. Give part of their email instead: \`/coworker people list <text>\`.`;
  }
  return (await deps.store.personByEmail(email)) === undefined
    ? `<@${subject}> isn't on the people list under the email Slack shows for them now.`
    : `<@${subject}> is on the people list, as ${escapeMrkdwn(email)}.`;
}

async function removeUser(
  deps: PeopleCommandDeps,
  subject: string,
  adminId: string,
): Promise<string> {
  const admin = stillAdminText(deps.admins, subject);
  const email = await homeEmail(deps.users, deps.botUserId, await readUser(deps.users, subject));
  if (email === undefined) {
    return `Slack shows me no confirmed email for ${subject} in my workspace, so I can't find their entry. Find it with \`/coworker people list\`, then run \`/coworker people remove <email>\`.${admin}`;
  }
  if (!(await removeEmail(deps, email))) {
    return `<@${subject}> isn't on the people list under the email Slack shows for them now, so nothing changed. If they are listed under another email, run \`/coworker people remove <email>\`.${admin}`;
  }
  console.warn("coworker: an admin removed a person from the people list", {
    by: adminId,
    subject,
  });
  return `${removedText(`<@${subject}>`)}${admin}`;
}

/**
 * The confirmed email of a user in the coworker's own workspace (NIC-2357). Undefined for an account
 * of another workspace, whose email may be the same as that of someone on the people list, and when
 * the coworker's workspace can't be told. Throws when Slack can't be read.
 */
export async function homeEmail(
  users: SlackUsers,
  botUserId: string,
  user: SlackUser | undefined,
): Promise<string | undefined> {
  if (user === undefined || user.isBot || !user.emailConfirmed) return undefined;
  // Missing, or a bot id (`B…`) or app id (NIC-2339), which names no workspace.
  if (!SLACK_SUBJECT.test(botUserId)) return undefined;
  let home;
  try {
    home = await slackHome(users, botUserId);
  } catch (error) {
    // Slack won't show the app the bot user the secret names, however often it's asked.
    const hidden = error instanceof SlackApiError && error.code === "user_not_visible";
    if (error instanceof SlackApiError && !hidden) throw error;
    console.warn("coworker: couldn't tell the coworker's own workspace", {
      error: error instanceof Error ? error.message : typeof error,
    });
    return undefined;
  }
  return isHome(user, home.workspaceId) ? user.email : undefined;
}

/** A Slack user, or undefined when Slack doesn't know them or won't show them to the app. */
async function readUser(users: SlackUsers, userId: string): Promise<SlackUser | undefined> {
  try {
    return await users.get(userId);
  } catch (error) {
    if (error instanceof SlackApiError && error.code === "user_not_visible") return undefined;
    throw error;
  }
}

async function removeEmail(deps: PeopleCommandDeps, email: string): Promise<boolean> {
  const id = await deps.store.personByEmail(email);
  return id !== undefined && (await deps.store.remove(id));
}

/** What a removal leaves an admin able to do (NIC-2437). */
const STILL_ADMIN_TEXT =
  "this leaves their admin rights as they were. To end those, take them out of `coworker.admins` and deploy that.";

/** What a reply about `subject` ends with while they are an admin (NIC-2442), or nothing. */
export function stillAdminText(admins: ReadonlySet<string>, subject: string): string {
  return admins.has(subject) ? ` *They are still one of my admins:* ${STILL_ADMIN_TEXT}` : "";
}

function removedText(who: string): string {
  return `Removed ${who} from the people list. I won't answer them any more, and their sign-ins to custom sources are deleted here, without telling the sources. Unless the email Slack shows for them then is on the list, each routine they added stops for good the next time it's due. To keep one that will stop, have another admin add it again in its channel, and set up its webhook again if it had one. \`/coworker routine list\` shows its whole prompt once it has stopped; with many long ones, it cuts some until you delete others. Next time, to delete everything I keep about someone, use \`/coworker forget @person\` instead: run after a removal, it can miss their older tool calls, which the audit log's retention deletes.`;
}

function listText(everyone: readonly { readonly email: string }[], filter?: string): string {
  if (everyone.length === 0) return PEOPLE_EMPTY_TEXT;
  // Slack escapes `&` in a command's text.
  const part = filter
    ?.replace(LINK, (_link, target: string, label?: string) => label ?? target)
    .replaceAll("&amp;", "&")
    .toLowerCase();
  const people =
    part === undefined
      ? everyone
      : everyone.filter((person) => person.email.toLowerCase().includes(part));
  const which = part === undefined ? "" : ` with ${escapeMrkdwn(part)} in their email`;
  const shown = people.slice(0, PEOPLE_LIST_MAX).map((person) => `• ${escapeMrkdwn(person.email)}`);
  const more = people.length - shown.length;
  return [
    `On the people list${which}: ${String(people.length)}.`,
    ...shown,
    ...(more > 0
      ? [
          `…and ${String(more)} more. To find someone, give part of their email: \`/coworker people list <text>\`.`,
        ]
      : []),
  ].join("\n");
}
