import { coworkerSchema } from "@lgtmoose/config";
import { z } from "zod";

import { createSlackCall, spendReportText, type SlackCall } from "./chat/slack/index.js";
import { awsDeps, openDatabase, readRequiredSecret, type DeployedDeps } from "./deployed.js";
import { createSpendBudget } from "./model/index.js";

/** The part of the chat secret the summary reads: the bot token it posts with. */
const SummarySecretSchema = z.object({ slack: z.object({ botToken: z.string().min(1) }) });

export interface SummaryDeps extends DeployedDeps {
  /** A Slack Web API client for the bot token in the chat secret. */
  slackCall(token: string): SlackCall;
}

/** The line above the weekly summary's report. */
export const WEEKLY_SUMMARY_HEADING =
  "_The coworker's weekly spend summary. Type `/coworker spend` for the latest at any time._";

export type SummaryResult = { readonly posted: true } | { readonly posted: false };

/**
 * The weekly spend summary (NIC-1634). It reads the month so far (`SpendBudget.report`) and
 * posts the report that admins see from `/coworker spend`, with the top channels and people, to
 * `coworker.alertChannel`. With no channel set, it only logs the report.
 *
 * It runs on a schedule. A failure throws, so Lambda retries the run and its error metric counts
 * it; a failed post is retried too. Each run opens and closes its own pool. It reads the chat
 * secret only when it posts.
 */
export function createSummaryHandler(deps: SummaryDeps) {
  return async (): Promise<SummaryResult> => {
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
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
    );
    let text: string;
    try {
      const report = await createSpendBudget(pool, { capUsd: config.monthlyCapUsd }).report();
      text = `${WEEKLY_SUMMARY_HEADING}\n${spendReportText(report, config.monthlyCapUsd, true)}`;
    } finally {
      await pool.end();
    }

    const channel = config.alertChannel;
    if (channel === undefined) {
      console.log("coworker: weekly spend summary (no alertChannel set)", { text });
      return { posted: false };
    }
    const token = readBotToken(await readRequiredSecret(deps, chatArn, "chat secret"));
    await deps.slackCall(token)("chat.postMessage", { channel, text });
    console.log("coworker: posted the weekly spend summary", { channel });
    return { posted: true };
  };
}

/** The bot token from the chat secret, with errors that don't quote the secret. */
function readBotToken(chatValue: string): string {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = SummarySecretSchema.safeParse(json);
  if (!parsed.success) throw new Error("the coworker's chat secret has no slack.botToken");
  return parsed.data.slack.botToken;
}

/** The Lambda entry point. */
export const handler = createSummaryHandler({
  ...awsDeps(),
  slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
});
