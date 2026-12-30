import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { connectHttp } from "./index.js";

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

/** A server whose `tools/list` answers with what `list` writes, and a GET with what `resume` does. */
async function serve(
  list: (res: ServerResponse, result: string) => void,
  resume: (res: ServerResponse, result: string) => void = (res) => res.writeHead(405).end(),
): Promise<URL> {
  let result = "";
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET" && req.headers["last-event-id"] === undefined) {
        return res.writeHead(405).end();
      }
      if (req.method === "GET") return resume(res, result);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString()) as {
        id?: number;
        method: string;
      };
      if (id === undefined) return res.writeHead(202).end();
      const answer = (value: object) => JSON.stringify({ jsonrpc: "2.0", id, result: value });
      if (method === "initialize") {
        const serverInfo = { name: "test", version: "1.0.0" };
        return res
          .writeHead(200, { "content-type": "application/json" })
          .end(answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      result = `data: ${answer({ tools: [] })}\n\n`;
      return list(res, result);
    })();
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return new URL(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`);
}

const listed = async (url: URL) => {
  const connection = await connectHttp({ url, headers: {}, timeoutMs: 4000 });
  return connection.listTools(undefined).finally(() => connection.close());
};

describe("failingCutStreams (NIC-2657)", () => {
  it.each<[string, (res: ServerResponse, result: string) => void]>([
    ["ends", (res) => res.end(": wait\n\n")],
    ["ends inside its result", (res, result) => res.end(result.slice(0, -9))],
    ["ends inside a result with an id", (res, result) => res.end(`id: 1\n${result.slice(0, -9)}`)],
    ["ends inside a long result", (res) => res.end(`data: ${"x".repeat(1_000_000)}`)],
    ["ends after an id without data", (res) => res.end("id: 1\n\n")],
    ["breaks", (res) => res.write(": wait\n\n", () => setTimeout(() => res.destroy(), 20))],
  ])("fails a request at once when its stream %s", async (_, list) => {
    await expect(listed(await serve(list))).rejects.toMatchObject({ code: -32000 });
  });

  it("reads a whole answer, and lets the SDK resume a stream with an event id", async () => {
    const whole = await serve((res, result) => res.end(result));
    expect((await listed(whole)).tools).toEqual([]);
    const resumed = await serve(
      // A line end may arrive in two parts.
      (res) => {
        res.write("id: 1\r");
        setTimeout(() => res.end("\nretry: 10\r\ndata: \r\n\r\n"), 20);
      },
      (res, result) => res.writeHead(200, { "content-type": "text/event-stream" }).end(result),
    );
    expect((await listed(resumed)).tools).toEqual([]);
  });
});
