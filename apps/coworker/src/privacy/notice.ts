import type pg from "pg";

import type { ChatAccount } from "../contracts/index.js";
import { SPEND_ASKER_MONTHS } from "../model/index.js";
import { noticeReply } from "../reply/index.js";
import type { ChatPoster } from "../turn/index.js";

/** The page the notice links to: what the coworker reads and keeps (`docs/coworker-privacy.md`). */
export const PRIVACY_PAGE_URL = "https://lgtmoose.dev/docs/coworker-privacy.md";

/**
 * The privacy notice (NIC-1697): what the coworker reads, what it keeps and for how long, and who
 * to ask for an export or a delete. `auditRetentionDays` is the deployment's
 * `coworker.auditRetentionDays`, so the notice says what this deployment keeps.
 */
export function privacyNoticeText(auditRetentionDays: number): string {
  const days = auditRetentionDays === 1 ? "1 day" : `${String(auditRetentionDays)} days`;
  return [
    "*How I handle what you ask me*",
    "• *What I read:* your question and its thread, your Slack profile, and who is in the channel, to decide where my answer may go. Your question and its thread, with your Slack display name and those of up to 5 others in it, and the names of up to 5 public channels it mentions, go to the AI model provider to answer it. In a channel where an admin turned on follow-ups, I also look through new messages for questions nobody has answered; I keep none of their text and send none of it to a model for that.",
    `• *What I keep:* never the text of your messages, except what I wrote for a change I hold for someone's approval, which can quote anyone's messages in their thread, for ${days} after the approval would expire; a delete of yours doesn't reach a change someone else asked for. Among what I do keep: your email and name, if an admin added you to the people list; which tools I used for you and when, but not what they returned, for ${days}; what each answer cost, with your Slack user id, for ${String(SPEND_ASKER_MONTHS)} months; and the Slack ids of each question, for about a week after it. Backups, logs, other copies, and messages and files I post in Slack can keep these longer, and some last until an operator deletes them.`,
    "• *Export or delete:* ask one of my admins. A Slack workspace admin may not be one. A delete doesn't reach those copies, nor the question ids kept for a week; the page below says what it leaves.",
    `More: <${PRIVACY_PAGE_URL}|how the coworker handles your data>`,
  ].join("\n");
}

/** Sends the privacy notice once per person (NIC-1697). */
export interface PrivacyNotice {
  /**
   * Sends the notice to the account by DM unless it has been sent before. Resolves whether it sent
   * it. When the DM fails, it forgets that it tried, so its next posted outcome for the person
   * tries again, and throws.
   */
  sendOnce(account: ChatAccount): Promise<boolean>;
}

export interface PrivacyNoticeOptions {
  readonly auditRetentionDays: number;
}

/**
 * The privacy notice on Postgres (`coworker_privacy_notices`). A person is claimed before the DM,
 * in one statement, so two turns at once send it once.
 *
 * Not covered: a worker that stops between the claim and the DM, or a DM failure whose claim
 * can't be deleted. The person keeps the claim, so they never get the notice.
 */
export function createPrivacyNotice(
  pool: pg.Pool,
  poster: Pick<ChatPoster, "dm">,
  options: PrivacyNoticeOptions,
): PrivacyNotice {
  const message = noticeReply(privacyNoticeText(options.auditRetentionDays));
  return {
    async sendOnce(account) {
      const key = [account.platform, account.workspaceId, account.userId];
      const claimed = await pool.query(
        `insert into coworker_privacy_notices (platform, workspace_id, user_id)
         values ($1, $2, $3)
         on conflict do nothing`,
        key,
      );
      if (claimed.rowCount !== 1) return false;
      try {
        await poster.dm(account, [message]);
      } catch (error) {
        // The DM's error is the one that matters; a failed delete leaves the claim in place.
        await pool
          .query(
            `delete from coworker_privacy_notices
             where platform = $1 and workspace_id = $2 and user_id = $3`,
            key,
          )
          .catch(() => undefined);
        throw error;
      }
      return true;
    },
  };
}
