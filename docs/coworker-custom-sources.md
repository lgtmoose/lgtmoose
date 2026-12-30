# The coworker's custom sources

Let the coworker read any MCP server your team uses. Each person signs in to a custom source with their own account, and the coworker reads it as them.

A custom source sits beside GitHub, Linear and Sentry, which the coworker reads with the team's token. There is no team token for a custom source, so the coworker never shows someone more than they could read themselves.

## What the server must support

The coworker connects to a custom source only when its MCP server supports all of these:

- **Streamable HTTP over https.** The source's `url` is its MCP endpoint, such as `https://mcp.example.com/mcp`. On AWS it must be on port 443, the only port the coworker can reach there; `lgtmoose deploy` warns of another.
- **MCP's OAuth sign-in.** The coworker finds the authorization server from the MCP server's protected resource metadata, when it publishes it, and reads that authorization server's OAuth or OpenID Connect metadata. Resource metadata that names another server is refused. The sign-in, token and registration endpoints must all be https, and on AWS on port 443 too.
- **Dynamic client registration.** The coworker registers itself as "LGTMoose coworker" and keeps the registration. It registers again on the next `/coworker connect` after its client secret has expired, or after the source refused the registration as a sign-in finished or was refreshed. People who connected before then connect again once their access runs out. A source that shows the error on its own sign-in page never tells the coworker, so that isn't noticed. It asks only for the scopes the resource lists in `scopes_supported`, and none when it lists none. It reads those scopes and the sign-in address when it registers, and not again: see [Changing a source](#changing-a-source) for when they change.
- **The authorization code flow with PKCE (S256).**
- **Refresh tokens**, if sign-ins should last longer than one access token. Without one, a sign-in ends when its access token expires. The person then counts as not connected, and the coworker tells them to run `/coworker connect` again.
- **Read-only tools, marked so.** The coworker offers a tool only when the server marks it `readOnlyHint: true` and not `destructiveHint: true`, and it is listed in `coworker.allowedTools`. An unmarked tool is treated as a write and never offered, and `coworker.writes` can't list a custom source's tools, because the coworker has no write token for one.
- **Tools the model can take.** With its source's name and the two underscores in front, a tool's name is at most 128 letters, digits, `_` and `-`, so one with a dot can't be used. Neither can a tool whose input schema has `anyOf`, `oneOf` or `allOf` at the top level, one with a top-level argument whose name isn't 1 to 64 letters, digits, `_`, `.` and `-` (such as `$filter` or `page[size]`), or one that doesn't fit MCP's tool schema. The coworker leaves such a tool out and logs its name.
- **Token revocation (optional).** With a `revocation_endpoint` in its OAuth metadata, `/coworker disconnect` ends the sign-in at the source too. The coworker reads it only from the OAuth authorization server metadata, not from OpenID Connect discovery.

A server without OAuth sign-in can't be a custom source.

## Set it up

1. Set up the coworker and its Slack app first: [The coworker's Slack app](coworker-slack-app.md). The chat secret must hold `slack.botToken`, `slack.botUserId`, `slack.clientId` and `slack.clientSecret`.
2. Add the source to `coworker.sources` in `lgtmoose.config.ts`, beside any GitHub, Linear or Sentry source, and list the tools the coworker may call as `<name>__<tool>`:

   ```ts
   import { defineConfig } from "@lgtmoose/config";

   export default defineConfig({
     // ...the rest of your config
     coworker: {
       enabled: true,
       sources: [{ name: "acme", url: "https://mcp.acme.example/mcp", auth: "per-person" }],
       allowedTools: ["acme__list_orders", "acme__get_order"],
     },
   });
   ```

   The name is 2 to 32 lower-case letters. It can't be `github`, `linear`, `sentry` or `chat`. It names the source in Slack (`/coworker connect acme`) and starts its tool names.

3. Run `lgtmoose deploy`.
4. Add the stack's `ConnectRedirectUrl` output to the Slack app's OAuth redirect URLs, on **OAuth & Permissions**. An app created from the current manifest already has it. The source's own redirect URL is the same address with `/connect/callback` in place of `/connect/slack`; the coworker registers it at the source itself.
5. Ask someone on the people list to run `/coworker connect acme`, and then ask the coworker a question only that source can answer.

If the chat endpoint's log says "custom sources are set up, but no one can connect them", the chat secret or the stack is missing what the message names. After adding a value to the secret, [make every function read the new secret](coworker-revoke.md#4-make-every-function-read-the-new-secret), or under docker compose run `docker compose restart chat worker`.

## What each person sees

1. They run `/coworker connect <name>`. Only they see the reply: a link that works for 10 minutes. Someone the coworker wouldn't answer gets the reply a question would get, and no link.
2. The link asks them to sign in with Slack. It goes on only when they sign in as the Slack account that ran the command, so a link passed to someone else connects nothing.
3. The source asks them to sign in and to give the coworker access. They have 10 minutes for this step too.
4. A page says they're connected. From then on, the coworker reads the source as them when they ask it something.

The app's Home tab in Slack lists each custom source and whether the person opening it is signed in to it (a sign-in whose token expired with no refresh token counts as not connected; one the source refuses still shows as signed in, even after the coworker has asked the person to connect again), with a link to connect it that works for 10 minutes. Opening the tab again gives a new link, and shows a change after connecting or disconnecting. With no custom source set up, the tab doesn't mention sources. It reads only that person's own sign-ins; someone the coworker wouldn't answer sees the reply a question would get instead, and no sources. An app created from an older manifest has no Home tab: update the app's manifest ([the Slack app](coworker-slack-app.md)).

When someone asks a question that needs a source they haven't connected, the coworker has none of that source's tools for them. It says so and tells them to run `/coworker connect <name>`. When a source can't be reached, the coworker has none of its tools for that answer either, and is told so it can say it. Nothing falls back to anyone else's sign-in.

A custom source's answers are for the asker alone. When someone else in the thread may not read them, as in a channel with other members or any public channel, the coworker answers by DM and leaves a notice in the thread.

## Disconnecting

`/coworker disconnect <name>` deletes the person's sign-in at once. When the source has a revocation endpoint, the coworker also asks it to end the sign-in, and says whether it did. It doesn't ask when it has registered again since the person signed in, because only the old registration could end that sign-in. Unless the source confirmed it, the reply asks the person to remove the coworker's access in the source's own settings.

Connecting a source again replaces the stored sign-in, but doesn't end the earlier one at the source, because some sources would end the new one with it. A disconnect ends only the latest, so its reply says that an earlier one may still work.

An admin's `/coworker forget @person`, or removing the person from the people list, also deletes their sign-ins, without telling the sources. See [What the coworker keeps](coworker-privacy.md).

When Slack deactivates or deprovisions an account, it tells the coworker with a `user_change` event, and the coworker deletes every sign-in that account connected. It then asks each source that is still set up and publishes a revocation endpoint to revoke the sign-in, as a disconnect does. That is best effort: a source that doesn't answer within its time keeps the sign-in on its side until it expires there, though the coworker holds no copy of it. So does a sign-in a running turn refreshes at that same moment: the source's new tokens are never stored, and never revoked. Someone part-way through connecting at that moment can still finish at the source; the coworker then asks Slack again, and deletes and revokes that sign-in too, unless Slack can't be asked or the database fails at that moment. When a finished sign-in can't be stored, as for someone just taken off the people list, the coworker asks the source to revoke it. A deactivated account is also refused before the coworker reads anything. If the event never arrives, as when the chat endpoint fails past Slack's retries or the app's manifest predates the event, the sign-ins stay stored, unused, until one of the above deletes them.

## What the coworker keeps

- **Each person's sign-in to each source**: their access token, refresh token and expiry, and the Slack account that connected it, in the coworker's database. Each is encrypted with the grant key and bound to the person, the source's name and the source's URL. Only that Slack account can use it: someone who comes back with a new Slack account connects again.
- **The coworker's registration at each source**: its client id, and a client secret if the source gave one, encrypted the same way and bound to the source's name and URL.
- **The grant key**: a secret the stack generates, described "LGTMoose coworker: the key that seals people's sign-ins to custom sources". Of the coworker's functions, only the worker and the chat endpoint read it. Anyone in the AWS account allowed `secretsmanager:GetSecretValue` on it can read it too. No one needs to set or read it.

A sign-in is refreshed shortly before its access token expires. When the source sends a refresh token but doesn't say when the access token expires, the coworker takes it to last one hour. If that refresh then fails, the source's tools are missing from that answer, or the person connects again, even where the old access token would still have worked. When the source refuses the refresh, or the sign-in has no refresh token and has expired, the person counts as not connected until they connect again. A source can revoke a token before it expires, as when the person signs out there. Once the source answers it with 401, the person counts as not connected, and the coworker tells them to run `/coworker connect` again. The request that got the 401 fails, and the source gets no more requests with that token. The grant isn't deleted: connecting again replaces it, and a refreshed token is used too. Each worker remembers the refusal in its memory, for at most 1,000 sign-ins, so another worker, or one that restarted, finds it again with one request to the source. A refused sign-in that has a refresh token isn't refreshed early: the person connects again. Another refusal, such as a 403, is a failed request, and the person still counts as connected.

## Changing a source

- **Pointing a source's `url` at another server** makes everyone connect it again. A sign-in opens only for the URL it was made for, so a token issued by one server is never sent to another. The old sign-ins stay stored, unused, until the person disconnects, connects again or is forgotten. The old server isn't asked to revoke them.
- **When the source changes its scopes or its sign-in address**, connecting again isn't enough: the coworker still asks for what it read when it registered. Add a query that the server ignores to the source's `url`, such as `https://mcp.acme.example/mcp?v=2`, and deploy. The coworker then counts it as another server: it registers again with the source's current settings, and everyone connects again. The earlier sign-ins aren't revoked, so they still work at the source until they expire there, and once you deploy, `/coworker disconnect` can't end them there. If that matters, as when the source dropped a scope, people run `/coworker disconnect` before you deploy, or remove the coworker's access in the source's own settings. Renew the settings the same way, with another number, if the source was partly down when someone first connected it and its sign-in page asked for no access. People who are connected are then told that a tool failed, or that the source couldn't be reached, so look for a missing scope in the source's own logs.
- **Removing a source** from `coworker.sources` stops every read of it at the next deploy. The stored sign-ins stay until each person runs `/coworker disconnect <name>`, which still works for a removed source, or is forgotten. That deletes the sign-in without asking the source to revoke it.
- **A new grant key**, as when the stack is built again, makes every stored sign-in and registration fail to open. The coworker registers again, and each person connects again. Routine webhooks stop working too, until an admin [makes each one a new secret](coworker-routine-webhooks.md). To stop the coworker using every stored sign-in at once, put a new value of 64 random letters and digits in the grant key secret, then make the functions read it: see [Revoking the coworker's credentials](coworker-revoke.md#4-make-every-function-read-the-new-secret). A new key doesn't end the tokens at the sources, and afterwards the coworker can't revoke them itself. If a sign-in may have leaked, each person also removes the coworker's access in the source's own settings.
