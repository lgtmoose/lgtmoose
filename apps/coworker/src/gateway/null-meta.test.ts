import { describe, expect, it } from "vitest";

import { withoutNullMeta } from "./null-meta.js";

/** Reads what the wrapped fetch passes on of a body that arrives in these parts. */
async function read(parts: readonly string[], type = "application/json", status = 200) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
  const answer = new Response(body, { status, headers: { "content-type": type } });
  const response = await withoutNullMeta(async () => answer)("https://x.test/mcp");
  return { same: response === answer, text: await response.text() };
}

describe("withoutNullMeta (NIC-2397)", () => {
  it("empties a null _meta in JSON, a pretty-printed one and an event stream, in any parts", async () => {
    expect((await read(['{"_me', 'ta":nu', 'll,"a":1}'])).text).toBe('{"_meta":{},"a":1}');
    expect((await read(['{\n  "a": 1,\n  "_meta": null\n}'])).text).toBe(
      '{\n  "a": 1,\n  "_meta": {}\n}',
    );
    const pretty = ['data: {\ndata:   "_meta": null,\ndata:   "a": 1\ndata: }\n\n'];
    expect((await read(pretty, "text/event-stream")).text).toBe(
      'data: {\ndata:   "_meta": {},\ndata:   "a": 1\ndata: }\n\n',
    );
    const events = ['event: message\ndata: {"a":1,"_meta":', "null}\n\ndata: {}\n\n"];
    expect((await read(events, "text/event-stream; charset=utf-8")).text).toBe(
      'event: message\ndata: {"a":1,"_meta":{}}\n\ndata: {}\n\n',
    );
  });

  it("leaves text that only looks like one, another _meta and another answer alone", async () => {
    const text = JSON.stringify({ text: '{"_meta":null, "_meta": null}', _meta: { a: null } });
    expect((await read([text])).text).toBe(text);
    expect((await read(['{"_meta":null}'], "text/plain")).same).toBe(true);
    expect((await read(['{"_meta":null}'], "application/json", 400)).same).toBe(true);
  });

  it("passes an event on before the stream ends", async () => {
    let send: (part: string) => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        send = (part) => controller.enqueue(new TextEncoder().encode(part));
      },
    });
    const headers = { "content-type": "text/event-stream" };
    const wrapped = withoutNullMeta(async () => new Response(body, { headers }));
    const reader = (await wrapped("https://x.test/mcp")).body!.getReader();
    // An event stream's lines may end in either.
    for (const end of ["\n", "\r"]) {
      send(`data: {"_meta":null}${end}${end}`);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        `data: {"_meta":{}}${end}${end}`,
      );
    }
    await reader.cancel();
  });
});
