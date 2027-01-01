import { z } from "zod";
import { hostname } from "./hosts.js";

/** A price in US dollars per million tokens. */
const perMTok = z.number().finite().nonnegative();

/**
 * The coworker's model (NIC-1491): one deployment credential, the team's Anthropic API key or
 * Bedrock through the worker's role. The key goes in the coworker's chat secret, never here.
 */
const coworkerModelSchema = z
  .object({
    provider: z
      .enum(["anthropic", "bedrock"])
      .default("anthropic")
      .describe(
        "anthropic: the team's Anthropic API key, from the coworker's chat secret (`anthropicApiKey`); put it there before you deploy a switch to `anthropic`, or nobody gets an answer. On AWS, run `/coworker pause` before you deploy a switch away from `bedrock`, and `/coworker resume` once it has gone through: the deploy takes away the worker's right to call Bedrock before it updates the worker, so a question asked in between could fail. bedrock: Amazon Bedrock in this account and region, through the worker's role; no key. Call the model once yourself first, in an account that hasn't used it: Bedrock enables a model at its first call, which takes AWS Marketplace permissions that the role doesn't have, so the coworker's questions would fail with a 403 (docs/coworker-self-hosting.md, Using Bedrock).",
      ),
    id: z
      .string()
      .regex(/^[\w.:@/-]{1,128}$/, "use a model id, without spaces or quotes")
      .describe(
        "The model id, as the provider names it. On Bedrock, the coworker calls Claude in Amazon Bedrock (the `bedrock-mantle` endpoint), whose ids carry an `anthropic.` prefix. Every request uses adaptive thinking and `effort`, so pick a model that supports both: Claude Haiku 4.5, for one, supports neither, and every question would fail.",
      ),
    effort: z
      .enum(["low", "medium", "high", "xhigh", "max"])
      .default("medium")
      .describe(
        "How hard the model thinks on each request. The model must have the level: `xhigh`, for one, isn't on every model.",
      ),
    maxTokens: z
      .number()
      .int()
      .min(1024)
      .max(128_000)
      .default(16_000)
      .describe("The longest reply one model request may write, thinking included."),
    pricing: z
      .object({
        inputPerMTok: perMTok,
        outputPerMTok: perMTok,
        cacheWritePerMTok: perMTok,
        cacheReadPerMTok: perMTok,
      })
      .strict()
      .describe(
        "What the model costs, in US dollars per million tokens, from the provider's price list. The spend cap counts turns at these prices.",
      ),
  })
  .strict();

const coworkerCapsSchema = z
  .object({
    maxToolCalls: z.number().int().min(0).max(200).default(20),
    maxTokens: z.number().int().min(1000).max(10_000_000).default(400_000),
    maxSeconds: z.number().int().min(10).max(840).default(120),
    maxCostUsd: z.number().finite().positive().default(1),
  })
  .strict()
  .describe(
    "Limits on one turn: tool calls, tokens across its model requests, seconds from its start, and its cost in US dollars. The seconds include reading the thread and listing each source's tools, and a source that doesn't answer can take 30 of them. A turn that reaches one stops and says so.",
  );

const sourceUrl = z
  .string()
  .url()
  .refine((value) => value.startsWith("https://"), "use an https:// URL")
  .describe("The source's MCP endpoint. On AWS it must be on port 443.");

/** The sources the coworker reads with the team's own token, from the chat secret. */
const TEAM_SOURCES = ["github", "linear", "sentry"] as const;

/** Names a custom source can't take: the team sources and the coworker's own chat source. */
const RESERVED_SOURCE_NAMES: readonly string[] = [...TEAM_SOURCES, "chat"];

const teamSourceSchema = z
  .object({
    name: z.enum(TEAM_SOURCES),
    url: sourceUrl,
  })
  .strict();

/**
 * A custom MCP source (NIC-1871): any MCP server the team picks, which each person signs in to
 * with their own account. There is no shared token for one.
 */
const customSourceSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z]{2,32}$/, "use 2 to 32 lower-case letters")
      .refine((name) => !RESERVED_SOURCE_NAMES.includes(name), "that name is taken")
      .describe(
        "The name the team picks. It starts the source's tool names in allowedTools, such as `acme__list_orders`.",
      ),
    url: sourceUrl,
    auth: z
      .literal("per-person")
      .describe(
        "Each person connects their own account with `/coworker connect <name>`, and the coworker reads the source as them. The server must support MCP's OAuth sign-in with dynamic client registration.",
      ),
  })
  .strict();

/** What to write for a source that fits neither form; zod's own text is only "Invalid input". */
const SOURCE_ERROR =
  'use { name: "github", "linear" or "sentry", url }, or { name, url, auth: "per-person" } for another MCP server, whose name is 2 to 32 lower-case letters';

const coworkerSourceSchema = z.union([teamSourceSchema, customSourceSchema], {
  error: SOURCE_ERROR,
});

/** The most bytes `coworker.writes` may take as JSON, of the 4 KB a function's environment holds. */
export const COWORKER_WRITES_MAX_BYTES = 1024;

/** A tool's gateway name, as `allowedTools` and `writes` take it. */
const gatewayToolName = z.string().regex(/^[a-z]+__[\w.-]{1,128}$/, "use `<source>__<tool>`");

const slackUserId = z
  .string()
  .regex(/^[UW][A-Z0-9]{2,}$/, "use a Slack user id, such as U0123456789");

/**
 * Who may propose each write (NIC-1890). The coworker's bot makes the write with a team token
 * (NIC-1892), so it could write where the asker can't: this list is the asker's own right to it.
 */
const coworkerWritesSchema = z
  .object({
    allow: z
      .array(
        z
          .object({
            tool: gatewayToolName.describe(
              "The write tool, as in allowedTools. Only a GitHub, Linear or Sentry tool: a custom source has no write token.",
            ),
            people: z
              .array(slackUserId)
              .min(1)
              .describe("Slack user ids of the people who may ask for it."),
            undo: gatewayToolName
              .optional()
              .describe(
                "The tool that undoes this write, called with the same arguments, such as `github__unstar_repository` for `github__star_repository` (NIC-1909). It must be in the same source, in allowedTools, and in a writes entry for each of this entry's people.",
              ),
          })
          .strict(),
      )
      .default([])
      .describe("The write tools, each with who may ask for it."),
    approvalMinutes: z
      .int()
      .min(5)
      .max(1440)
      .default(60)
      .describe("How long a held write waits for its approval, in minutes."),
    undoMinutes: z
      .int()
      .min(1)
      .max(60)
      .default(10)
      .describe(
        "How long after a write runs its asker may undo it, in minutes, where it names an undo tool.",
      ),
    perPersonPerSourcePerHour: z
      .int()
      .min(1)
      .max(1000)
      .default(30)
      .describe(
        "The most writes the coworker holds for one person and one source in an hour (NIC-1915). Once a person has that many held for a source in the last hour, their new write to it is refused and nothing is held, so a routine or a runaway turn can't flood the source or its asker. Other people's writes to the source go on.",
      ),
  })
  .strict();

/**
 * The coworker (NIC-1490): its own stack, separate from the reviewer's. Off by default; turning
 * it on adds Lgtmoose-Coworker and changes no other stack.
 */
export const coworkerSchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .describe(
        "Deploy the coworker stack (Lgtmoose-Coworker). Create its Slack app from the manifest the stack serves at its SlackAppManifestUrl output, which points the app's events, interactivity and `/coworker` command at the stack. It answers in Slack once its chat secret holds the Slack app's bot token, bot user id and signing secret.",
      ),
    model: coworkerModelSchema
      .optional()
      .describe("The coworker's model. Needed when the coworker is enabled."),
    monthlyCapUsd: z
      .number()
      .finite()
      .positive()
      .default(100)
      .describe(
        "The most the coworker's model calls may cost in a calendar month (UTC), in US dollars. A new turn is refused with a notice when what the month has cost, plus caps.maxCostUsd for it and for each turn still running, would pass this. So keep caps.maxCostUsd well under a tenth of it: otherwise questions can be refused before the 90% alert, and above a quarter before the 75% one.",
      ),
    routineMonthlyCapUsd: z
      .number()
      .finite()
      .positive()
      .optional()
      .describe(
        "What one routine's runs may cost in a calendar month (UTC), in US dollars (NIC-1978). Once its finished runs have cost this much, the routine stops, its creator is told in its channel, and it runs again when the next month starts. A run that starts below the cap can take it over, by up to caps.maxCostUsd, and one that fails or is cut short counts at more than it cost, up to caps.maxCostUsd. People's own questions, replies in a routine's thread included, don't count. Unset, it is a quarter of monthlyCapUsd.",
      ),
    alertChannel: z
      .string()
      .regex(/^[CG][A-Z0-9]{2,}$/, "use a Slack channel id, such as C0123456789")
      .optional()
      .describe(
        "The Slack channel id the coworker posts its spend alerts to, when the month's spend reaches 75% and 90% of monthlyCapUsd (see monthlyCapUsd for when questions are refused first), its weekly spend summary, each Monday at 09:00 UTC, and each time an admin pauses or resumes it. The summary is skipped while a deploy's `restore:` pause holds (docs/coworker-restore.md says when a deploy sets one), and only the skip is logged; one skipped on a month's first Monday doesn't give the month before's final figures, and no later run does (NIC-1847). A person's pause doesn't stop it. The summary names the top channels and people, so pick a channel only admins are in. Invite the coworker's bot to the channel. A channel set or changed in the middle of a month gets no alert for a share the month's spend has already reached, unless monthlyCapUsd changes too; `/coworker spend` shows the spend. Unset, the alerts, the summary (unless skipped) and the pauses are only logged.",
      ),
    admins: z
      .array(slackUserId)
      .default([])
      .describe(
        "Slack user ids of the coworker's admins. `/coworker spend` shows them the month's spend by channel and by person; anyone else sees only the month's total against monthlyCapUsd. `/coworker spend csv` sends an admin the month's turns as a CSV by DM, and `/coworker spend csv last` the month before's, which needs the Slack app's `im:write` and `files:write` scopes. `/coworker pause` stops the coworker starting any new turn, everywhere, until an admin runs `/coworker resume`; only admins may use either. `/coworker writes off` stops every write, and `/coworker writes off <source>` one source's, until an admin runs `/coworker writes on` (with the same source): no new write is held, and an approved one fails and its asker is told, while reads go on. `/coworker writes` shows an admin what is off. The coworker answers in a channel only once an admin runs `/coworker on` there, until one runs `/coworker off`; DMs always work. In a channel the coworker was asked in while it was private and on (outside a global pause) and that was later made public, it stops answering until an admin runs `/coworker allow` there; `/coworker allow` also forgets that the channel was private, so it won't pause when made public, before or after, until the coworker is asked there while it's private and on again. Only admins may sign in to the admin page at the stack's AdminPageUrl output, with Slack, which shows the month's spend and has the same pause switch, and whose Live tab shows the turns queued and running, their tool calls and spend, the pauses and today's totals, without message text, and whose Writes tab lists the writes held in the last week, who asked and decided and how each ended, and whether writes are off, with filters by person and source and a CSV download; it needs the Slack app's `slack.clientId` and `slack.clientSecret` in the chat secret, and AdminRedirectUrl added to the app's OAuth redirect URLs. Taking someone out of this list doesn't stop the routines they added, which run with their creator's own rights: an admin deletes those with `/coworker routine delete`.",
      ),
    auditRetentionDays: z
      .int()
      .min(1)
      .max(36_500)
      .default(90)
      .describe(
        "How long the tool gateway's audit log keeps each tool call, in days: who called which tool and when, never the values. A daily job deletes older rows, and runs whose token has expired. People who already had the privacy notice aren't told when this is raised. See docs/coworker-privacy.md for everything the coworker keeps.",
      ),
    caps: coworkerCapsSchema.default({
      maxToolCalls: 20,
      maxTokens: 400_000,
      maxSeconds: 120,
      maxCostUsd: 1,
    }),
    sources: z
      .array(coworkerSourceSchema)
      .default([])
      .describe(
        "The team's tool sources, each an MCP server. GitHub, Linear and Sentry (`name` alone) are read with the team's token, which goes in the coworker's chat secret, under `sources.<name>`; put it there before you deploy a new source, because the coworker leaves out a source with no token and logs its name. Any other MCP server is a custom source: `name`, 2 to 32 lower-case letters the team picks, `url`, its https MCP endpoint, and `auth: \"per-person\"`. The server must support MCP's OAuth sign-in with dynamic client registration; each person connects their own account with `/coworker connect <name>`, and the coworker never reads it for someone who hasn't. Pointing a custom source's `url` at another server makes everyone connect it again: a sign-in is never sent to a server other than the one it was made for. Connecting needs the Slack app's `slack.clientId`, `slack.clientSecret` and `slack.botUserId` in the chat secret, and the stack's ConnectRedirectUrl added to the app's OAuth redirect URLs.",
      ),
    allowedTools: z
      .array(gatewayToolName)
      .default([])
      .describe(
        "The tools a turn may call, as `<source>__<tool>`, such as `github__issue_read`. The name after `__` is the one the source's MCP server gives the tool; the worker's log names any listed tool the server didn't list for the person asking, or doesn't mark read-only, with the ones it could use. Only read-only tools run, whatever is listed, unless `writes` also lists the tool for the asker.",
      ),
    writes: coworkerWritesSchema
      .default({ allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 })
      .describe(
        "Tools that change something, and who may ask for each (NIC-1890). Each entry in `allow` is `{ tool: \"<source>__<tool>\", people: [Slack user ids] }`; list the tool in `allowedTools` too. Its source must list the tool for the read token (`sources` in the chat secret), or nobody is offered it. Some servers leave write tools out for a read-only token: offering a write there takes a read token that may write too, which every question's reads then use, so weigh that first (docs/coworker-threat-model.md). Only those people are offered it, and a call of theirs is never sent to the source: the coworker holds it as a pending action, for the asker to approve, which expires after `approvalMinutes` (5 to 1440, 60 by default). Once the asker approves, a worker runs it: it checks the rule again as deployed then, sends the call with the source's write token (`writeSources` in the chat secret), and tells the asker by DM whether it ran. The thread it was asked in also gets one line naming the asker and the tool and whether it ran, with no arguments, where the coworker could answer now and everyone who can read it is staff of the workspace, with no other app in the channel, and someone besides the asker can read it (NIC-1896). A source with no write token runs no writes. An entry may name an `undo` tool, of the same source, called with the same arguments: the asker's result DM for a done write then has an Undo button for `undoMinutes` (1 to 60, 10 by default), which runs the undo tool as a new approved write (NIC-1912). At most `perPersonPerSourcePerHour` writes (1 to 1,000, 30 by default) are held for one person and one source in an hour; past that, that person's write to the source is refused until the hour has passed, while others' go on (NIC-1915). The coworker makes the write with its bot account and a team token, which may write where the person can't, so list only people who may make that change themselves. Empty, the default, means writes are off. As JSON, `writes` takes at most 1,024 bytes, since every coworker function gets the whole config in its environment.",
      ),
    linkHosts: z
      .array(hostname)
      .default([])
      .describe(
        "Hosts a reply may link to, such as `github.com`. Other links go out as their label and host, or in a code block as plain text. So does every link in an answer to a question that used a tool or came with a webhook request, whatever the host: text from outside could have planted it.",
      ),
    databaseMaxStorageGiB: z
      .number()
      .int()
      .min(22)
      .max(65536)
      .default(50)
      .describe(
        "The most storage, in GiB, the coworker's database grows to on its own (NIC-1797). It starts at 20 GiB, or a restored snapshot's size. RDS refuses a maximum less than 10% above the database's current storage, so a deploy that sets one fails and rolls back. Before restoring a snapshot of more than 45 GiB, raise this to at least its size times 1.1, rounded up. Storage the database hasn't grown into costs nothing. See docs/coworker-restore.md.",
      ),
    restoreFromSnapshot: z
      .string()
      .regex(
        /^(?!(arn:[^:]*:rds:[^:]*:[^:]*:snapshot:)?[Rr][Dd][Ss]:)/,
        "copy an automated `rds:` backup to a manual snapshot first",
      )
      .regex(
        // The first check refuses an `rds:` name, so this one lets it by, to give one message.
        /^(arn:aws[a-z-]*:rds:[a-z0-9-]+:\d{12}:snapshot:)?([Rr][Dd][Ss]:)?(?!.*--)(?!.*-$)[A-Za-z][A-Za-z0-9-]{0,254}$/,
        "use an RDS DB snapshot's identifier, a letter then letters, digits and single hyphens, not ending in one, or its ARN",
      )
      .optional()
      .describe(
        "Restore the coworker's database from this manual RDS DB snapshot (NIC-1665): its identifier (a letter, then letters, digits and single hyphens, not ending in one) or ARN, never an automated `rds:` backup's, which must be copied first. The next deploy builds a new database from it, pauses it until an admin runs `/coworker resume`, and moves every function to it, then deletes the current one, keeping a final snapshot of it; with the current one's deletion protection on, it is left running outside the stack instead. Keep the key exactly as written, and keep the snapshot it names: changing the text, even its case, restores again, and removing it replaces the database with an empty one, so after a restore the deploy refuses either unless `replaceRestoredDatabase` confirms it. While it is set, or when a rollback goes back to a deploy that had it set, a deploy can pause the coworker the same way: when the migrations step is created (as after the stack was deleted) or the database endpoint it is given changes (as when the database is replaced). A deleted stack or a replaced database is rebuilt from the snapshot, back to the restore time's rows. A rollback onto the earlier, live database leaves it as it is once a deploy has paused it for that snapshot (NIC-1803); one restored before that was recorded can still be paused, rows intact. The record is by the snapshot's name, so never re-create the snapshot under the same name: a database rebuilt from the new one isn't paused. It keeps a pause the database already has. When it pauses the database itself, it posts a line naming the snapshot and `/coworker resume` to `alertChannel`, if set (NIC-1798); a post that fails is only logged. See docs/coworker-restore.md.",
      ),
    replaceRestoredDatabase: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Confirm replacing a database restored from a snapshot (NIC-1730): the text `restoreFromSnapshot` held when the stack's current database was restored, exactly as written. After a restore, a deploy that removes `restoreFromSnapshot` or changes it, even its case, would replace the restored database, losing every row written since; it fails before building a new database unless this names the snapshot being replaced, and always while the stack holds more than one restored database. Only a restored database is guarded (NIC-1776): a deploy that sets `restoreFromSnapshot` replaces a database the stack built empty, first or after a start-over, without asking. Set it only to restore again from another snapshot or to start over empty, and remove it once that deploy has gone through. See docs/coworker-restore.md.",
      ),
  })
  .strict()
  .superRefine((coworker, ctx) => {
    if (coworker.enabled && coworker.model === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["model"],
        message: "set the coworker's model when the coworker is enabled",
      });
    }
    if (coworker.caps.maxCostUsd > coworker.monthlyCapUsd) {
      ctx.addIssue({
        code: "custom",
        path: ["caps", "maxCostUsd"],
        message: "a turn's cost cap must be no more than monthlyCapUsd",
      });
    }
    // Every coworker function gets the whole config in one environment variable, and Lambda
    // allows 4 KB for all of a function's environment, so `writes` takes at most a quarter of it.
    const writesBytes = new TextEncoder().encode(JSON.stringify(coworker.writes)).length;
    if (writesBytes > COWORKER_WRITES_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["writes"],
        message: `writes takes ${String(writesBytes)} bytes as JSON, past ${String(COWORKER_WRITES_MAX_BYTES)}: each coworker function gets the whole config in its environment, which Lambda holds to 4 KB`,
      });
    }
    const writeTools = coworker.writes.allow.map((entry) => entry.tool);
    writeTools.forEach((tool, index) => {
      if (writeTools.indexOf(tool) !== index) {
        ctx.addIssue({
          code: "custom",
          path: ["writes", "allow", index, "tool"],
          message: `duplicate write "${tool}"`,
        });
      } else if (!coworker.allowedTools.includes(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["writes", "allow", index, "tool"],
          message: `list "${tool}" in allowedTools too`,
        });
      } else if (!TEAM_SOURCES.some((source) => tool.startsWith(`${source}__`))) {
        // A write runs with a source's team write token, and a custom source has none (NIC-2057).
        ctx.addIssue({
          code: "custom",
          path: ["writes", "allow", index, "tool"],
          message: `"${tool}" can't be a write: only tools of ${TEAM_SOURCES.join(", ")} can`,
        });
      }
    });
    // An undo runs as a write of its own: the same source's write token, and the rules for its tool.
    const sourceOf = (tool: string) => tool.slice(0, tool.indexOf("__"));
    coworker.writes.allow.forEach((entry, index) => {
      const undo = entry.undo;
      if (undo === undefined) return;
      const path = ["writes", "allow", index, "undo"];
      if (undo === entry.tool) {
        ctx.addIssue({ code: "custom", path, message: "a write can't undo itself" });
        return;
      }
      if (sourceOf(undo) !== sourceOf(entry.tool)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `undo "${undo}" must be a tool of the same source as "${entry.tool}"`,
        });
        return;
      }
      if (!coworker.allowedTools.includes(undo)) {
        ctx.addIssue({ code: "custom", path, message: `list "${undo}" in allowedTools too` });
        return;
      }
      const undoers = coworker.writes.allow.find((other) => other.tool === undo)?.people ?? [];
      const missing = entry.people.filter((person) => !undoers.includes(person));
      if (missing.length > 0) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `list "${undo}" in writes for ${missing.join(", ")} too, who may ask for "${entry.tool}"`,
        });
      }
    });
    const names = coworker.sources.map((source) => source.name);
    names.forEach((name, index) => {
      if (names.indexOf(name) !== index) {
        ctx.addIssue({
          code: "custom",
          path: ["sources", index, "name"],
          message: `duplicate source "${name}"`,
        });
      }
    });
  });

export type CoworkerConfig = z.infer<typeof coworkerSchema>;

/**
 * What leaves a valid config's coworker of little use: no admins, who alone can add people
 * (NIC-2352); a tool in `allowedTools` of a source that isn't configured, and a source with no tool
 * listed there (NIC-2216). Warnings, not errors, so an
 * upgrade doesn't stop an install that runs with one.
 */
export function coworkerWarnings(
  coworker: Pick<CoworkerConfig, "admins" | "sources" | "allowedTools">,
): string[] {
  const names = coworker.sources.map((source) => source.name);
  const sourceOf = (tool: string) => tool.slice(0, tool.indexOf("__"));
  return [
    ...(coworker.admins.length > 0
      ? []
      : [
          "coworker.admins is empty: only an admin can add people, so the coworker answers nobody who isn't on its people list already.",
        ]),
    ...coworker.allowedTools
      .filter((tool) => !names.includes(sourceOf(tool)))
      .map(
        (tool) =>
          `coworker.allowedTools: "${tool}" does nothing: coworker.sources has no "${sourceOf(tool)}".`,
      ),
    ...names
      .filter((name) => !coworker.allowedTools.some((tool) => sourceOf(tool) === name))
      .map(
        (name) =>
          `coworker.sources: the coworker can't use "${name}": coworker.allowedTools lists no "${name}__" tool.`,
      ),
  ];
}
