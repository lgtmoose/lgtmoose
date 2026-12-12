import { describe, expect, it } from "vitest";

import { createSlackUpload, sendFileByDm } from "./files.js";
import type { SlackCall } from "./web.js";

const file = {
  userId: "U1",
  filename: "spend.csv",
  title: "Spend",
  content: "a,b\r\né,1\r\n",
  comment: "Here it is.",
};

function fakeSlack(answers: Record<string, Record<string, unknown>> = {}) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
    calls.push({ method, body: { ...body } });
    return {
      ok: true,
      ...({
        "conversations.open": { channel: { id: "D1" } },
        "files.getUploadURLExternal": { upload_url: "https://files.example/up", file_id: "F1" },
      }[method]),
      ...answers[method],
    };
  }) as SlackCall;
  return { call, calls };
}

describe("sendFileByDm (NIC-1635)", () => {
  it("opens the DM, uploads the bytes, then shares the file there", async () => {
    const { call, calls } = fakeSlack();
    const uploads: { url: string; content: string }[] = [];
    await sendFileByDm(
      call,
      async (url, content) => {
        uploads.push({ url, content });
      },
      file,
    );
    expect(calls).toEqual([
      { method: "conversations.open", body: { users: "U1" } },
      // The length is in bytes: "é" is two.
      { method: "files.getUploadURLExternal", body: { filename: "spend.csv", length: 11 } },
      {
        method: "files.completeUploadExternal",
        body: {
          files: [{ id: "F1", title: "Spend" }],
          channel_id: "D1",
          initial_comment: "Here it is.",
        },
      },
    ]);
    expect(uploads).toEqual([{ url: "https://files.example/up", content: file.content }]);
  });

  it("throws, sharing nothing, when the upload fails", async () => {
    const { call, calls } = fakeSlack();
    await expect(
      sendFileByDm(
        call,
        async () => {
          throw new Error("upload refused");
        },
        file,
      ),
    ).rejects.toThrow(/upload refused/);
    expect(calls.map((c) => c.method)).not.toContain("files.completeUploadExternal");
  });

  it("throws when Slack gives no DM channel or no upload URL", async () => {
    const noChannel = fakeSlack({ "conversations.open": { channel: {} } });
    await expect(sendFileByDm(noChannel.call, async () => undefined, file)).rejects.toThrow(
      /no_channel/,
    );
    const noUrl = fakeSlack({ "files.getUploadURLExternal": { upload_url: undefined } });
    await expect(sendFileByDm(noUrl.call, async () => undefined, file)).rejects.toThrow(
      /no_upload_url/,
    );
  });
});

describe("createSlackUpload", () => {
  it("posts the content and throws on a failed status", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const ok = createSlackUpload(1000, (async (url: string, init: RequestInit) => {
      seen.push({ url, body: init.body });
      return new Response("OK", { status: 200 });
    }) as typeof fetch);
    await ok("https://files.example/up", "a,b");
    expect(seen).toEqual([{ url: "https://files.example/up", body: "a,b" }]);

    const failing = createSlackUpload(
      1000,
      (async () => new Response("no", { status: 500 })) as typeof fetch,
    );
    await expect(failing("https://files.example/up", "a,b")).rejects.toThrow(/http_500/);
  });
});
