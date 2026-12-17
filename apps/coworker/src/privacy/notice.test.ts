import { describe, expect, it } from "vitest";

import { PRIVACY_PAGE_URL, privacyNoticeText } from "./notice.js";

describe("the privacy notice's text (NIC-1697)", () => {
  it("says what it reads and keeps, for how long, who to ask, and links the privacy page", () => {
    const text = privacyNoticeText(90);
    expect(text).toContain("*What I read:*");
    expect(text).toContain("never the text of your messages");
    // A held write keeps the model's arguments, which can quote anyone in the thread (NIC-1890).
    expect(text).toContain(
      "except what I wrote for a change I hold for someone's approval, which can quote anyone's messages in their thread, for 90 days after the approval would expire; a delete of yours doesn't reach a change someone else asked for.",
    );
    // It names the main things kept, not every one: the privacy page has the full list.
    expect(text).toContain("Among what I do keep");
    expect(text).toContain("your email and name");
    expect(text).toContain("for 90 days");
    expect(text).toContain("for 13 months");
    // Backups, a restore's copies, logs, a destroy's final snapshot and what it posts in Slack
    // outlive those periods (NIC-1742, NIC-1784), some with no end (NIC-1783).
    expect(text).toContain(
      "Backups, logs, other copies, and messages and files I post in Slack can keep these longer, and some last until an operator deletes them.",
    );
    expect(text).toContain("ask a workspace admin");
    // A forget doesn't reach those copies or the question ids (NIC-1783).
    expect(text).toContain(
      "A delete doesn't reach those copies, nor the question ids kept for a week; the page below says what it leaves.",
    );
    expect(text).toContain(`<${PRIVACY_PAGE_URL}|`);
    expect(PRIVACY_PAGE_URL).toBe("https://lgtmoose.dev/docs/coworker-privacy.md");
  });

  it("gives the deployment's own audit retention", () => {
    expect(privacyNoticeText(30)).toContain("for 30 days");
    expect(privacyNoticeText(1)).toContain("for 1 day;");
  });
});
