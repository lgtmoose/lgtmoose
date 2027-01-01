# The coworker's Slack app

Create the coworker's Slack app in your workspace from this manifest. It holds every scope, event and request URL the coworker uses, and nothing else.

Turn on the coworker first (`coworker.enabled`) and deploy. The coworker's stack serves this manifest with its own URLs filled in.

## Create the app

1. Open the URL in the stack's `SlackAppManifestUrl` output in a browser. It shows the manifest below, with your stack's API URL in place of `https://API_ID.execute-api.REGION.amazonaws.com`.
2. Copy that JSON.
3. Open [your Slack apps](https://api.slack.com/apps), choose **Create New App**, then **From a manifest**, and pick the workspace. Paste the JSON and create the app.
4. Install the app in that one workspace. An Enterprise Grid org-wide install isn't supported.
5. Put the app's credentials in the chat secret, the secret described "LGTMoose coworker: the chat app's credentials". The stack creates it with a placeholder; replace the whole value with JSON in this shape, with `anthropicApiKey` only when `coworker.model.provider` is `anthropic`, one `sources` entry for each GitHub, Linear or Sentry source in `coworker.sources`, and a `writeSources` entry only for a source whose tools are in `coworker.writes`: the token its approved writes run with. A custom source has no entry; see [The coworker's custom sources](coworker-custom-sources.md). The coworker can use a source only when `coworker.allowedTools` lists at least one of its tools; the deploy warns when it doesn't:

   ```text
   {"slack": {"botToken": "xoxb-…", "botUserId": "U…", "signingSecret": "…", "clientId": "…", "clientSecret": "…"}, "anthropicApiKey": "…", "sources": {"<name>": "…"}, "writeSources": {"<name>": "…"}}
   ```

   The bot token is on **OAuth & Permissions** after the install. The bot user id is the `user_id` that Slack's `auth.test` returns for that token, and starts with `U`; it isn't the app id (`A…`) or the bot id (`B…`). The signing secret, client id and client secret are on **Basic Information**. [Revoking the coworker's credentials](coworker-revoke.md#what-the-coworker-holds) says where each value comes from, and its steps 2 and 3 show how to find the secret and store the file.

   When you later add a GitHub, Linear or Sentry source, or switch the model's provider to `anthropic`, put its token or key in the secret before you deploy. The coworker leaves out a source with no token, and the worker's log names it; with no key for its model, it answers nobody. If you deployed first, add the value, then [make every function read the new secret](coworker-revoke.md#4-make-every-function-read-the-new-secret).

   Until the secret holds this JSON, the routine scheduler fails each minute, so `RoutineErrorAlarm` is raised. The chat endpoint also fails each request that Slack sends it, such as the check in step 6, so `ChatApiServerErrorAlarm` can be raised too. Both clear within about ten minutes after you fill the secret in.

6. Slack checks the events request URL when you create the app, and that check fails until the chat secret holds the signing secret. The chat endpoint reads it again within five minutes; then open **Event Subscriptions**, choose **Retry**, then **Save Changes**.
7. In a channel where people should be able to ask, invite the bot (`/invite @Coworker`), and an admin (`coworker.admins`) runs `/coworker on`. DMs always work. If you set `coworker.alertChannel`, invite the bot there too.
8. An admin adds each person who may ask, themselves included: `/coworker people add @person`. The coworker refuses anyone who isn't on this list, admins too. `/coworker people list` shows who is on it, up to 100, and `/coworker people list <text>` only those whose email contains the text. `/coworker people remove @person` takes someone off. To also delete what the coworker keeps about them, use `/coworker forget @person` instead.

## If commands work but mentions and DMs get no answer

Either the worker is failing, or Slack turned off the app's events after an outage. Slack does that when [more than 95% of deliveries fail within 60 minutes](https://docs.slack.dev/apis/events-api/), for an app that gets at least 1,000 events an hour. A large workspace can send that many, as the app gets an event for each change to anyone's profile. Commands and buttons don't use events, so they still work. Slack emails the app's owner; the coworker can't tell.

1. Read the worker's log: `docker compose logs worker`, or its log group in CloudWatch. If it has errors, or the worker doesn't start, fix that first: it then answers the questions that waited.
2. In [your Slack apps](https://api.slack.com/apps), open the app, choose **Event Subscriptions**, and follow the prompts to turn events on again. If they are on already, they aren't the cause.
3. Mention the coworker to check.

If events were off, people have to ask again what they asked meanwhile. And if someone's Slack account was deactivated meanwhile, their sign-ins to custom sources are still stored, unused. An admin runs `/coworker export` with their user id, which lists those sources, then `/coworker forget` with it, which deletes them and [the rest of what the coworker keeps about the person](coworker-privacy.md#export-and-delete). That doesn't tell the sources: ask each one's admin to end the access.

## If you make the app again

A new app has new credentials and a new bot user, which is in no channel. In a channel the bot isn't in, a routine's next run pauses it for good, and follow-ups are turned off. So keep the coworker paused until the new bot is invited.

1. [Pause the coworker](coworker-revoke.md#1-pause-the-coworker), and wait as that step says, so no running answer is lost.
2. Remove the old app from the workspace, so nobody mixes up the two bots.
3. Create and install the new app, as in steps 1 to 4 above.
4. Invite the new bot to each channel where people ask it, each channel a routine posts to, and `coworker.alertChannel`.
5. Put all the new app's values in the chat secret, `slack.botUserId` too, then [make every function read the new secret](coworker-revoke.md#4-make-every-function-read-the-new-secret). In Slack, retry the events request URL, as in step 6 above.
6. An admin runs `/coworker routine list`, and invites the new bot to every channel it names that the bot isn't in.
7. An admin runs `/coworker resume`.

If the old app is already gone, `/coworker pause` doesn't answer. An admin still signed in to the admin page can pause there. Otherwise, do steps 3 and 4, then store only the new signing secret, with the other values unchanged, and make the chat endpoint read it. Run `/coworker pause`, then go on from step 5.

A routine in a DM or group DM with the old bot can't post any more, and its next run pauses it. The list then shows its whole prompt; with many long ones, it cuts some until you delete others. Add it again in a DM with the new bot, or in a new group DM that has it, set up its webhook again if it had one, then delete the old one.

The people list and the channels the coworker is on in are kept.

## The manifest

```json
{
  "display_information": {
    "name": "Coworker",
    "description": "Answers questions in Slack with the tools your team allows."
  },
  "features": {
    "app_home": {
      "home_tab_enabled": true,
      "messages_tab_enabled": true,
      "messages_tab_read_only_enabled": false
    },
    "bot_user": {
      "display_name": "Coworker",
      "always_online": true
    },
    "slash_commands": [
      {
        "command": "/coworker",
        "url": "https://API_ID.execute-api.REGION.amazonaws.com/slack/commands",
        "description": "Spend, pause and resume, turning the coworker on in a channel, privacy requests, and turning writes off",
        "usage_hint": "spend | spend csv | pause | resume | on | off | allow | export @person | forget @person | people [add | remove] @person | people list | connect <source> | disconnect <source> | writes [off | on] [source] | followups [on | off] | routine [add | list | delete | webhook]",
        "should_escape": true
      }
    ]
  },
  "oauth_config": {
    "redirect_urls": [
      "https://API_ID.execute-api.REGION.amazonaws.com/admin/callback",
      "https://API_ID.execute-api.REGION.amazonaws.com/connect/slack"
    ],
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "channels:read",
        "chat:write",
        "commands",
        "files:write",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "im:write",
        "mpim:history",
        "mpim:read",
        "users:read",
        "users:read.email"
      ],
      "user": ["openid"]
    }
  },
  "settings": {
    "event_subscriptions": {
      "request_url": "https://API_ID.execute-api.REGION.amazonaws.com/slack/events",
      "bot_events": ["app_home_opened", "app_mention", "message.im", "user_change"]
    },
    "interactivity": {
      "is_enabled": true,
      "request_url": "https://API_ID.execute-api.REGION.amazonaws.com/slack/interactions"
    },
    "org_deploy_enabled": false,
    "socket_mode_enabled": false,
    "token_rotation_enabled": false
  }
}
```

## What each part is for

- **`chat:write`**: posting and updating the working message and the reply, and telling someone, alone, that their question waits for others.
- **`channels:history`, `groups:history`, `im:history`, `mpim:history`**: reading the thread a question is in. With the first two, it also reads new messages in a channel where an admin turned on [follow-ups](coworker-privacy.md#follow-ups).
- **`channels:read`, `groups:read`, `im:read`, `mpim:read`**: telling whether a channel is public, private, a DM or shared with another workspace, and who is in it.
- **`users:read`, `users:read.email`**: who is asking, whether they're a guest, and their email, which matches them to a person.
- **The `user_change` event**: when Slack marks an account deactivated, the coworker deletes the sign-ins to custom sources that account connected and asks each source to revoke them ([custom sources](coworker-custom-sources.md)). It also pauses the routines that account created, and expires the writes it asked for that are still held for approval. An app created from an older manifest doesn't get it: update the app's manifest.
- **The Home tab, the `app_home_opened` event and `views.publish`**: when a person opens the app's Home tab, the coworker publishes a page for them alone: how to ask it, what it keeps about them and for how long (the same facts as its privacy notice), and each custom source with whether they're signed in to it and a link to connect it. Someone the coworker doesn't answer sees why instead of how to ask and the sources; to know that, it looks the person up as it would for a question. Otherwise it reads only the deployment's settings and that person's own sign-ins. Neither the event nor `views.publish` needs a scope beyond the bot token. An app created from an older manifest has no Home tab and doesn't get the event: update the app's manifest. If publishing fails, the chat endpoint logs it and Slack keeps showing the Home tab it had.
- **`im:write`, `files:write`**: sending a private reply, a spend CSV, a person's export, or a write's approval card and its result by DM.
- **`app_mentions:read` and the `app_mention` event**: a mention in a channel.
- **The `message.im` event and the Messages tab**: a DM.
- **`commands` and `/coworker`**: spend, pause and resume, turning the coworker and [follow-ups](coworker-privacy.md#follow-ups) on in a channel, an admin's export or forget of what it keeps about a person, and an admin turning writes off. The command works with an older manifest too; only its hint in Slack is older. `should_escape` makes Slack send a mention as the person's user id. An app created from an older manifest has it off: update the app's manifest, or give the person's user id instead of a mention.
- **Interactivity**: the stop button on the working message, a write's Approve and Deny buttons, and the Undo button on its result.
- **The `openid` user scope and the redirect URLs**: signing in with Slack, to the admin page and before a person connects a custom source with `/coworker connect`.

A test checks that this manifest grants the scopes of every Slack method the coworker's code names as a whole string, such as `"chat.postMessage"` (not one named in a URL or a template literal), and that this page shows the same manifest as the code (`apps/coworker/src/chat/slack/manifest.ts`).

## Testing Slack requests

Every pull request that changes the coworker replays recorded Slack requests through its chat endpoint, with a fake Slack API, fake queues and a fake database, so no Slack secret is needed and pull requests from forks run it too. Each case is one file in `apps/coworker/src/testing/slack/replay/`: the requests as Slack sends them, and what the endpoint must do with each (its answer, the turn jobs it queues and the workers it wakes, the Slack methods it calls, and what it writes). The folder's `README.md` describes the format.

To add a case from a real request:

1. Record the request as Slack sends it: the path, the body and any `x-slack-retry-*` headers. Leave out `x-slack-signature` and `x-slack-request-timestamp`: the test signs each request with a test secret and the current time.
2. Replace every token and id with an obvious test value: `T0COWORK` for the workspace, `U0ASKER`, `U0ADMIN` and `U0BOT` for people and the bot, `C0…` and `D0…` for channels, `Ev0…` for event ids, `verification-token-unused` for `token`, and a made-up path in each `response_url`. Remove names, emails and message text that came from a real workspace. No file may hold a Slack token (`xox…`) or a signature; a test checks this.
3. Add the file with the steps and what each must do, and run `npx vitest run src/chat/slack/replay.test.ts` in `apps/coworker`. Whatever a step doesn't list must not happen.
