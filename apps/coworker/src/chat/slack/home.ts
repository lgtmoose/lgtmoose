import type { SlackCall } from "./web.js";

/**
 * The custom sources on a person's App Home (NIC-1887):
 * - `unset`: no custom source is set up, so the page doesn't mention sources (NIC-2459);
 * - `none`: there are custom sources, but connecting isn't set up;
 * - `refused`: the coworker doesn't answer this person, with the reply a question would get
 *   (`connectingPerson`). It takes the place of how to ask, and no source is listed;
 * - `listed`: each custom source, whether this person is signed in to it, and their connect link;
 *   `withoutTools` names those the coworker can't read, whoever signs in (NIC-2458).
 */
export type HomeSources =
  | { readonly kind: "unset" }
  | { readonly kind: "none" }
  | { readonly kind: "refused"; readonly reply: string }
  | {
      readonly kind: "listed";
      readonly sources: readonly HomeSource[];
      readonly withoutTools: readonly string[];
    };

export interface HomeSource {
  readonly name: string;
  /** Whether the person has a sign-in to it that opens (`GrantStore.get`). */
  readonly connected: boolean;
  /** Their connect link (`connectLink`), good for `linkMinutes`. */
  readonly connectUrl: string;
}

export interface HomeContent {
  /** What the coworker keeps and for how long, with the privacy page's link (`privacyNoticeText`). */
  readonly privacyText: string;
  readonly sources: HomeSources;
  /** The text shown for `none` (`NO_SOURCES_TEXT`). */
  readonly noSourcesText: string;
  /** How long a connect link works (`LINK_MINUTES`). */
  readonly linkMinutes: number;
}

/** Escapes the three characters Slack's mrkdwn treats as control characters (`&`, `<`, `>`). */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const HOME_ASK_TEXT = [
  "*How to ask me*",
  "• *In a channel:* mention me in a channel where I'm turned on. Mention me in each reply too, or I won't answer it. An admin turns me on in a channel with `/coworker on`.",
  "• *In a DM:* write to me in the Messages tab above. Reply in the thread there to go on with a question.",
].join("\n");

export const HOME_SOURCES_HEADING = "*Your sign-ins to sources*";

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });

/**
 * The App Home view (NIC-1887), built only from the deployment's settings and the opener's own
 * sign-ins. A source's name is escaped; the other texts are the coworker's own.
 */
export function homeView(content: HomeContent): Record<string, unknown> {
  const sources = content.sources;
  const blocks: Record<string, unknown>[] = [
    section(sources.kind === "refused" ? sources.reply : HOME_ASK_TEXT),
    { type: "divider" },
    section(content.privacyText),
  ];
  if (sources.kind === "none" || sources.kind === "listed") {
    blocks.push({ type: "divider" }, section(HOME_SOURCES_HEADING));
  }
  if (sources.kind === "none") {
    blocks.push(section(content.noSourcesText));
  } else if (sources.kind === "listed") {
    for (const source of sources.sources) {
      const name = escapeMrkdwn(source.name);
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: source.connected
            ? `*${name}*: signed in. When you ask me something, I try to read it as you. If I've told you to connect again, use the button here. To disconnect, run \`/coworker disconnect ${name}\`.`
            : `*${name}*: not connected. I can't read it for you until you connect it.`,
        },
        accessory: {
          type: "button",
          // Plain text: Slack shows it as written.
          text: { type: "plain_text", text: source.connected ? "Connect again" : "Connect" },
          url: source.connectUrl,
          action_id: `connect-${source.name}`,
        },
      });
    }
    for (const source of sources.withoutTools) {
      const name = escapeMrkdwn(source);
      blocks.push(
        section(
          `*${name}*: I can't read it yet, because an admin hasn't allowed any of its tools for me. If you signed in to it before, \`/coworker disconnect ${name}\` removes that.`,
        ),
      );
    }
    if (sources.sources.length > 0) {
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `A connect link works for ${String(content.linkMinutes)} minutes and only for you. Open this tab again for a new one, and to see a change after you connect or disconnect.`,
          },
        ],
      });
    }
  }
  return { type: "home", blocks };
}

/** Publishes `view` as this Slack user's App Home. */
export async function publishHome(
  call: SlackCall,
  userId: string,
  view: Record<string, unknown>,
): Promise<void> {
  await call("views.publish", { user_id: userId, view });
}
