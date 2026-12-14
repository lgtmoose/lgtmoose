import { describe, expect, it } from "vitest";

import { PRIVACY_PAGE_URL, privacyNoticeText } from "./notice.js";

describe("the privacy notice's text (NIC-1697)", () => {
  it("says what it reads and keeps, for how long, who to ask, and links the privacy page", () => {
    const text = privacyNoticeText(90);
    expect(text).toContain("*What I read:*");
    expect(text).toContain("never the text of your messages");
    // It names the main things kept, not every one: the privacy page has the full list.
    expect(text).toContain("Among what I do keep");
    expect(text).toContain("your email and name");
    expect(text).toContain("for 90 days");
    expect(text).toContain("for 13 months");
    // Backups and a restore's copies outlive those periods (NIC-1742).
    expect(text).toContain(
      "Backups, and the copies kept when the database is restored, can keep all of these longer.",
    );
    expect(text).toContain("ask a workspace admin");
    expect(text).toContain(`<${PRIVACY_PAGE_URL}|`);
    expect(PRIVACY_PAGE_URL).toBe("https://lgtmoose.dev/docs/coworker-privacy.md");
  });

  it("gives the deployment's own audit retention", () => {
    expect(privacyNoticeText(30)).toContain("for 30 days");
    expect(privacyNoticeText(1)).toContain("for 1 day;");
  });
});
