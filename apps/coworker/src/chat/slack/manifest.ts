/**
 * The Slack app the coworker needs (NIC-1690), as a manifest for "Create an app from a manifest".
 * Everything it lists is used: a scope, event or URL the code doesn't use doesn't belong here, and
 * `manifest.test.ts` fails when the code names a Slack method as a whole string, such as
 * `"chat.postMessage"`, whose scopes this doesn't grant. One named in a URL or a template literal
 * isn't checked.
 */

/**
 * The bot scopes each Slack Web API method the coworker calls needs. A method that reads a
 * conversation needs the scope for each kind of conversation it reads: public and private
 * channels, DMs and group DMs.
 */
export const SLACK_METHOD_SCOPES: Readonly<Record<string, readonly string[]>> = {
  "auth.test": [],
  "chat.postMessage": ["chat:write"],
  // Tells an asker, alone, that their question waits (NIC-2355).
  "chat.postEphemeral": ["chat:write"],
  "chat.update": ["chat:write"],
  "chat.delete": ["chat:write"],
  // Opens the DM a private reply or an export goes to.
  "conversations.open": ["im:write"],
  "conversations.info": ["channels:read", "groups:read", "im:read", "mpim:read"],
  "conversations.members": ["channels:read", "groups:read", "im:read", "mpim:read"],
  // Reads a channel an admin turned follow-ups on in (NIC-1982). A DM never has them.
  "conversations.history": ["channels:history", "groups:history"],
  "conversations.replies": ["channels:history", "groups:history", "im:history", "mpim:history"],
  // The email is how the coworker matches the asker to a person (`identity/principal.ts`).
  "users.info": ["users:read", "users:read.email"],
  "users.list": ["users:read", "users:read.email"],
  "files.getUploadURLExternal": ["files:write"],
  "files.completeUploadExternal": ["files:write"],
  // Publishes a person's App Home (NIC-1887). The bot token needs no scope for it.
  "views.publish": [],
};

/**
 * The events the coworker reads (`events.ts`), and the scopes each needs: a mention or a DM starts a
 * turn, a `user_change` that marks an account deleted deletes its sign-ins (NIC-1871), and an
 * `app_home_opened` for the Home tab publishes the opener's App Home (NIC-1887), which needs no
 * scope.
 */
export const SLACK_EVENT_SCOPES: Readonly<Record<string, readonly string[]>> = {
  app_home_opened: [],
  app_mention: ["app_mentions:read"],
  "message.im": ["im:history"],
  user_change: ["users:read"],
};

/** The paths Slack and a browser call, relative to the stack's API URL (`coworker-stack.ts`). */
export const SLACK_APP_PATHS = {
  events: "/slack/events",
  interactions: "/slack/interactions",
  commands: "/slack/commands",
  adminCallback: "/admin/callback",
  /** Where Sign in with Slack returns before a person connects a custom source (NIC-1871). */
  connectCallback: "/connect/slack",
} as const;

/**
 * The manifest for an app served at `apiUrl`, the stack's API URL with no trailing slash (the
 * part of its SlackEventsUrl output before `/slack/events`).
 */
export function slackAppManifest(apiUrl: string, name = "Coworker"): Record<string, unknown> {
  const botScopes = new Set<string>(["commands"]);
  for (const scopes of Object.values(SLACK_METHOD_SCOPES)) {
    for (const scope of scopes) botScopes.add(scope);
  }
  for (const scopes of Object.values(SLACK_EVENT_SCOPES)) {
    for (const scope of scopes) botScopes.add(scope);
  }
  return {
    display_information: {
      name,
      description: "Answers questions in Slack with the tools your team allows.",
    },
    features: {
      // A DM needs the Messages tab, and people must be able to write in it. The Home tab shows how
      // to ask, what the coworker keeps, and the person's sign-ins to custom sources (NIC-1887).
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: { display_name: name, always_online: true },
      slash_commands: [
        {
          command: "/coworker",
          url: `${apiUrl}${SLACK_APP_PATHS.commands}`,
          description:
            "Spend, pause and resume, turning the coworker on in a channel, privacy requests, and turning writes off",
          usage_hint:
            "spend | spend csv | pause | resume | on | off | allow | export @person | forget @person | people [add | remove] @person | people list | connect <source> | disconnect <source> | writes [off | on] [source] | followups [on | off] | routine [add | list | delete | webhook]",
          // Escaped, a mention reaches `/coworker export`, `forget` and `people` as `<@U123|name>` (NIC-1698).
          should_escape: true,
        },
      ],
    },
    oauth_config: {
      // The admin page's "Sign in with Slack" (`admin/slack-sign-in.ts`).
      redirect_urls: [
        `${apiUrl}${SLACK_APP_PATHS.adminCallback}`,
        `${apiUrl}${SLACK_APP_PATHS.connectCallback}`,
      ],
      scopes: {
        bot: [...botScopes].sort(),
        user: ["openid"],
      },
    },
    settings: {
      event_subscriptions: {
        request_url: `${apiUrl}${SLACK_APP_PATHS.events}`,
        bot_events: Object.keys(SLACK_EVENT_SCOPES).sort(),
      },
      interactivity: {
        is_enabled: true,
        request_url: `${apiUrl}${SLACK_APP_PATHS.interactions}`,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
