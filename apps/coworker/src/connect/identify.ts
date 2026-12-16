import { admit } from "../chat/admission.js";
import {
  slackAsker,
  slackHome,
  slackProfile,
  UnsupportedInstallError,
} from "../chat/slack/index.js";
import type { SlackUsers } from "../chat/slack/index.js";
import { resolvePrincipal } from "../identity/index.js";

/** Who runs `/coworker connect` or `/coworker disconnect`, or the reply that refuses them. */
export type Connector =
  { readonly ok: true; readonly personId: string } | { readonly ok: false; readonly reply: string };

const UNSUPPORTED_INSTALL_TEXT =
  "Sorry, I can't connect anyone: my Slack app is installed across a whole Enterprise Grid org, which I don't support. An admin needs to install me in one workspace.";

/**
 * The person a Slack user connects sources for (NIC-1871), by the same rules as asking the
 * coworker a question: a member of the workspace the coworker is installed in, not a guest, with
 * a confirmed email on the coworker's person list (`admit`, `resolvePrincipal`). Anyone else gets
 * the reply a question would get, and no link.
 */
export async function connectingPerson(
  users: SlackUsers,
  personByEmail: (email: string) => Promise<string | undefined>,
  botUserId: string,
  userId: string,
): Promise<Connector> {
  let home;
  try {
    home = await slackHome(users, botUserId);
  } catch (error) {
    if (error instanceof UnsupportedInstallError)
      return { ok: false, reply: UNSUPPORTED_INSTALL_TEXT };
    throw error;
  }
  const asker = await slackAsker(users, userId);
  // No channel is involved: a link goes only to the person who asked for it.
  const admission = admit(home, asker, { shared: false, enabled: true, paused: false });
  if (!admission.admit) return { ok: false, reply: admission.reply };
  const result = await resolvePrincipal(
    { profile: slackProfile(users), personByEmail },
    { platform: "slack", workspaceId: home.workspaceId, userId },
  );
  return result.ok
    ? { ok: true, personId: result.principal.personId }
    : { ok: false, reply: result.reply };
}
