import { coworkerSchema } from "@lgtmoose/config";
import type { SQSEvent } from "aws-lambda";
import { z } from "zod";

import {
  createSlackCall,
  createSlackUpload,
  createSlackUsers,
  escapeMrkdwn,
  homeEmail,
  sendFileByDm,
  SlackApiError,
  type SlackCall,
  type SlackUpload,
  type SlackUser,
  stillAdminText,
} from "./chat/slack/index.js";
import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import { createSpendBudget, spendCsv } from "./model/index.js";
import {
  createPersonData,
  type ForgetResult,
  type PersonData,
  type PersonRecord,
} from "./privacy/index.js";

const SlackUserId = z.string().regex(/^[UW][A-Z0-9]{2,}$/);

/**
 * What the chat endpoint queues: `/coworker spend csv` or `spend csv last`, with who asked (NIC-1635); or
 * `/coworker export` and `/coworker forget` (NIC-1698), with the admin who asked and the person
 * (`subject`). A request with no `kind` is a spend export, as queued before NIC-1698.
 */
export const SpendExportRequestSchema = z
  .object({
    kind: z.literal("spend").optional(),
    userId: SlackUserId,
    /**
     * The UTC month asked for, as `YYYY-MM` (NIC-1931), so a run retried after the month ends
     * still sends it. A request queued before NIC-1931 has none and reads the month it runs in.
     */
    period: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
  })
  .strict();
export const PersonRequestSchema = z
  .object({
    kind: z.enum(["person-export", "person-forget"]),
    userId: SlackUserId,
    subject: SlackUserId,
  })
  .strict();
export const ExportRequestSchema = z.union([SpendExportRequestSchema, PersonRequestSchema]);

/** `/coworker spend csv`'s request. */
export type SpendExportRequest = z.infer<typeof SpendExportRequestSchema>;
/** `/coworker export` and `/coworker forget`'s request (NIC-1698). */
export type PersonRequest = z.infer<typeof PersonRequestSchema>;
export type ExportRequest = SpendExportRequest | PersonRequest;

/**
 * The part of the chat secret the export reads: the bot token it sends with, and the bot's own user
 * id, which names the coworker's workspace. Without that id it checks no people-list entry.
 */
const ExportSecretSchema = z.object({
  slack: z.object({ botToken: z.string().min(1), botUserId: z.string().catch("") }),
});

/**
 * How long one of its statements may run. An export or forget of a person scans the audit log and
 * the spend table, which can outlast the default limit once they are large (NIC-2441).
 */
export const EXPORT_QUERY_TIMEOUT_MS = 60_000;

export interface ExportDeps extends DeployedDeps {
  slackCall(token: string): SlackCall;
  upload: SlackUpload;
}

/** Can arrive up to an hour late, as `forgetFailedText` can, so it names the month. */
export function spendExportFailedText(period: string | undefined): string {
  return `I couldn't send the spend CSV you asked for, for ${period ?? "the current month"}. Unless you have asked for it again since, run the same command again in a minute.`;
}

/**
 * Sent when an export names a user id Slack doesn't know (NIC-1698): nothing is read. A forget of
 * such an id still runs (NIC-1741).
 */
export function unknownPersonText(subject: string): string {
  return `Slack doesn't know the user id ${subject}, so I didn't export anything. Check the id and try again.`;
}

/**
 * Sent when an export names a user id Slack won't show the app (`user_not_visible`, NIC-1805):
 * nothing is read, and a retry fails the same way. A forget of such an id still runs (NIC-1762).
 */
export function notVisiblePersonText(subject: string): string {
  return `Slack won't show me the user ${subject}, as it may for a Slack Connect user whose organization disconnected, so I didn't export anything. Trying again won't help while Slack hides them.`;
}

/** Can arrive up to an hour late, as `forgetFailedText` can, so it names the person. */
export function personExportFailedText(subject: string): string {
  return `I couldn't send you what I keep about <@${subject}> (${subject}). Unless you have run \`/coworker export\` for them again since, run it again in a minute.`;
}

/**
 * It may have worked: the answer to a delete that the database did can be lost (NIC-2387). It can
 * arrive up to an hour late, so it names the person, by id too as Slack may not show them.
 */
export function forgetFailedText(subject: string): string {
  return `I couldn't confirm that I forgot <@${subject}> (${subject}). Unless you have run \`/coworker forget\` for them again or added them back since, run it again in a minute: that's safe, even if this one worked.`;
}

/** Sent when a later run finds that the person was added again, so it deletes nothing (NIC-2620). */
export function addedSinceText(subject: string): string {
  return `I didn't run your earlier \`/coworker forget\` of <@${subject}> (${subject}) again: they were added to the people list after you asked for it. To forget them now, run the command again.`;
}

export type ExportOutcome = "sent" | "refused" | "invalid" | "failed";

/**
 * The spend CSV export (NIC-1635) and a person's export and forget (NIC-1698), fed by the export
 * queue. For each request it checks that whoever asked is in `coworker.admins` (the chat endpoint
 * checked too). A spend export reads this month's turns (`SpendBudget.turns`) and sends them as a
 * CSV by DM (`sendFileByDm`). A person's export reads what the coworker keeps about them
 * (`PersonData.collect`) and sends it to the admin as JSON by DM; a forget deletes it
 * (`PersonData.forget`) and tells the admin what changed. Both find the person's people-list entry
 * by the confirmed email Slack shows for them now, as the identity check does, and only for an
 * account in the coworker's own workspace (`homeEmail`, NIC-2357). A forget of a user
 * id Slack doesn't know (`user_not_found`) or of a user it won't show the app (`user_not_visible`,
 * NIC-1762, NIC-1805) still deletes the rows kept under the user id, and leaves the people list to
 * the admin (NIC-1741). Each is logged with
 * the admin's and the person's ids and the counts, never the data.
 *
 * A request that fails isn't sent again by the queue: the failure is logged and,
 * when it can, the person gets a DM saying so and can ask again. Only a forget whose DM fails too
 * throws, so the queue sends it again (NIC-2620). A run that passes the function's
 * time limit (a database or Slack call that hangs) sends no notice; the queue sends the request
 * again once it is visible, until the queue's retention ends. A request that isn't valid JSON
 * with a Slack user id is logged and dropped. Settings that are missing or invalid do throw, and
 * the queue retries the message until it expires.
 */
export function createExportHandler(deps: ExportDeps) {
  return async (event: SQSEvent): Promise<ExportOutcome[]> => {
    const env = deps.env;
    const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
    const database = env.COWORKER_DATABASE_NAME;
    const chatArn = env.COWORKER_CHAT_SECRET_ARN;
    const configJson = env.COWORKER_CONFIG;
    if (!databaseArn || !database || !chatArn || !configJson) {
      throw new Error(
        "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN and COWORKER_CONFIG must be set",
      );
    }
    const config = coworkerSchema.parse(JSON.parse(configJson));
    const admins = new Set(config.admins);
    const slack = readSlack(await readRequiredSecret(deps, chatArn, "chat secret"));
    const call = deps.slackCall(slack.botToken);
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
      { queryMs: EXPORT_QUERY_TIMEOUT_MS },
    );
    const budget = createSpendBudget(pool, { capUsd: config.monthlyCapUsd });
    const people = createPersonData(pool);
    const outcomes: ExportOutcome[] = [];
    try {
      for (const record of event.Records) {
        const request = readRequest(record.body);
        if (request === undefined) {
          console.error("coworker: dropped an export request that isn't valid");
          outcomes.push("invalid");
          continue;
        }
        if (!admins.has(request.userId)) {
          console.warn("coworker: refused an export request for someone not in coworker.admins", {
            userId: request.userId,
          });
          outcomes.push("refused");
          continue;
        }
        // Only on a later run, when an admin may have added the person again since they asked.
        const askedAt =
          Number(record.attributes?.ApproximateReceiveCount ?? 1) > 1
            ? new Date(Number(record.attributes.SentTimestamp))
            : undefined;
        // A file that timed out may still arrive, so sending one to a slow Slack on each run could
        // repeat it. A failure here ends the run, and the queue sends the request again.
        if (askedAt !== undefined && request.kind !== "person-forget") await call("auth.test", {});
        if (request.kind === "person-export" || request.kind === "person-forget") {
          outcomes.push(
            await personJob(call, slack.botUserId, deps.upload, people, admins, request, askedAt),
          );
          continue;
        }
        const period = "period" in request ? request.period : undefined;
        try {
          const { period: month, turns } = await budget.turns(period);
          await sendFileByDm(call, deps.upload, {
            userId: request.userId,
            filename: `coworker-spend-${month}.csv`,
            title: `Coworker spend, ${month}`,
            content: spendCsv(turns),
            comment: `Coworker spend for ${month}: ${turns.length} ${turns.length === 1 ? "turn" : "turns"}, one a row.`,
          });
          console.log("coworker: sent a spend export", {
            userId: request.userId,
            turns: turns.length,
          });
          outcomes.push("sent");
        } catch (error) {
          console.error("coworker: couldn't send a spend export", errorText(error));
          outcomes.push(
            await tellFailed(
              call,
              request.userId,
              spendExportFailedText(period),
              askedAt !== undefined,
              error,
            ),
          );
        }
      }
    } finally {
      await pool.end();
    }
    return outcomes;
  };
}

/**
 * Runs `/coworker export` or `/coworker forget` for one person (NIC-1698). A failure
 * is logged, and the admin is told. Throws only when it failed and the admin couldn't be told
 * (`tellFailed`), so that the queue runs it again. A later run has `askedAt`, and deletes nothing when the
 * person was added again after it (NIC-2620). A forget runs in one transaction, so a failure
 * before it commits changes nothing; a failed summary after it is only logged.
 */
async function personJob(
  call: SlackCall,
  botUserId: string,
  upload: SlackUpload,
  people: PersonData,
  admins: ReadonlySet<string>,
  request: PersonRequest,
  askedAt: Date | undefined,
): Promise<ExportOutcome> {
  const forget = request.kind === "person-forget";
  const again = askedAt !== undefined;
  // Why an export read nothing.
  const nothingExported = (text: string) => tellFailed(call, request.userId, text, again);
  try {
    let user: SlackUser | undefined;
    let notVisible = false;
    const users = createSlackUsers(call, { maxAgeMs: 0 });
    try {
      user = await users.get(request.subject);
    } catch (error) {
      // Slack documents `user_not_visible` for a user it won't show this app, as it may for a
      // Slack Connect user whose organization disconnected (NIC-1762). A forget goes on by the id
      // alone; an export reads nothing and says why, as a retry fails the same way (NIC-1805).
      notVisible = error instanceof SlackApiError && error.code === "user_not_visible";
      if (!notVisible) throw error;
      if (!forget) {
        console.warn("coworker: an admin named a user id Slack won't show", {
          by: request.userId,
          subject: request.subject,
        });
        return await nothingExported(notVisiblePersonText(request.subject));
      }
    }
    // A forget goes on for a user id Slack doesn't return (NIC-1741): the account may have been
    // removed (a deactivated one is still returned), or the id mistyped, and the admin has
    // confirmed. When nothing matched, the summary asks them to check the id (not for a user Slack
    // won't show, whose id Slack knows).
    if (user === undefined && !forget) {
      // A mistyped id: don't send an empty export for someone who isn't there.
      console.warn("coworker: an admin named a user id Slack doesn't know", {
        by: request.userId,
        subject: request.subject,
      });
      return await nothingExported(unknownPersonText(request.subject));
    }
    // As the identity check reads it: an unconfirmed email, or that of an account of another
    // workspace, could name someone else's entry.
    const email = await homeEmail(users, botUserId, user);
    if (forget) {
      // Before the line below, from which a forget is run again after a restore.
      if (askedAt !== undefined && (await people.addedSince(email, askedAt))) {
        throw new AddedSinceError("the person was added again after the forget was asked for");
      }
      let lookup: ForgetLookup = "email";
      if (notVisible) lookup = "not-visible";
      else if (user === undefined) lookup = "unknown";
      else if (user.isBot || !user.emailConfirmed || user.email === undefined) lookup = "no-email";
      else if (email === undefined) lookup = "outside";
      // `lookup` says whether the people list was checked, for whoever replays forgets after a
      // restore from these lines. This one is all there is of a forget whose end is lost (NIC-2387).
      console.warn("coworker: forgetting a person for an admin", {
        by: request.userId,
        subject: request.subject,
        lookup,
      });
      const result = await people.forget(request.subject, email);
      console.warn("coworker: an admin forgot a person", {
        by: request.userId,
        subject: request.subject,
        lookup,
        ...result,
        // Not the emails: the log would keep them.
        otherEntries: result.otherEntries.length,
      });
      // The forget has committed: a failed summary must not reach the "couldn't confirm" notice.
      try {
        await call("chat.postMessage", {
          channel: request.userId,
          text: `${forgetText(request.subject, result, lookup)}${stillAdminText(admins, request.subject)}`,
        });
      } catch (error) {
        console.error(
          "coworker: forgot a person but couldn't send the admin the summary",
          errorText(error),
        );
        return "failed";
      }
    } else {
      const record = await people.collect(request.subject, email);
      await sendFileByDm(call, upload, {
        userId: request.userId,
        filename: `coworker-person-${request.subject}.json`,
        title: `What the coworker keeps about ${request.subject}`,
        content: `${JSON.stringify(record, null, 2)}\n`,
        comment: `What I keep about <@${request.subject}>, as JSON. ${exportCaveat(record)}`,
      });
      console.warn("coworker: an admin exported a person's data", {
        by: request.userId,
        subject: request.subject,
        person: record.person !== null,
        toolCalls: record.toolCalls.length,
        spendRows: record.spend.length,
      });
    }
    return "sent";
  } catch (error) {
    // The admin would ask again for what fails the same way each time (NIC-1841).
    if (error instanceof UntoldError) throw error;
    console.error(
      `coworker: couldn't ${forget ? "forget" : "export"} a person's data`,
      errorText(error),
    );
    let text = personExportFailedText(request.subject);
    if (error instanceof AddedSinceError) text = addedSinceText(request.subject);
    else if (forget) text = forgetFailedText(request.subject);
    return await tellFailed(call, request.userId, text, again, error);
  }
}

/** Why a later run of a forget deletes nothing (NIC-2620). */
class AddedSinceError extends Error {}

/** A request failed and its admin couldn't be told. */
class UntoldError extends Error {}

/**
 * Tells the admin that their request failed, or why. Throws `UntoldError` when that fails, so the
 * queue sends the request again (`again`; NIC-2620, NIC-2629). A later run first checks that Slack answers: a post that
 * times out may still arrive, so posting to a slow Slack on each run could repeat the DM.
 */
async function tellFailed(
  call: SlackCall,
  userId: string,
  text: string,
  again: boolean,
  why?: unknown,
): Promise<ExportOutcome> {
  try {
    if (again) await call("auth.test", {});
    await call("chat.postMessage", { channel: userId, text });
  } catch (error) {
    console.error("coworker: couldn't tell the admin it failed", errorText(error));
    // Slack may have taken the file though the request failed. Once more is enough: it could take
    // each run's file, and answer none in time.
    const sent = why instanceof SlackApiError && why.method === "files.completeUploadExternal";
    if (again && sent && ["timeout", "network", "invalid_response"].includes(why.code)) {
      return "failed";
    }
    throw new UntoldError("couldn't tell an admin that their request failed");
  }
  return "failed";
}

/** What an export may lack, as people-list entries are found by today's email (NIC-2263). */
export function exportCaveat(
  record: Pick<PersonRecord, "person" | "otherEntries" | "otherAccounts">,
): string {
  const accounts =
    record.otherAccounts.length === 0
      ? ""
      : " The accounts in `otherAccounts` used their people-list entry too, so some tool calls here may be those accounts', and any sign-ins and held writes of those accounts are left out: export them on their own if they are the same person's.";
  return `${entryCaveat(record)}${accounts}`;
}

function entryCaveat(record: Pick<PersonRecord, "person" | "otherEntries">): string {
  if (record.otherEntries.length > 0) {
    return "Their Slack account also used the people-list entries in `otherEntries`, which may be a colleague's now. Tool calls under those may be missing.";
  }
  return record.person === null
    ? "I couldn't find a people-list entry for them by a confirmed email, so theirs, and tool calls under it, may be missing."
    : "If their email changed, tool calls under their earlier entry may be missing.";
}

/**
 * How a forget found the person in Slack: by a confirmed `email`, with `no-email` (Slack showed
 * none confirmed), as an account that isn't in the coworker's workspace, or that it couldn't tell is
 * (`outside`, NIC-2357), or not at all, because Slack doesn't know the user id (`unknown`, NIC-1741) or
 * won't show the user to the app (`not-visible`, NIC-1805). Only `email` checks the people list.
 */
export type ForgetLookup = "email" | "no-email" | "outside" | "unknown" | "not-visible";

/**
 * What the admin is told after `/coworker forget` (NIC-1698). For a user id Slack doesn't know
 * that matched nothing, it says nothing was kept under the id, rather than that it forgot them. A
 * user Slack won't show (`not-visible`, NIC-1805) is also named by id, with its own wording: it
 * says Slack won't show them, and never asks the admin to check the id.
 */
export function forgetText(
  subject: string,
  result: ForgetResult,
  lookup: ForgetLookup = "email",
): string {
  const plural = (n: number, one: string) => `${String(n)} ${n === 1 ? one : `${one}s`}`;
  // Slack returned no user for the id: it doesn't know it, or won't show it to the app.
  const byIdAlone = lookup === "unknown" || lookup === "not-visible";
  let peopleLine =
    "• Slack shows no confirmed email for them, so I couldn't check the people list, and could find tool calls under their entry, or an earlier one, only through run records the daily prune hasn't deleted yet: if they have an entry, remove it with `/coworker people remove <email>`, and the audit log's retention (`coworker.auditRetentionDays`) deletes any calls left under either;";
  if (result.personRemoved) {
    peopleLine =
      "• removed them from the people list, so I won't answer them until an admin adds them again;";
  } else if (lookup === "not-visible") {
    peopleLine =
      "• Slack won't show me this user, so I couldn't check the people list, or tool calls under their entry from before the last daily prune of run records: if they have an entry, remove it with `/coworker people remove <email>`, and the audit log's retention deletes those calls;";
  } else if (lookup === "unknown") {
    peopleLine =
      "• Slack doesn't know this user id, so I couldn't check the people list, or tool calls under their entry from before the last daily prune of run records: if they have an entry, remove it with `/coworker people remove <email>`, and the audit log's retention deletes those calls;";
  } else if (lookup === "outside") {
    peopleLine =
      "• I couldn't confirm that this account is in my workspace, so I didn't look for their email on the people list, or for tool calls under their entry from before the last daily prune of run records: if they have an entry, remove it with `/coworker people remove <email>`, and the audit log's retention deletes those calls;";
  } else if (lookup === "email") {
    peopleLine =
      "• there's no people-list entry under the email Slack shows for them now: if they have one under another email, remove it with `/coworker people remove <email>`, and the audit log's retention deletes any tool calls left under it;";
  }
  // It is left, not removed: a colleague may have the email now, and only the admin can tell.
  let otherLine: string | undefined;
  if (result.otherEntries.length > 0) {
    otherLine = `• their Slack account also used the people list under ${result.otherEntries.map(escapeMrkdwn).join(", ")}, which I left: unless someone else has that email now, remove it with \`/coworker people remove <email>\`. The audit log's retention deletes any tool calls left under it;`;
  } else if (result.personRemoved) {
    otherLine =
      "• if their email changed, an entry under an earlier one may still be there: check `/coworker people list`;";
  }
  // A colleague who had the email before, or the same person's earlier account: only the admin can tell.
  const accountsLine =
    result.otherAccounts.length === 0
      ? undefined
      : `• ${result.otherAccounts.map((id) => `<@${id}>`).join(", ")} used their people-list entry too. I left those accounts' held writes and recent tool calls, and ${result.personRemoved ? "their sign-ins to sources under any other entry (those under the one I removed went with it)" : "their sign-ins to sources"}: if one is the same person, forget it too, with \`/coworker forget <user id>\`, today: tomorrow I may no longer find those tool calls;`;
  const matched =
    result.otherEntries.length > 0 ||
    result.toolCallsDeleted > 0 ||
    result.spendRowsBlanked > 0 ||
    result.privacyNoticeDeleted ||
    result.sourceSignInsDeleted > 0 ||
    result.pendingActionsDeleted > 0 ||
    result.routinesDeleted > 0;
  if (lookup === "not-visible" && !matched) {
    return `Slack won't show me the user ${subject}, and I found no tool calls, spend rows, privacy notice, source sign-ins, held writes or routines under the id, so nothing changed: they may never have used me, or an earlier forget deleted them. I couldn't check the people list, or tool calls under their entry from before the last daily prune of run records: if they have an entry, remove it with \`/coworker people remove <email>\`, and the audit log's retention deletes those calls. I didn't check channel switches, a pause or writes turned off: if this id made any, they still name it.`;
  }
  if (lookup === "unknown") {
    if (!matched) {
      return `Slack doesn't know the user id ${subject}, and I found no tool calls, spend rows, privacy notice, source sign-ins, held writes or routines under it, so nothing changed: check the id, or an earlier forget already deleted them. I couldn't check the people list, or tool calls under their entry from before the last daily prune of run records: if they have an entry, remove it with \`/coworker people remove <email>\`, and the audit log's retention deletes those calls. I didn't check channel switches, a pause or writes turned off: if this id made any, they still name it.`;
    }
  }
  return [
    // Slack can't show a mention of a user it doesn't return, so name the id itself.
    byIdAlone ? `I've forgotten user id ${subject}:` : `I've forgotten <@${subject}>:`,
    peopleLine,
    ...(otherLine === undefined ? [] : [otherLine]),
    ...(accountsLine === undefined ? [] : [accountsLine]),
    `• deleted ${plural(result.toolCallsDeleted, "tool call")} from the audit log;`,
    `• blanked their user id on ${plural(result.spendRowsBlanked, "spend row")} (the cost stays in the totals);`,
    result.privacyNoticeDeleted
      ? "• deleted the record of their privacy notice."
      : "• they had no privacy notice record.",
    // Only deploys with custom sources have sign-ins, so the line is left out when none went.
    ...(result.sourceSignInsDeleted > 0
      ? [
          `• deleted their sign-ins to ${plural(result.sourceSignInsDeleted, "custom source")}. The sources aren't told: they can remove my access in each source's own settings.`,
        ]
      : []),
    // Only deploys with writes hold any, so the line is left out when none went (NIC-1890).
    ...(result.pendingActionsDeleted > 0
      ? [
          `• deleted ${plural(result.pendingActionsDeleted, "write")} held for their approval, keeping only when each was held, its tool and how it ended.`,
        ]
      : []),
    // Only an admin can create routines, so the line is left out when none went (NIC-1972).
    ...(result.routinesDeleted > 0
      ? [
          `• deleted ${plural(result.routinesDeleted, "routine")} they created, which won't run again.`,
        ]
      : []),
    byIdAlone
      ? "If this id turned me on in channels, paused me or turned writes off, those records still name it."
      : "Channels they turned me on in, a pause they made and writes they turned off still name them.",
    "Backups can keep the old rows for up to about 8 days, and a database restore can keep copies longer (see “What the coworker keeps” in the LGTMoose docs).",
  ].join("\n");
}

function readRequest(body: string): ExportRequest | undefined {
  try {
    const parsed = ExportRequestSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The bot token from the chat secret, with errors that don't quote the secret. */
function readSlack(chatValue: string): z.infer<typeof ExportSecretSchema>["slack"] {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = ExportSecretSchema.safeParse(json);
  if (!parsed.success) throw new Error("the coworker's chat secret has no slack.botToken");
  return parsed.data.slack;
}

/** The Lambda entry point. */
export const handler = createExportHandler({
  ...awsDeps(),
  slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
  upload: createSlackUpload(20_000),
});
