import { SlackApiError, type SlackCall } from "./web.js";

/** Sends a file's bytes to the URL Slack gave for it. Throws when the upload fails. */
export type SlackUpload = (url: string, content: string) => Promise<void>;

export interface DirectFile {
  /** The Slack user the file goes to, by DM. */
  readonly userId: string;
  readonly filename: string;
  readonly title: string;
  readonly content: string;
  /** The message posted with the file. */
  readonly comment: string;
}

/**
 * Sends a file to a person by DM (NIC-1635), with Slack's upload flow: open the DM
 * (`conversations.open`, the `im:write` scope), ask for an upload URL
 * (`files.getUploadURLExternal`, `files:write`), send the bytes there, then share the file in the
 * DM (`files.completeUploadExternal`). Any failed step throws.
 */
export async function sendFileByDm(
  call: SlackCall,
  upload: SlackUpload,
  file: DirectFile,
): Promise<void> {
  const opened = await call<{ channel?: { id?: unknown } }>("conversations.open", {
    users: file.userId,
  });
  const channel = opened.channel?.id;
  if (typeof channel !== "string") throw new SlackApiError("conversations.open", "no_channel");
  const target = await call<{ upload_url?: unknown; file_id?: unknown }>(
    "files.getUploadURLExternal",
    { filename: file.filename, length: Buffer.byteLength(file.content, "utf8") },
  );
  if (typeof target.upload_url !== "string" || typeof target.file_id !== "string") {
    throw new SlackApiError("files.getUploadURLExternal", "no_upload_url");
  }
  await upload(target.upload_url, file.content);
  await call("files.completeUploadExternal", {
    files: [{ id: target.file_id, title: file.title }],
    channel_id: channel,
    initial_comment: file.comment,
  });
}

/** Uploads with `fetch`, giving up after `timeoutMs`. */
export function createSlackUpload(timeoutMs: number, doFetch: typeof fetch = fetch): SlackUpload {
  return async (url, content) => {
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "text/csv; charset=utf-8" },
        body: content,
        signal: AbortSignal.timeout(Math.max(Math.ceil(timeoutMs), 1)),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new SlackApiError("file upload", timedOut ? "timeout" : "network");
    }
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new SlackApiError("file upload", `http_${response.status}`);
  };
}
