import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";

/**
 * Wraps `fetch` so a request whose event stream ends before its result fails at once (NIC-2657). The
 * SDK opens such a stream again only when a whole event in it had an id, and else says nothing, so the
 * request would wait for its time limit. An error for the request is added at the end of the stream:
 * the SDK drops it when the result has come. Give it a `fetch` that passes on whole lines.
 */
export function failingCutStreams(fetchFn: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    const type = response.headers.get("content-type") ?? "";
    const { body } = response;
    if (init?.method !== "POST" || typeof init.body !== "string" || body === null) return response;
    const { id } = JSON.parse(init.body) as { id?: number };
    if (id === undefined || !response.ok || !/^text\/event-stream\b/i.test(type)) return response;
    const error = { code: ErrorCode.ConnectionClosed, message: "The answer was cut off" };
    const cut = `\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error })}\n\n`;
    const lines = body.pipeThrough(new TextDecoderStream());
    const whole = async function* () {
      let resumable = false;
      // What the event being read has so far. A blank line ends it, and without data it is none.
      let event = { id: false, data: false };
      try {
        for await (const chunk of lines) {
          for (const [, line = ""] of chunk.matchAll(/([^\r\n]*)(?:\r\n|\r|\n)/g)) {
            if (/^id: ?\S/.test(line)) event.id = true;
            if (line.startsWith("data")) event.data = true;
            if (line !== "") continue;
            resumable ||= event.id && event.data;
            event = { id: false, data: false };
          }
          yield chunk;
        }
      } catch (failure) {
        if (resumable) throw failure;
      }
      if (!resumable) yield cut;
    };
    const stream = ReadableStream.from(whole()).pipeThrough(new TextEncoderStream());
    return new Response(stream, { status: response.status, headers: response.headers });
  };
}
