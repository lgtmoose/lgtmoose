import type { Decide, Label, Principal } from "../contracts/index.js";

/** A Slack `chat.postMessage` body for a reply, minus the channel and thread. */
export interface SlackReply {
  /** The fallback for notifications: the reply's text, with every link already filtered. */
  readonly text: string;
  readonly blocks: readonly [
    {
      readonly type: "section";
      readonly text: { readonly type: "mrkdwn"; readonly text: string; readonly verbatim: true };
      /** Slack may fold a section without it behind "See more" (NIC-2227). */
      readonly expand: true;
    },
  ];
  /** Slack fetches a link to build its preview; that fetch would carry the URL out (NIC-1476). */
  readonly unfurl_links: false;
  readonly unfurl_media: false;
}

export interface LinkFilterResult {
  readonly reply: SlackReply;
  /**
   * The host of each link that went out as plain text, in order: `mailto` for an email link and
   * `other` for any other scheme or a URL that doesn't parse.
   */
  readonly removedHosts: readonly string[];
}

/**
 * An explicit Slack link with any scheme: `<url>` or `<url|label>`. Mentions and broadcasts
 * (`<@U1>`, `<#C1>`, `<!here>`) don't start with a scheme, so they don't match.
 */
const SLACK_LINK = /<([a-z][a-z0-9+.-]*:[^<>|\s]*)(?:\|([^<>]*))?>/gi;

/**
 * A `<` that opens none of the tokens a filtered reply may hold (NIC-2152): an http(s) link
 * `SLACK_LINK` matches, so `decide` ran it, a channel, or a mention of one person.
 */
const OTHER_OPEN =
  /<(?!(?:[hH][tT][tT][pP][sS]?:[^<>|\s]*|#[CG][A-Z0-9]+|@[UW][A-Z0-9]+)(?:\|[^<>]*)?>)/g;

/**
 * The start of an http(s) link that `SLACK_LINK` doesn't match for its label, which holds a `<`, such
 * as `<https://example.com/a|Map<string, Order>>`, or isn't closed (NIC-2412).
 */
const UNREAD_LINK = /<(https?:[^<>|\s]*)\|(?![^<>]*>)/gi;

/** How a URL starts that was meant as a link: a scheme and `//`, or an http(s) or mail one. */
const LINK_START = /^(?:[^:]*:\/\/|https?:|mailto:)/i;

/**
 * A Slack special token: `<!here>`, `<!channel>`, `<!everyone>`, `<!subteam^S1|@team>`, and
 * `<!date^1700000000^{date}^https://example.com|fallback>`, whose optional URL makes the date a
 * link.
 */
const SLACK_SPECIAL = /<!([^<>|]*)(?:\|([^<>]*))?>/g;

/**
 * A mention of one person: `<@U1>`, or `<@U1|ana>`. The name may hold a stray `<`, so none hides
 * the mention. Anything else after `<@`, such as an annotation in code, isn't one.
 */
const SLACK_MENTION = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;

const BROADCASTS = new Set(["here", "channel", "everyone"]);

/**
 * Builds a reply that leaks nothing through its links (NIC-1476).
 *
 * - The text goes in a `verbatim` mrkdwn block, so Slack doesn't turn bare URLs or domains into
 *   links: only explicit `<url|label>` links are links.
 * - Each explicit link is kept only if `decide` runs it for the link sink. Otherwise it goes out as
 *   its label and its host, in code style so Slack can't link it. The path is dropped, because a
 *   path or query can carry data.
 * - Text in angle brackets that only looks like a link, such as `<image:tag>`, has no label and no
 *   `//`: it is shown as written, escaped so Slack doesn't read it as one (NIC-2147).
 * - Inside code, any link is shown as written too, escaped, since someone may copy it (NIC-2661).
 * - A link nested in another's label is filtered too: it filters until nothing changes, so no link
 *   is left that `decide` didn't run.
 * - Slack's special tokens go out as plain text: a broadcast (`@here`, `@channel`, `@everyone`)
 *   and a user group in code style, so nobody is notified, and a date as its fallback text, so a
 *   link in it is dropped. Channels (`<#C1>`) stay.
 * - A mention of one person (`<@U1>`) stays, unless the reply carries untrusted text and someone
 *   other than the asker may read it: then it goes out in code style, so an outsider can't have the
 *   coworker notify people (NIC-1981).
 * - Previews are off.
 *
 * `label` is the label for everything the reply carries. `within` is the sink the reply itself
 * goes to; the caller decides that sink separately. Slack refuses a section longer than 3,000
 * characters, so the caller splits a longer reply into several messages first. The caller also
 * runs `escapeOtherTokens` on the text once every label's pass is done.
 */
export function buildReply(
  text: string,
  label: Label,
  principal: Principal,
  within: "thread-reply" | "dm",
  decide: Decide,
  /** Whether only the asker can read the reply, so a mention in it notifies no one else. */
  askerOnly = within === "dm",
): LinkFilterResult {
  const removedHosts: string[] = [];
  const keepMentions = label.trusted || askerOnly;
  const filterOnce = (input: string): string =>
    input
      .replace(
        SLACK_SPECIAL,
        (match, body: string, linkLabel: string | undefined, at: number, whole: string) =>
          special(body, linkLabel, removedHosts, inCode(match, at, whole)),
      )
      .replace(SLACK_MENTION, (match, id: string, name: string | undefined) => {
        if (keepMentions) return match;
        // Without the address of a link nested in it, which would show as text.
        const words = name?.replace(/https?:[^<>|\s]*/gi, "").trim();
        return `\`@${(words || id).replace(/[`<]/g, "")}\``;
      })
      .replace(
        SLACK_LINK,
        (match, url: string, linkLabel: string | undefined, at: number, whole) => {
          // Any link in code: someone may copy it, and it is as harmless as a bare address (NIC-2661).
          if (inCode(match, at, whole as string)) return escaped(url, linkLabel);
          const host = hostOf(url);
          if (
            host !== undefined &&
            decide({ kind: "link", host, within }, label, principal).outcome === "run"
          ) {
            return match;
          }
          // Code such as `<image:tag>` or `<std::string>` (NIC-2147). Escaped, it can't be a link.
          if (linkLabel === undefined && !LINK_START.test(url)) return `&lt;${url}&gt;`;
          const words = linkLabel?.trim() ? `${linkLabel.trim()} ` : "";
          const other = url.toLowerCase().startsWith("mailto:") ? "mailto" : "other";
          removedHosts.push(host ?? other);
          return `${words}${removed(host)}`;
        },
      );
  // A removed link's or token's text holds no `<` or `>`, so removing one nested in another's
  // label can complete the outer one, after its pass has matched. Filter again until nothing
  // changes: each pass that changes the text removes a `<`, so this ends.
  let filtered = filterOnce(text);
  for (let previous = text; filtered !== previous;) {
    previous = filtered;
    filtered = filterOnce(filtered);
  }
  return {
    reply: {
      text: filtered,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: filtered, verbatim: true }, expand: true },
      ],
      unfurl_links: false,
      unfurl_media: false,
    },
    removedHosts,
  };
}

/**
 * The filtered text with every other `<` escaped, so Slack shows it as written and never reads a
 * token the filter didn't match, such as a link with a space in its URL (NIC-2152). For text that
 * has passed `buildReply` for every label: escaping sooner would hide a link from a later pass.
 * An http(s) link whose label holds a `<` loses its address, which can carry data, as a removed link
 * does, and keeps its label.
 */
export function escapeOtherTokens(filtered: string): string {
  return filtered
    .replace(UNREAD_LINK, (_match, url: string) => `${removed(hostOf(url))} `)
    .replace(OTHER_OPEN, "&lt;");
}

/**
 * The plain text for a special token, which notifies no one and links nowhere. A date's link is
 * dropped and its host recorded in `removedHosts`. A token Slack doesn't define, such as
 * `<!DOCTYPE html>` in a code answer, is shown as written, escaped so Slack doesn't read it. So is a
 * broadcast or user group inside code, where someone may copy it (NIC-2649).
 */
function special(
  body: string,
  label: string | undefined,
  removedHosts: string[],
  code: boolean,
): string {
  const parts = body.split("^");
  const name = (parts[0] ?? "").trim().toLowerCase();
  const words = label?.trim() ?? "";
  if (!code && BROADCASTS.has(name)) return `\`@${name}\``;
  if (!code && name === "subteam") return `\`${words === "" ? "@group" : words}\``;
  if (name === "date") {
    const link = parts[3]?.trim();
    if (link !== undefined && link !== "") removedHosts.push(hostOf(link) ?? "other");
    return words === "" ? "(date)" : words;
  }
  return escaped(`!${body}`, label);
}

/** A token as written, which Slack then doesn't read as one. */
function escaped(body: string, label: string | undefined): string {
  return `&lt;${body}${label === undefined ? "" : `|${label}`}&gt;`;
}

/** Whether the match lies in a code block, or in a code span of its line. Either must be closed. */
function inCode(match: string, at: number, whole: string): boolean {
  const blocks = whole.slice(0, at).split("```");
  const line = (blocks.at(-1) ?? "").split("\n").at(-1) ?? "";
  const after = whole.slice(at + match.length);
  if (blocks.length % 2 === 0) return after.includes("```");
  return line.split("`").length % 2 === 0 && /^[^\n]*`/.test(after);
}

/** What stands for a removed link: its host, when it has one, and never its path. */
function removed(host: string | undefined): string {
  return host === undefined ? "(link removed)" : `(link to \`${host}\` removed)`;
}

/** The host of an http(s) URL; undefined for any other scheme or a URL that doesn't parse. */
function hostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.hostname
      : undefined;
  } catch {
    return undefined;
  }
}
