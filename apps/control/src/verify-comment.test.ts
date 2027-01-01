import { describe, expect, it } from "vitest";
import { verifyRunComment } from "./verify-comment.js";
import { readVerifyResult, type VerifyRunResult } from "./verify-run-task.js";

/**
 * A verify run's own PR comment (NIC-1380): counts, failed and blocked scenarios by ID, and the
 * reason codes, never the result's free text, which the app could have written.
 */

const RUN = {
  id: "11111111-2222-4333-8444-555555555555",
  headSha: "c".repeat(40),
  app: "",
  blocking: false,
  requestKey: "900",
};
const SECRET = "sk_test_value_from_the_environment";

const ran = (id: string, verdict: "pass" | "fail") => ({
  id,
  title: `Title ${SECRET}`,
  verdict,
  message: `Message ${SECRET}`,
  steps: [
    {
      index: 0,
      action: "goto",
      step: { action: "goto", path: `/${SECRET}` },
      status: verdict,
      message: SECRET,
    },
  ],
  evidence: { consoleErrors: [{ text: SECRET }], failedRequests: [] },
});

function result(scenarios: unknown[]): VerifyRunResult {
  const read = readVerifyResult(JSON.stringify({ version: 1, status: "completed", scenarios }));
  if (read === undefined) throw new Error("unreadable result");
  return read;
}

describe("verifyRunComment", () => {
  it("shows the counts, the failed scenarios and the blocked ones with their reason codes", () => {
    const body = verifyRunComment(RUN, {
      status: "failed",
      result: result([
        ran("home", "pass"),
        ran("cart-total", "fail"),
        { id: "login", verdict: "blocked", reason: "host_refused", message: SECRET },
      ]),
    });
    expect(body).toContain("| 1 | 1 | 1 |");
    expect(body).toContain("- `cart-total`");
    expect(body).toContain("- `login`: `host_refused`");
  });

  it("says when it started by itself, and only then", () => {
    const outcome = { status: "passed" as const, result: result([ran("home", "pass")]) };
    const line = "It started by itself after a clean review (`verify.trigger: after_review`).";
    const automatic = { ...RUN, requestKey: `auto-${RUN.headSha}` };
    expect(verifyRunComment(automatic, outcome)).toContain(line);
    expect(verifyRunComment(RUN, outcome)).not.toContain("started by itself");
  });

  it("never shows a title, a message, a step or the page's errors", () => {
    const body = verifyRunComment(RUN, {
      status: "failed",
      result: result([ran("cart", "fail"), { id: "x", verdict: "blocked", reason: SECRET }]),
    });
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("Title");
  });

  it("shows a blocked scenario's ID and reason only when they're an ID and a code", () => {
    const body = verifyRunComment(RUN, {
      status: "blocked",
      reason: "1 of 1 scenarios couldn't run",
      result: result([{ id: "@team [x](http://e)", verdict: "blocked", reason: "Not A Code" }]),
    });
    expect(body).toContain("- a scenario that couldn't be read\n");
    expect(body).not.toContain("@team");
    expect(body).not.toContain("Not A Code");
    expect(body).toContain("Why: 1 of 1 scenarios couldn't run.");
  });

  it("lists at most 20 of each, and counts the rest", () => {
    const failed = Array.from({ length: 23 }, (_, i) => ran(`s-${i}`, "fail"));
    const body = verifyRunComment(RUN, { status: "failed", result: result(failed) });
    expect(body).toContain("- `s-19`");
    expect(body).not.toContain("- `s-20`");
    expect(body).toContain("- and 3 more");
  });

  it("says whether the run's findings block the merge", () => {
    const end = { status: "passed" as const, result: result([ran("home", "pass")]) };
    expect(verifyRunComment(RUN, end)).toContain(
      "This run's findings don't change the review's decision",
    );
    expect(verifyRunComment({ ...RUN, blocking: true }, end)).toContain(
      "This run had `verify.blocking: true`: each of its findings that stays open blocks the merge",
    );
    // A run without it that closed or lowered a blocking finding changes the decision (NIC-2105).
    const released = verifyRunComment(RUN, { ...end, releasedBlocking: true });
    expect(released).not.toContain("don't change the review's decision");
    expect(released).toContain(
      "it closed at least one blocking finding of an earlier run, or raised it again as should-fix",
    );
  });

  it("has no counts for a run blocked before any scenario ran", () => {
    const body = verifyRunComment(RUN, {
      status: "blocked",
      reason: "the runner blocked the run (app_not_ready)",
    });
    expect(body).not.toContain("| Passed |");
    expect(body).toContain("### LGTMoose verify run was blocked");
    expect(body).toContain("Why: the runner blocked the run (app_not_ready).");
  });

  it("names the run's app in the heading, with the marker as it is (NIC-1873)", () => {
    const end = { status: "failed" as const, result: result([ran("cart", "fail")]) };
    const body = verifyRunComment({ ...RUN, app: "web" }, end);
    expect(body).toContain(`<!-- lgtmoose:verify-run:${RUN.id} -->\n`);
    expect(body).toContain("### LGTMoose verify run for `web` failed\n");
    expect(body).toContain("A later verify run for `web` that passes the scenario closes it.");
    expect(verifyRunComment({ ...RUN, app: "web" }, { status: "passed" })).toContain(
      "### LGTMoose verify run for `web` passed\n",
    );
    // The single app isn't named.
    expect(verifyRunComment(RUN, end)).toContain("### LGTMoose verify run failed\n");
    expect(verifyRunComment(RUN, end)).toContain(
      "A later verify run that passes the scenario closes it.",
    );
  });

  it("says how to decline a failed scenario, by the ID it lists (NIC-1397)", () => {
    const end = { status: "failed" as const, result: result([ran("cart", "fail")]) };
    expect(verifyRunComment(RUN, end, "lgtmoose-acme")).toContain(
      "`@lgtmoose-acme decline <scenario-id> <reason>`",
    );
    expect(verifyRunComment({ ...RUN, app: "web" }, end, "lgtmoose-acme")).toContain(
      "`@lgtmoose-acme decline web/<scenario-id> <reason>`",
    );
    // The slug couldn't be read: no handle is guessed.
    expect(verifyRunComment(RUN, end)).not.toContain("decline");
  });
});
