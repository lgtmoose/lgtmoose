import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ADMIN_ROUTES } from "../../admin/handler.js";
import { CHAT_ROUTES } from "../../chat-lambda.js";
import { CONNECT_ROUTES } from "../../connect/handler.js";
import {
  SLACK_APP_PATHS,
  SLACK_EVENT_SCOPES,
  SLACK_METHOD_SCOPES,
  slackAppManifest,
} from "./manifest.js";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const DOC = fileURLToPath(new URL("../../../../../docs/coworker-slack-app.md", import.meta.url));
/** The API URL the docs page shows, for the reader to replace with their stack's. */
const DOC_API_URL = "https://API_ID.execute-api.REGION.amazonaws.com";

/** Slack's Web API method families (https://api.slack.com/methods). */
const FAMILIES = [
  "admin",
  "api",
  "apps",
  "assistant",
  "auth",
  "bookmarks",
  "bots",
  "calls",
  "canvases",
  "chat",
  "conversations",
  "dialog",
  "dnd",
  "emoji",
  "entity",
  "files",
  "functions",
  "lists",
  "migration",
  "oauth",
  "openid",
  "pins",
  "reactions",
  "reminders",
  "rtm",
  "search",
  "stars",
  "team",
  "tooling",
  "usergroups",
  "users",
  "views",
  "workflows",
];

/**
 * Every Slack Web API method that is the whole of a double-quoted string in the coworker's code,
 * outside tests and this module: a call's method, or a `SlackApiError` label. A name in a comment,
 * inside a sentence or inside a URL doesn't count.
 */
function namedMethods(): Set<string> {
  const methods = new Set<string>();
  const pattern = new RegExp(`"((?:${FAMILIES.join("|")})\\.[A-Za-z.]+)"`, "g");
  for (const entry of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name === "manifest.ts") continue;
    const text = readFileSync(join(entry.parentPath, entry.name), "utf8");
    for (const match of text.matchAll(pattern)) methods.add(match[1]!);
  }
  return methods;
}

function botScopes(manifest: Record<string, unknown>): string[] {
  const oauth = manifest.oauth_config as { scopes: { bot: string[] } };
  return oauth.scopes.bot;
}

describe("the Slack app manifest (NIC-1690)", () => {
  it("grants the scopes of every Slack method the code names, and lists no method it doesn't", () => {
    const called = namedMethods();
    // A method the code names that the table doesn't list: add it with its scopes.
    expect([...called].filter((method) => !(method in SLACK_METHOD_SCOPES))).toEqual([]);
    // A method in the table the code no longer names: remove it, and any scope only it needs.
    expect(Object.keys(SLACK_METHOD_SCOPES).filter((method) => !called.has(method))).toEqual([]);
    const granted = new Set(botScopes(slackAppManifest(DOC_API_URL)));
    for (const scopes of Object.values(SLACK_METHOD_SCOPES)) {
      for (const scope of scopes) expect(granted).toContain(scope);
    }
  });

  it("subscribes to the events the coworker reads, with their scopes", () => {
    const manifest = slackAppManifest(DOC_API_URL);
    const settings = manifest.settings as {
      event_subscriptions: { bot_events: string[]; request_url: string };
      interactivity: { request_url: string };
    };
    expect(settings.event_subscriptions.bot_events).toEqual([
      "app_home_opened",
      "app_mention",
      "message.im",
      "user_change",
    ]);
    expect(botScopes(manifest)).toEqual(
      expect.arrayContaining(Object.values(SLACK_EVENT_SCOPES).flat()),
    );
    // `events.ts` turns exactly these into turns: a mention, and a plain message in a DM.
    const events = readFileSync(join(SRC, "chat/slack/events.ts"), "utf8");
    expect(events).toContain('event.type === "app_mention"');
    expect(events).toContain('event.channel_type === "im"');
    expect(events).toContain('z.literal("app_home_opened")');
    expect(settings.event_subscriptions.request_url).toBe(`${DOC_API_URL}/slack/events`);
    expect(settings.interactivity.request_url).toBe(`${DOC_API_URL}/slack/interactions`);
  });

  it("uses the paths the chat endpoint, the admin page and the connect pages serve", () => {
    expect(SLACK_APP_PATHS).toEqual({
      events: CHAT_ROUTES.slackEvents,
      interactions: CHAT_ROUTES.slackInteractions,
      commands: CHAT_ROUTES.slackCommands,
      adminCallback: ADMIN_ROUTES.callback,
      connectCallback: CONNECT_ROUTES.slack,
    });
    expect(slackAppManifest(DOC_API_URL)).toMatchObject({
      oauth_config: {
        redirect_urls: [`${DOC_API_URL}/admin/callback`, `${DOC_API_URL}/connect/slack`],
      },
    });
  });

  it("is the manifest the docs page shows", () => {
    const page = readFileSync(DOC, "utf8");
    const block = /```json\n([\s\S]*?)\n```/.exec(page)?.[1];
    expect(block).toBeDefined();
    expect(JSON.parse(block ?? "")).toEqual(slackAppManifest(DOC_API_URL));
  });
});
