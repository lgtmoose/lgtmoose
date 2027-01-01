import { isDeepStrictEqual } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { LabelledField, Principal, ToolDescriptor } from "../contracts/index.js";
import { failingCutStreams } from "./cut-stream.js";
import type { ToolSource } from "./gateway.js";
import { withoutNullMeta } from "./null-meta.js";
import { retryOn429, type RetryOn429Options } from "./rate-limit.js";

/** A tool as an MCP server lists it: the parts the gateway reads. */
export interface McpTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?:
    | {
        readonly readOnlyHint?: boolean | undefined;
        readonly destructiveHint?: boolean | undefined;
      }
    | undefined;
}

/** A tool call's result as an MCP server sends it: the parts the gateway reads. */
export interface McpCallResult {
  readonly isError?: boolean | null | undefined;
  readonly structuredContent?: unknown;
  readonly content?: readonly unknown[] | null | undefined;
}

/**
 * The server answered a call with an error: `isError`, or a protocol error with its code, as older
 * MCP specs ask for with invalid arguments. Its name tells that from a failed request in the log.
 */
export class ToolReportedError extends Error {
  override readonly name = "ToolReportedError";
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** One open connection to an MCP server, for one person. */
export interface McpConnection {
  listTools(cursor: string | undefined): Promise<{
    readonly tools: readonly McpTool[];
    /** The names of the page's tools that can't be read, "(no name)" for one without a usable name. */
    readonly unreadable?: readonly string[] | undefined;
    readonly nextCursor?: string | undefined;
  }>;
  /**
   * Calls a tool. `meta`, when given, goes in the request's `_meta`, such as an approved write's
   * idempotency key (NIC-1898), which a server may read or ignore.
   */
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    meta?: Readonly<Record<string, string>>,
  ): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface McpSourceConfig {
  /** The source's short name, the prefix of its tools' gateway names: `linear`, `sentry`. */
  readonly name: string;
  /** Opens a connection for this person, with the credential the source uses for them. */
  connect(principal: Principal): Promise<McpConnection>;
  /** Labels each field of a result. The label comes from the source, never from the model. */
  label(principal: Principal, tool: string, result: unknown): readonly LabelledField[];
}

/** A server that pages its tool list past this many pages is cut off there. */
export const MAX_TOOL_PAGES = 20;

/**
 * A tool source backed by an MCP server. Each call opens a connection for the person and closes it.
 *
 * A tool is read-only only when the server marks it `readOnlyHint: true` and not
 * `destructiveHint: true`; anything else, an unmarked tool included, is treated as a write, which
 * the gateway refuses. A call the server answers with `isError` throws, so the gateway reports it
 * as `tool-failed`. A result is the server's `structuredContent` when it sends only that, else its
 * `content` blocks, as `{ content }`, with any `structuredContent` beside them (NIC-2397).
 *
 * A tool that doesn't fit MCP's schema is left out, and its name logged once, so it doesn't hide
 * the source's other tools (NIC-2240).
 */
export function createMcpSource(config: McpSourceConfig): ToolSource {
  const reported = new Set<string>();
  return {
    name: config.name,

    async listTools(principal) {
      return withConnection(config, principal, async (connection) => {
        const tools: ToolDescriptor[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          const listed = await connection.listTools(cursor);
          tools.push(...listed.tools.map(describeTool));
          for (const tool of listed.unreadable ?? []) {
            if (reported.has(tool)) continue;
            reported.add(tool);
            console.warn("coworker: left out a tool whose description doesn't fit MCP's schema", {
              source: config.name,
              tool,
            });
          }
          cursor = listed.nextCursor;
          if (cursor === undefined || cursor === "") break;
        }
        return tools;
      });
    },

    async call(principal, tool, args) {
      return withConnection(config, principal, async (connection) => {
        const message = `The tool ${tool} reported an error.`;
        const result = await connection.callTool(tool, args).catch((error: unknown) => {
          throw isAnswer(error) ? new ToolReportedError(message, error.code) : error;
        });
        if (result.isError === true) throw new ToolReportedError(message);
        return readableResult(result);
      });
    },

    label: (principal, tool, result) => config.label(principal, tool, result),
  };
}

/**
 * What the model can read of a result: its text, its structured content, then its other blocks, since
 * a long result is cut at the end. MCP asks a server to repeat its structured content as JSON text,
 * so that text is left out (`repeats`); other text, such as "only the first 50 are listed", is kept.
 */
function readableResult({ structuredContent, content }: McpCallResult): unknown {
  const blocks = content ?? [];
  const structured = structuredContent ?? undefined;
  if (structured === undefined) return { content: blocks.map(withoutBytes) };
  const texts = blocks.filter((block) => textOf(block) !== undefined);
  const text = repeats(texts, structured)
    ? []
    : texts.filter((block) => !repeats([block], structured));
  const others = blocks.filter((block) => textOf(block) === undefined);
  if (text.length + others.length === 0) return fieldsOf(structured);
  return {
    ...(text.length > 0 && { content: text.map(withoutBytes) }),
    structuredContent: fieldsOf(structured),
    ...(others.length > 0 && { otherContent: others.map(withoutBytes) }),
  };
}

/** The text of a text block, or of a text file embedded in one. */
function textOf(block: unknown): string | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  if ("text" in block && typeof block.text === "string") return block.text;
  return "resource" in block ? textOf(block.resource) : undefined;
}

/**
 * Whether these blocks' texts are the structured content again, as JSON. Some servers wrap a list or
 * a string as `{ result }` there, and send the bare value as text, or a block for each item of the
 * list (NIC-2414). A file's text never counts: its block also has the file's address.
 */
function repeats(blocks: readonly unknown[], structured: unknown): boolean {
  const { result, ...rest } = Object(structured) as { result?: unknown };
  const wrapped = result !== undefined && Object.keys(rest).length === 0;
  const same = (block: unknown, value: unknown): boolean => {
    const text = Object(block).resource === undefined ? textOf(block) : undefined;
    return text !== undefined && (text === value || isDeepStrictEqual(parsed(text), value));
  };
  if (blocks.length === 1 && (same(blocks[0], structured) || (wrapped && same(blocks[0], result))))
    return true;
  return (
    wrapped &&
    Array.isArray(result) &&
    blocks.length > 0 &&
    blocks.length === result.length &&
    blocks.every((block, i) => same(block, result[i]))
  );
}

/** The value of a JSON text; undefined for any other text. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Bytes shorter than this do no harm. */
const MIN_BYTES_CHARS = 1000;

/**
 * Whether a string is a picture's or file's bytes: a `data:` address, or base64, in one run or in the
 * long lines it is wrapped to, so a list of ids isn't taken for it. No pattern here can backtrack
 * over the whole string, which may be many megabytes.
 */
function isBytes(value: string): boolean {
  if (value.length < MIN_BYTES_CHARS) return false;
  const start = value.slice(0, MIN_BYTES_CHARS);
  if (/^data:(?:[\w.+/-]*(?:;[^,\s]*)?|[^,]*;\s*base64),/i.test(start)) return true;
  const firstLine = value.search(/[\r\n]/);
  return (firstLine === -1 || firstLine >= 60) && !/[^\w+/=\r\n-]/.test(value);
}

/** The block with any bytes in it, wherever they are, replaced by a note: they'd crowd out the text. */
function withoutBytes(block: unknown): unknown {
  return JSON.parse(JSON.stringify(block), (key, value: unknown) => {
    if (typeof value !== "string") return value;
    if (key === "text") return withoutFiles(value);
    return isBytes(value) ? notShown(value) : value;
  });
}

const notShown = (value: string) => `[${String(value.length)} characters of data, not shown]`;

/** A file in a source's own fields is at least this long: a page's cursor may be base64 too. */
const MIN_FILE_CHARS = 5000;

/**
 * JSON text with each string in it that is only a file's base64 replaced by a note (NIC-2648), but
 * not encoded text, such as a mail. It is never parsed, so everything else stays as written, and
 * JSON inside a string is read too.
 */
function withoutFiles(json: string): string {
  if (!/"[^"]{5000}/.test(json)) return json;
  // Some JSON writers escape a quote, a slash, a plus or an equals sign.
  const parts = json.split(/("|(?<!\\)\\+u0022)/).map((part, i) => {
    if (i === 0 || part.length < MIN_FILE_CHARS) return part;
    // What escapes the quote that ends it, in JSON inside a string.
    const end = /\\*$/.exec(part.slice(-20))?.[0] ?? "";
    const value = part.slice(0, part.length - end.length);
    const base64 = unwrapped(
      value.replace(/(?<!\\)\\+(?:\/|u(002[bf]|003d))/gi, (_, code: string | undefined) =>
        String.fromCharCode(parseInt(code ?? "002f", 16)),
      ),
    );
    if (base64.length < MIN_FILE_CHARS || /[^\w+/=-]|^[^a-z]*$|^[^A-Z]*$/.test(base64)) return part;
    // Unlike hex or a gene, base64 has both cases. A file has a zero byte, but an SVG has none.
    const isText = !/^data:image/i.test(value) && !Buffer.from(base64, "base64").includes(0);
    return isText ? part : notShown(base64) + end;
  });
  return parts.join("");
}

/** How the base64 of a PNG, JPEG, GIF, WebP, PDF, ZIP (an Office file too) or gzip file starts. */
const FILE_START = /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|JVBERi0|UEsDB|H4sI)/;

/** What a `data:` URL of base64 starts with. */
const DATA_URL = /^data:[^,]{0,200};\s*base64,/i;

/** The lengths of line that encoders break base64 into. */
const LINE_CHARS = [60, 64, 72, 76];

/**
 * A file's base64, without what its `data:` URL starts with and the escaped line breaks that encoders
 * put in the whole string or after that start (NIC-2687). Text in lines that doesn't start as a known
 * file may be ids, and base64 that isn't whole has something else below it: both stay.
 */
function unwrapped(value: string): string {
  const whole = oneLine(value);
  const data = whole.replace(DATA_URL, "");
  const base64 = oneLine(data);
  if (whole === value && base64 === data) return data;
  const isWhole = base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64);
  return isWhole && FILE_START.test(base64) ? base64 : value;
}

/**
 * Lines of one length joined, the last maybe shorter. When most start as a file does they may be ids,
 * one on each, and ones of differing lengths hold something else too: they stay as they are. A few
 * may start so within one file, as a ZIP has a header for each file in it.
 */
function oneLine(text: string): string {
  const lines = text.split(/(?<!\\)\\+[nr]/).filter((line) => line !== "");
  const [first = "", ...rest] = lines;
  const isWrapped =
    // All on one line, maybe with a break at its end.
    rest.length === 0 ||
    (LINE_CHARS.includes(first.length) &&
      rest.filter((line) => FILE_START.test(line)).length < rest.length / 2 &&
      rest.slice(0, -1).every((line) => line.length === first.length) &&
      (rest.at(-1)?.length ?? 0) <= first.length);
  return isWrapped ? lines.join("") : text;
}

function fieldsOf(structured: unknown): unknown {
  const json = JSON.stringify(structured);
  const clean = withoutFiles(json);
  return clean === json ? structured : JSON.parse(clean);
}

/** Whether the server answered with a protocol error. The SDK makes the other two codes itself. */
function isAnswer(error: unknown): error is McpError {
  const own: number[] = [ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed];
  return error instanceof McpError && !own.includes(error.code);
}

async function withConnection<T>(
  config: McpSourceConfig,
  principal: Principal,
  use: (connection: McpConnection) => Promise<T>,
): Promise<T> {
  const connection = await config.connect(principal);
  try {
    return await use(connection);
  } finally {
    await connection.close().catch(() => undefined);
  }
}

function describeTool(tool: McpTool): ToolDescriptor {
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
    readOnly: tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true,
  };
}

/**
 * Whether the server answered a request with 401 (NIC-1881). The SDK, given no auth provider, throws
 * a `StreamableHTTPError` with the status as its code, from `connect` and from each request.
 */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 401;
}

/** The parts of a listed tool the gateway reads. What else the server sends isn't checked. */
const ListedToolSchema = ToolSchema.pick({
  name: true,
  description: true,
  inputSchema: true,
  annotations: true,
});
const ListedPageSchema = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().nullish(),
});
/**
 * A call's result, its blocks unchecked: the SDK's `callTool` refuses the whole result for one block
 * that doesn't fit, such as a link whose date has no time zone, or for a null (NIC-2397).
 */
const CallResultSchema = z.object({
  isError: z.boolean().nullish(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.unknown()).nullish(),
});
const ToolNameSchema = z.object({ name: z.string().regex(/^[\w.-]{1,128}$/) });

/**
 * How long ending a session may take. The result is there by then, and waits for it, once for the
 * tool list and once for the call (NIC-2398). A session not ended is left to the server's expiry.
 */
const MAX_CLOSE_MS = 1000;

export interface HttpConnectionOptions {
  /** The server's Streamable HTTP endpoint. */
  readonly url: URL;
  /** Request headers, such as `Authorization`, for this person's credential. */
  readonly headers: Readonly<Record<string, string>>;
  /** How long connecting may take in all, and then each request. */
  readonly timeoutMs: number;
  /** How a 429 is waited out (`retryOn429`); tests pass their own clock. */
  readonly rateLimit?: RetryOn429Options;
}

/**
 * Opens a connection over Streamable HTTP with the MCP SDK. Redirects are followed only within the
 * server's origin (the SDK's default), so the credential isn't sent to another host. Closing it ends
 * the server's session, waiting at most `MAX_CLOSE_MS` for the server. A connect that fails leaves its
 * session to the server's own expiry. `timeoutMs` bounds connecting as a whole, since the SDK sends
 * a notification after `initialize` with no time limit of its own (NIC-2181), and then each request. A request the server answers 429 is sent again after
 * a short wait, at most twice (`retryOn429`, NIC-1906). A wait that would end past `timeoutMs` isn't
 * made, so a request isn't sent again after its call has failed, and closing the connection ends a
 * wait without sending again.
 */
export async function connectHttp(options: HttpConnectionOptions): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(options.url, {
    requestInit: { headers: { ...options.headers } },
    redirectPolicy: "same-origin",
    fetch: failingCutStreams(
      withoutNullMeta(retryOn429(fetch, { budgetMs: options.timeoutMs, ...options.rateLimit })),
    ),
  });
  const client = new Client({ name: "lgtmoose-coworker", version: "0.0.0" });
  const request = { timeout: options.timeoutMs };
  let connecting: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(transport, request),
      new Promise<never>((_resolve, reject) => {
        connecting = setTimeout(
          () => reject(new McpError(ErrorCode.RequestTimeout, "Connecting timed out")),
          options.timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    // Aborts a request still under way.
    await client.close().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(connecting);
  }
  return {
    async listTools(cursor) {
      // Sent as a plain request, and each tool checked alone: the SDK's `listTools` refuses the
      // whole page for one tool that doesn't fit, or whose `outputSchema`, which the gateway
      // doesn't use, it can't compile.
      const page = await client.request(
        { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
        ListedPageSchema,
        request,
      );
      const tools: McpTool[] = [];
      const unreadable: string[] = [];
      for (const listed of page.tools) {
        const tool = ListedToolSchema.safeParse(listed);
        if (tool.success) tools.push(tool.data);
        else unreadable.push(ToolNameSchema.safeParse(listed).data?.name ?? "(no name)");
      }
      return { tools, unreadable, nextCursor: page.nextCursor ?? undefined };
    },
    async callTool(name, args, meta) {
      return client.request(
        {
          method: "tools/call",
          params: {
            name,
            arguments: { ...args },
            ...(meta === undefined ? {} : { _meta: { ...meta } }),
          },
        },
        CallResultSchema,
        request,
      );
    },
    async close() {
      // Ends the server's session (an HTTP DELETE) before the client aborts its requests. The
      // DELETE gets `MAX_CLOSE_MS`; then closing the client aborts it, or its wait after a 429.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        transport.terminateSession().catch(() => undefined),
        new Promise((done) => (timer = setTimeout(done, MAX_CLOSE_MS))),
      ]);
      clearTimeout(timer);
      await client.close();
    },
  };
}
