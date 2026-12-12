import { coworkerSchema } from "@lgtmoose/config";
import type { SQSEvent } from "aws-lambda";
import { z } from "zod";

import {
  createSlackCall,
  createSlackUpload,
  sendFileByDm,
  type SlackCall,
  type SlackUpload,
} from "./chat/slack/index.js";
import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import { createSpendBudget, spendCsv } from "./model/index.js";

/** What the chat endpoint queues for `/coworker spend csv`: who asked. */
export const SpendExportRequestSchema = z.object({
  userId: z.string().regex(/^[UW][A-Z0-9]{2,}$/),
});

export type SpendExportRequest = z.infer<typeof SpendExportRequestSchema>;

/** The part of the chat secret the export reads: the bot token it sends with. */
const ExportSecretSchema = z.object({ slack: z.object({ botToken: z.string().min(1) }) });

export interface ExportDeps extends DeployedDeps {
  slackCall(token: string): SlackCall;
  upload: SlackUpload;
}

export const SPEND_EXPORT_FAILED_TEXT =
  "I couldn't make this month's spend CSV. Try `/coworker spend csv` again in a minute.";

export type ExportOutcome = "sent" | "refused" | "invalid" | "failed";

/**
 * The spend CSV export (NIC-1635), fed by the export queue. For each request it checks that the
 * person is in `coworker.admins` (the chat endpoint checked too), reads this month's turns
 * (`SpendBudget.turns`) and sends them as a CSV by DM (`sendFileByDm`).
 *
 * It never throws for one request, so the queue never sends it again: a failure is logged and,
 * when it can, the person gets a DM saying so and can ask again. A run that passes the function's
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
    const call = deps.slackCall(
      readBotToken(await readRequiredSecret(deps, chatArn, "chat secret")),
    );
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
    );
    const budget = createSpendBudget(pool, { capUsd: config.monthlyCapUsd });
    const outcomes: ExportOutcome[] = [];
    try {
      for (const record of event.Records) {
        const request = readRequest(record.body);
        if (request === undefined) {
          console.error("coworker: dropped a spend export request that isn't valid");
          outcomes.push("invalid");
          continue;
        }
        if (!admins.has(request.userId)) {
          console.warn("coworker: refused a spend export for someone not in coworker.admins", {
            userId: request.userId,
          });
          outcomes.push("refused");
          continue;
        }
        try {
          const { period: month, turns } = await budget.turns();
          await sendFileByDm(call, deps.upload, {
            userId: request.userId,
            filename: `coworker-spend-${month}.csv`,
            title: `Coworker spend, ${month}`,
            content: spendCsv(turns),
            comment: `This month's coworker spend: ${turns.length} ${turns.length === 1 ? "turn" : "turns"}, one a row.`,
          });
          console.log("coworker: sent a spend export", {
            userId: request.userId,
            turns: turns.length,
          });
          outcomes.push("sent");
        } catch (error) {
          console.error("coworker: couldn't send a spend export", errorText(error));
          await call("chat.postMessage", {
            channel: request.userId,
            text: SPEND_EXPORT_FAILED_TEXT,
          }).catch((notice: unknown) => {
            console.error(
              "coworker: couldn't tell the person the export failed",
              errorText(notice),
            );
          });
          outcomes.push("failed");
        }
      }
    } finally {
      await pool.end();
    }
    return outcomes;
  };
}

function readRequest(body: string): SpendExportRequest | undefined {
  try {
    const parsed = SpendExportRequestSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The bot token from the chat secret, with errors that don't quote the secret. */
function readBotToken(chatValue: string): string {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = ExportSecretSchema.safeParse(json);
  if (!parsed.success) throw new Error("the coworker's chat secret has no slack.botToken");
  return parsed.data.slack.botToken;
}

/** The Lambda entry point. */
export const handler = createExportHandler({
  ...awsDeps(),
  slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
  upload: createSlackUpload(20_000),
});
