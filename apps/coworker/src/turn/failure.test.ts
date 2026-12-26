import { describe, expect, it } from "vitest";

import { SlackApiError } from "../chat/slack/index.js";
import { crashDetail, failureDetail } from "./failure.js";

describe("crashDetail (NIC-2508)", () => {
  it("gives a database error's code and stack, never the row it quotes", () => {
    const error = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      detail: "Key (user_id)=(U0ANA) already exists.",
    });
    const detail = crashDetail(error);
    expect(detail).toMatchObject({ sqlState: "23505" });
    expect(detail.stack).toContain("duplicate key value");
    expect(JSON.stringify(detail)).not.toContain("U0ANA");
  });

  it("gives the kind of what isn't an error", () => {
    expect(crashDetail("ana's text")).toEqual({ error: "string" });
  });
});

describe("failureDetail (NIC-2226)", () => {
  it.each([
    [
      "Slack's method and code",
      new SlackApiError("conversations.replies", "missing_scope"),
      { error: "SlackApiError", method: "conversations.replies", code: "missing_scope" },
    ],
    [
      "Postgres's code, from the error the query builder wraps",
      new Error("Failed query: select 'secret'", {
        cause: Object.assign(new Error("too many clients"), { code: "53300" }),
      }),
      { error: "Error", sqlState: "53300" },
    ],
    [
      "a network failure's code",
      new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }),
      { error: "TypeError", cause: "ECONNREFUSED" },
    ],
    [
      "a socket's code, which isn't Postgres's",
      Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      { error: "Error", code: "EPIPE" },
    ],
    ["the kind of a plain error, not its message", new Error("ana's text"), { error: "Error" }],
    ["what was thrown when it isn't an error", "ana's text", { error: "string" }],
  ])("gives %s", (_case, error, detail) => {
    expect(failureDetail(error)).toEqual(detail);
  });
});
