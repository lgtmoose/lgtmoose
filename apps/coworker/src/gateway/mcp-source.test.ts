import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Principal } from "../contracts/index.js";
import {
  type McpCallResult,
  connectHttp,
  createMcpSource,
  isUnauthorized,
  MAX_TOOL_PAGES,
  type McpConnection,
  type McpTool,
  teamWriters,
} from "./index.js";
import { RATE_LIMIT_RETRIES } from "./rate-limit.js";

const principal = {} as Principal;

function fakeConnection(overrides: Partial<McpConnection> = {}) {
  const opened = { count: 0, closed: 0 };
  const connection: McpConnection = {
    listTools: async () => ({ tools: [] }),
    callTool: async () => ({ content: [] }),
    close: async () => {
      opened.closed++;
    },
    ...overrides,
  };
  return { opened, connect: async () => (opened.count++, connection) };
}

const tool = (name: string, annotations?: McpTool["annotations"]): McpTool => ({
  name,
  inputSchema: { type: "object" },
  annotations,
});

describe("an MCP tool source", () => {
  it("treats a tool as read-only only when the server marks it so and not destructive", async () => {
    const { connect } = fakeConnection({
      listTools: async () => ({
        tools: [
          tool("read", { readOnlyHint: true }),
          tool("unmarked"),
          tool("write", { readOnlyHint: false }),
          tool("both", { readOnlyHint: true, destructiveHint: true }),
        ],
      }),
    });
    const source = createMcpSource({ name: "linear", connect, label: () => [] });
    const tools = await source.listTools(principal);
    expect(tools.map((t) => [t.name, t.readOnly])).toEqual([
      ["read", true],
      ["unmarked", false],
      ["write", false],
      ["both", false],
    ]);
    expect(tools[0]).toMatchObject({ description: "", inputSchema: { type: "object" } });
  });

  it("follows the tool list's pages, up to a limit", async () => {
    const asked: (string | undefined)[] = [];
    const paged = fakeConnection({
      listTools: async (cursor) => {
        asked.push(cursor);
        return cursor === undefined
          ? { tools: [tool("a")], nextCursor: "2" }
          : { tools: [tool("b")] };
      },
    });
    const source = createMcpSource({ name: "s", connect: paged.connect, label: () => [] });
    expect((await source.listTools(principal)).map((t) => t.name)).toEqual(["a", "b"]);
    expect(asked).toEqual([undefined, "2"]);

    let pages = 0;
    const endless = fakeConnection({
      listTools: async () => ({ tools: [tool(`t${pages++}`)], nextCursor: "more" }),
    });
    const looping = createMcpSource({ name: "s", connect: endless.connect, label: () => [] });
    expect(await looping.listTools(principal)).toHaveLength(MAX_TOOL_PAGES);
  });

  it("returns structured content alone when the text repeats it, else the blocks, and throws on an error", async () => {
    const results = [
      {
        structuredContent: { id: "NIC-1" },
        content: [{ type: "text", text: '{ "id": "NIC-1" }' }],
      },
      { content: [{ type: "text", text: "hello" }] },
      { isError: true, content: [{ type: "text", text: "boom" }] },
    ];
    const { connect, opened } = fakeConnection({ callTool: async () => results.shift()! });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    expect(await source.call(principal, "t", {})).toEqual({ id: "NIC-1" });
    expect(await source.call(principal, "t", {})).toEqual({
      content: [{ type: "text", text: "hello" }],
    });
    await expect(source.call(principal, "t", {})).rejects.toMatchObject({
      name: "ToolReportedError",
      message: "The tool t reported an error.",
    });
    expect(opened).toEqual({ count: 3, closed: 3 });
  });

  it("leaves out a file in structured content and in JSON text (NIC-2648)", async () => {
    const other = {
      nextCursor: "AAEb".repeat(500),
      gene: "ACGT".repeat(1500),
      paths: "projects/Acme-1/environments/Production/services/Checkout-Api/releases\n".repeat(90),
      page: `data:image/png;base64,${"aUJ1".repeat(1500)}\n\nThe order is overdue.`,
      mail: Buffer.from("Grüße, \x1b[1mAna. ".repeat(500)).subarray(3).toString("base64url"),
      csv: `data:text/csv;base64,${Buffer.from("é,1\n".repeat(1500), "latin1").toString("base64")}`,
    };
    // As .NET, Gson and PHP write `+`, `=` and `/`.
    const rest = `"next":"${"AAEb\\u002B".repeat(600)}"}`;
    const escaped = `{"b":"data:image/a; base64,${"aUJ1\\u002B\\u003d\\/".repeat(1000)}",${rest}`;
    const file = { base64: "AAEb".repeat(1500), ...other };
    const shown = { ...file, base64: "[6000 characters of data, not shown]" };
    const text = { type: "text", text: JSON.stringify(file) };
    const json = (text: string) => ({ content: [{ type: "text", text }] });
    const results: McpCallResult[] = [
      { structuredContent: file, content: [text] },
      { structuredContent: { result: text.text }, content: [text] },
      { content: [text, { type: "text", text: "The latest report." }] },
      json(escaped),
      json(`{"id":1234567890123456789,"v":1.10,"b":"${file.base64}"}`),
    ];
    // Quotes as .NET writes them, after a run that a pattern could take minutes on.
    const inner = (b: string) =>
      `{"a":"${"\\".repeat(200_000)}","c":"{\\u0022b\\u0022:\\u0022${b}\\u0022}"}`;
    results.push(json(inner(file.base64)));
    const { connect } = fakeConnection({ callTool: async () => results.shift()! });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    const read = () => source.call(principal, "t", {});
    expect(await read()).toEqual(shown);
    expect(await read()).toEqual({ result: JSON.stringify(shown) });
    expect(await read()).toMatchObject({ content: [{ text: JSON.stringify(shown) }, {}] });
    expect(await read()).toEqual(json(`{"b":"[7000 characters of data, not shown]",${rest}`));
    expect(await read()).toEqual(json(`{"id":1234567890123456789,"v":1.10,"b":"${shown.base64}"}`));
    expect(await read()).toEqual(json(inner(shown.base64)));
  });

  it("leaves out a file whose base64 is wrapped, in JSON, and keeps wrapped text (NIC-2687)", async () => {
    const wrap = (data: string, width: number, end = "\n") =>
      data.replace(new RegExp(`.{${String(width)}}`, "g"), `$&${end}`);
    const file = `iVBORw0KGgoA${"AAEb".repeat(1500)}AA==`;
    // An Office file is a ZIP, in which each entry starts as the whole does, here on a line of its own.
    const zip = `${`UEsDBBQA${"AAEb".repeat(17)}`.repeat(2)}${"AAEb".repeat(1465)}AA==`;
    const ids = `${"AAEb".repeat(15)}\n`.repeat(100);
    const kept = {
      paths: "projects/Acme-1/environments/Production/services/Checkout-Api/releases/v1\n".repeat(
        90,
      ),
      mail: wrap(Buffer.from("The order is overdue. ".repeat(400)).toString("base64"), 76),
      ids,
      signed: `${wrap(file, 76)}\nRegards`,
      approved: `${wrap(`iVBORw0KGgoA${"AAEb".repeat(1500)}`, 76)}\nApproved\nINV-2026-0031`,
      below: `iVBORw0KGgoA${"AAEb".repeat(1500)}\nINV-2026-0031`,
      tokens: `H4sIAAAA${"AAEb".repeat(10)}\n`.repeat(120),
      breaks: "\n".repeat(200_000),
      picture: `data:image/gif;base64,${"AAEb".repeat(14)}${`\n${"AAEb".repeat(14)}`.repeat(100)}`,
      invoice: `${wrap(`iVBORw0KGgoA${"AAEb".repeat(1517)}`, 76)}INV-2026-0031`,
      hex: wrap("00ff".repeat(1500), 64),
      slashes: "\\".repeat(200_000),
    };
    for (const data of [
      wrap(file, 76, "\r\n"),
      `\n${wrap(file, 64)}\n`,
      wrap(zip, 76),
      `data:image/png;base64,${wrap(file, 76)}`,
      wrap(`data:image/png;base64,${file}`, 76),
      // The break falls in the word "base64".
      wrap(
        `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${zip}`,
        76,
      ),
    ]) {
      const shown = { file: "[6016 characters of data, not shown]", ...kept };
      const text = JSON.stringify({ file: data, ...kept });
      const results: McpCallResult[] = [
        { structuredContent: { file: data, ...kept } },
        { content: [{ type: "text", text }] },
        { structuredContent: { result: text } },
      ];
      const { connect } = fakeConnection({ callTool: async () => results.shift()! });
      const source = createMcpSource({ name: "s", connect, label: () => [] });
      expect(await source.call(principal, "t", {})).toEqual(shown);
      expect(await source.call(principal, "t", {})).toEqual({
        content: [{ type: "text", text: JSON.stringify(shown) }],
      });
      expect(await source.call(principal, "t", {})).toEqual({ result: JSON.stringify(shown) });
    }
  });

  it("tells an error the server answered with from a failed request (NIC-2659)", async () => {
    const codes = [ErrorCode.InvalidParams, ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed];
    const { connect } = fakeConnection({
      callTool: async () => Promise.reject(new McpError(codes.shift()!, "No item x")),
    });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    await expect(source.call(principal, "t", {})).rejects.toMatchObject({
      name: "ToolReportedError",
      code: -32602,
      message: "The tool t reported an error.",
    });
    await expect(source.call(principal, "t", {})).rejects.toMatchObject({ name: "McpError" });
    await expect(source.call(principal, "t", {})).rejects.toMatchObject({ name: "McpError" });
  });

  it("puts text before structured content, and leaves out bytes wherever they are (NIC-2397)", async () => {
    const note = { type: "text", text: "Only the first 1 is listed." };
    const file = { type: "resource", resource: { uri: "file:///a.md", text: "Overdue." } };
    const bytes = "QUJD".repeat(500);
    const shown = "[2000 characters of data, not shown]";
    const long = { type: "text", text: bytes };
    const ids = { type: "list", data: "NIC-1001\n".repeat(200) };
    const about = {
      type: "resource_link",
      description: `data: the orders, ${"and more ".repeat(200)}`,
    };
    const wrapped = `${"QUJD".repeat(19)}\n`.repeat(20);
    const json = { type: "json", data: JSON.stringify({ status: "open ".repeat(300) }) };
    const results: McpCallResult[] = [
      { structuredContent: { orders: [1] }, content: [about, note, file] },
      { structuredContent: null, isError: null, content: [note] },
      { structuredContent: [1], content: null },
      {
        content: [
          { type: "image", mimeType: "image/png", data: bytes },
          { type: "image", source: { data: bytes } },
          { type: "resource", resource: { uri: "file:///a.pdf", blob: bytes } },
          { type: "resource_link", icons: [{ src: `data:image/png;base64,${bytes}` }] },
          { type: "file", data: wrapped },
          { type: "file", url: `data:image/png; base64,${bytes}` },
          ids,
          json,
          long,
        ],
      },
    ];
    const { connect } = fakeConnection({ callTool: async () => results.shift()! });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    const read = async () => JSON.stringify(await source.call(principal, "t", {}));
    expect(await read()).toBe(
      JSON.stringify({
        content: [note, file],
        structuredContent: { orders: [1] },
        otherContent: [about],
      }),
    );
    expect(await read()).toBe(JSON.stringify({ content: [note] }));
    expect(await read()).toBe("[1]");
    expect(await source.call(principal, "t", {})).toEqual({
      content: [
        { type: "image", mimeType: "image/png", data: shown },
        { type: "image", source: { data: shown } },
        { type: "resource", resource: { uri: "file:///a.pdf", blob: shown } },
        { type: "resource_link", icons: [{ src: "[2022 characters of data, not shown]" }] },
        { type: "file", data: `[${String(wrapped.length)} characters of data, not shown]` },
        { type: "file", url: "[2023 characters of data, not shown]" },
        ids,
        json,
        long,
      ],
    });
  });

  it("leaves out text that repeats a wrapped list or string (NIC-2414)", async () => {
    const text = (value: unknown) => ({
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value),
    });
    const list = [{ id: 1 }, "two", 3];
    const read = async (structuredContent: unknown, content: readonly unknown[]) => {
      const { connect } = fakeConnection({
        callTool: async () => ({ structuredContent, content }),
      });
      return createMcpSource({ name: "s", connect, label: () => [] }).call(principal, "t", {});
    };
    expect(await read({ result: list }, [text(list)])).toEqual({ result: list });
    expect(await read({ result: list }, list.map(text))).toEqual({ result: list });
    expect(await read({ result: "Done." }, [text("Done.")])).toEqual({ result: "Done." });
    // Not all of it again, not the only field, or a file: the model gets both.
    const file = { type: "resource", resource: { uri: "file:///a.md", text: "two" } };
    for (const [structured, content] of [
      [{ result: ["two"] }, [file]],
      [{ result: list }, list.slice(1).map(text)],
      [{ result: list, total: 9 }, [text(list)]],
    ] as const) {
      expect(await read(structured, content)).toEqual({ content, structuredContent: structured });
    }
  });

  it("leaves out the bytes of a very large picture (NIC-2397)", async () => {
    const data = "QUJD".repeat(2_500_000);
    const { connect } = fakeConnection({
      callTool: async () => ({ content: [{ type: "image", data }] }),
    });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    expect(await source.call(principal, "t", {})).toEqual({
      content: [{ type: "image", data: "[10000000 characters of data, not shown]" }],
    });
  });

  it("closes the connection when a call throws, and a failed close doesn't hide the result", async () => {
    const { connect, opened } = fakeConnection({
      callTool: async () => {
        throw new Error("network");
      },
    });
    const source = createMcpSource({ name: "s", connect, label: () => [] });
    await expect(source.call(principal, "t", {})).rejects.toThrow("network");
    expect(opened.closed).toBe(1);

    const flaky = fakeConnection({
      callTool: async () => ({ structuredContent: { ok: 1 } }),
      close: async () => {
        throw new Error("close failed");
      },
    });
    const other = createMcpSource({ name: "s", connect: flaky.connect, label: () => [] });
    expect(await other.call(principal, "t", {})).toEqual({ ok: 1 });
  });
});

describe("connecting over Streamable HTTP", () => {
  let server: Server | undefined;
  afterEach(
    () =>
      new Promise<void>((done) => {
        if (!server) return done();
        server.close(() => done());
        server.closeAllConnections();
      }),
  );

  /** Each call's `_meta`, as the server got it. */
  const metas: unknown[] = [];

  /** Stateless by default; with a session id generator, one session at a time. */
  async function serve(
    sessionIds?: () => string,
    {
      hangOnDelete = false,
      badOutputSchema = false,
      busyCalls = 0,
      oddTools = [] as never[],
      oddResult = false,
    } = {},
  ): Promise<{ url: URL; seen: { method: string; headers: IncomingHttpHeaders }[] }> {
    const seen: { method: string; headers: IncomingHttpHeaders }[] = [];
    let session: StreamableHTTPServerTransport | undefined;
    // The first `busyCalls` tool calls are answered 429 before the MCP server sees them (NIC-1906).
    let busy = busyCalls;
    server = createServer((req, res) => {
      void (async () => {
        seen.push({ method: req.method ?? "", headers: req.headers });
        let body: unknown;
        if (req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if ((body as { method?: string }).method === "tools/call" && busy > 0) {
            busy--;
            res.writeHead(429, { "retry-after": "0" }).end("slow down");
            return;
          }
        }
        if (hangOnDelete && req.method === "DELETE") return;
        if (session !== undefined) {
          void session.handleRequest(req, res, body);
          return;
        }
        const mcp = new McpServer({ name: "test", version: "1.0.0" });
        mcp.registerTool(
          "get_issue",
          {
            description: "Reads an issue.",
            inputSchema: { id: z.string() },
            annotations: { readOnlyHint: true },
          },
          async ({ id }, extra) => {
            metas.push(extra._meta);
            return { content: [{ type: "text", text: `issue ${id}` }] };
          },
        );
        if (oddResult) {
          // Written by hand: the SDK's server checks a result as its client does.
          const call = body as { method?: string; id?: number } | undefined;
          if (call?.method === "tools/call") {
            const link = {
              type: "resource_link",
              uri: "https://x.test/1",
              name: "one",
              annotations: { lastModified: "2026-12-24T10:00:00" },
            };
            const result = {
              _meta: null,
              structuredContent: null,
              content: [link, { type: "text", text: "issue 1" }],
            };
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
            return;
          }
        }
        if (badOutputSchema) {
          // A second tool whose output schema refers to a definition it doesn't have.
          mcp.server.removeRequestHandler("tools/list");
          mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: [
              {
                name: "get_issue",
                inputSchema: { type: "object" },
                annotations: { readOnlyHint: true },
              },
              {
                name: "broken",
                inputSchema: { type: "object" },
                outputSchema: { type: "object", properties: { a: { $ref: "#/definitions/A" } } },
              },
              ...oddTools,
            ],
            // As some servers end a list (NIC-2655).
            nextCursor: null as never,
          }));
        }
        const transport = new StreamableHTTPServerTransport(
          sessionIds === undefined ? {} : { sessionIdGenerator: sessionIds },
        );
        if (sessionIds === undefined) res.on("close", () => void transport.close());
        else session = transport;
        void mcp.connect(transport).then(() => transport.handleRequest(req, res, body));
      })();
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    return { url: new URL(`http://127.0.0.1:${port}/mcp`), seen };
  }

  it("lists and calls tools, sending the person's credential on every request", async () => {
    const { url, seen } = await serve();
    const source = createMcpSource({
      name: "linear",
      connect: () => connectHttp({ url, headers: { authorization: "Bearer t" }, timeoutMs: 5000 }),
      label: () => [],
    });
    const tools = await source.listTools(principal);
    expect(tools).toEqual([expect.objectContaining({ name: "get_issue", readOnly: true })]);
    expect(await source.call(principal, "get_issue", { id: "NIC-1" })).toEqual({
      content: [{ type: "text", text: "issue NIC-1" }],
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(({ headers }) => headers.authorization === "Bearer t")).toBe(true);
  });

  it("sends a call's meta in the request's _meta, and none when not given (NIC-1898)", async () => {
    const { url } = await serve();
    const connection = await connectHttp({
      url,
      headers: { authorization: "Bearer t" },
      timeoutMs: 5000,
    });
    try {
      metas.length = 0;
      await connection.callTool("get_issue", { id: "NIC-1" }, { idempotencyKey: "action-1" });
      await connection.callTool("get_issue", { id: "NIC-2" });
      expect(metas[0]).toMatchObject({ idempotencyKey: "action-1" });
      expect(metas[1] === undefined || !("idempotencyKey" in (metas[1] as object))).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("doesn't follow a redirect to another origin, so the credential stays with the server", async () => {
    const { url: elsewhere, seen } = await serve();
    const redirecting = createServer((_req, res) => {
      res.writeHead(307, { location: elsewhere.href }).end();
    });
    await new Promise<void>((done) => redirecting.listen(0, "127.0.0.1", done));
    try {
      const { port } = redirecting.address() as AddressInfo;
      // Another port is another origin.
      const url = new URL(`http://127.0.0.1:${port}/mcp`);
      await expect(
        connectHttp({ url, headers: { authorization: "Bearer t" }, timeoutMs: 5000 }),
      ).rejects.toThrow();
      expect(seen).toEqual([]);
    } finally {
      await new Promise<void>((done) => {
        redirecting.close(() => done());
        redirecting.closeAllConnections();
      });
    }
  });

  it("reports a 401 from the server as unauthorized, and another refusal not (NIC-1881)", async () => {
    for (const status of [401, 403]) {
      const refusing = createServer((_req, res) => {
        res.writeHead(status, { "content-type": "text/plain" }).end("no");
      });
      await new Promise<void>((done) => refusing.listen(0, "127.0.0.1", done));
      try {
        const { port } = refusing.address() as AddressInfo;
        const url = new URL(`http://127.0.0.1:${port}/mcp`);
        const error: unknown = await connectHttp({
          url,
          headers: { authorization: "Bearer revoked" },
          timeoutMs: 5000,
        }).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(isUnauthorized(error)).toBe(status === 401);
      } finally {
        await new Promise<void>((done) => {
          refusing.close(() => done());
          refusing.closeAllConnections();
        });
      }
    }
    expect(isUnauthorized(new Error("401"))).toBe(false);
  });

  it("lists the tools when one tool's output schema can't be compiled", async () => {
    const { url } = await serve(undefined, { badOutputSchema: true });
    const source = createMcpSource({
      name: "linear",
      connect: () => connectHttp({ url, headers: {}, timeoutMs: 5000 }),
      label: () => [],
    });
    expect((await source.listTools(principal)).map((t) => [t.name, t.readOnly])).toEqual([
      ["get_issue", true],
      ["broken", false],
    ]);
  });

  it("leaves out only the tools it can't read, and logs each name once (NIC-2240)", async () => {
    const inputSchema = { type: "object" };
    const oddTools = [
      { name: "any_output", inputSchema, outputSchema: { anyOf: [inputSchema] } },
      { name: "bad_input", inputSchema: { type: "object", properties: { a: true } } },
      { name: "null_text", description: null, inputSchema },
      { name: "a\nforged line", inputSchema: {} },
      "not a tool",
    ] as never[];
    const { url } = await serve(undefined, { badOutputSchema: true, oddTools });
    const source = createMcpSource({
      name: "acme",
      connect: () => connectHttp({ url, headers: {}, timeoutMs: 5000 }),
      label: () => [],
    });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const names = async () => (await source.listTools(principal)).map((t) => t.name);
    await expect(names()).resolves.toEqual(["get_issue", "broken", "any_output"]);
    await expect(names()).resolves.toEqual(["get_issue", "broken", "any_output"]);
    expect(warned.mock.calls.map(([, detail]) => detail as unknown)).toEqual([
      { source: "acme", tool: "bad_input" },
      { source: "acme", tool: "null_text" },
      { source: "acme", tool: "(no name)" },
    ]);
    warned.mockRestore();
  });

  it("ends the server's session when it closes", async () => {
    const { url, seen } = await serve(randomUUID);
    const connection = await connectHttp({ url, headers: {}, timeoutMs: 5000 });
    await connection.close();
    expect(seen.map(({ method }) => method)).toContain("DELETE");
  });

  it("gives up on a server that hangs after initialize, and aborts that request (NIC-2181)", async () => {
    let aborted = false;
    const hanging = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
        };
        if (body.method !== "initialize") {
          res.on("close", () => (aborted = true));
          return;
        }
        const result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1.0.0" },
        };
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      })();
    });
    await new Promise<void>((done) => hanging.listen(0, "127.0.0.1", done));
    try {
      const { port } = hanging.address() as AddressInfo;
      const url = new URL(`http://127.0.0.1:${port}/mcp`);
      await expect(connectHttp({ url, headers: {}, timeoutMs: 300 })).rejects.toThrow(
        "Connecting timed out",
      );
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      await new Promise<void>((done) => {
        hanging.close(() => done());
        hanging.closeAllConnections();
      });
    }
  });

  it("reads a result with a block that doesn't fit MCP's schema (NIC-2397)", async () => {
    const { url } = await serve(undefined, { oddResult: true });
    const connection = await connectHttp({ url, headers: {}, timeoutMs: 5000 });
    const result = await connection.callTool("get_issue", { id: "1" });
    await connection.close();
    expect(result.content).toHaveLength(2);
    expect(result.content?.[1]).toEqual({ type: "text", text: "issue 1" });
  });

  it("gives up on ending the session after a second, however long a request may take (NIC-2398)", async () => {
    const { url, seen } = await serve(randomUUID, { hangOnDelete: true });
    const connection = await connectHttp({ url, headers: {}, timeoutMs: 30_000 });
    const started = Date.now();
    await connection.close();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(seen.map(({ method }) => method)).toContain("DELETE");
  });

  it("sends a read again after a 429, and fails it when the 429s outlast the retries (NIC-1906)", async () => {
    const quiet = { log: () => undefined };
    for (const [busyCalls, ok] of [
      [RATE_LIMIT_RETRIES, true],
      [RATE_LIMIT_RETRIES + 1, false],
    ] as const) {
      const { url } = await serve(undefined, { busyCalls });
      const source = createMcpSource({
        name: "linear",
        connect: () => connectHttp({ url, headers: {}, timeoutMs: 5000, rateLimit: quiet }),
        label: () => [],
      });
      const reading = source.call(principal, "get_issue", { id: "NIC-1" });
      if (ok) {
        await expect(reading).resolves.toEqual({
          content: [{ type: "text", text: "issue NIC-1" }],
        });
      } else {
        await expect(reading).rejects.toThrow();
      }
      await new Promise<void>((done) => {
        server!.close(() => done());
        server!.closeAllConnections();
      });
      server = undefined;
    }
  });

  it("sends an approved write again after a 429, once, with its idempotency key (NIC-1906)", async () => {
    const { url } = await serve(undefined, { busyCalls: 1 });
    const writer = teamWriters([{ name: "linear", url, token: "read", writeToken: "write" }]).get(
      "linear",
    );
    const connection = await writer!();
    try {
      metas.length = 0;
      await expect(
        connection.callTool("get_issue", { id: "NIC-1" }, { idempotencyKey: "action-1" }),
      ).resolves.toMatchObject({ content: [{ type: "text", text: "issue NIC-1" }] });
      // The 429 never reached the tool, so the write ran once.
      expect(metas).toEqual([expect.objectContaining({ idempotencyKey: "action-1" })]);
    } finally {
      await connection.close();
    }
  });
});
