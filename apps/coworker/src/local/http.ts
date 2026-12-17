import type { IncomingMessage, ServerResponse } from "node:http";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

/**
 * The chat service's HTTP front under Docker Compose (NIC-1922): each request becomes the event
 * API Gateway gives the chat Lambda, so the chat handler runs unchanged.
 *
 * The public origin is the configured host, never the request's own Host header: the handler
 * builds the Slack manifest's URLs, connect links and App Home links from it, and the admin and
 * connect pages check a browser's `Origin` against it, so a forged Host header must not change it.
 */

/** The largest request body taken. Slack's events and clicks are far smaller. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** How long a request may take to arrive in full, so a slow client can't hold a connection. */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The public host from `COWORKER_PUBLIC_HOST`: a host name, with a port if not 443, and nothing
 * else. Throws for anything else, such as a scheme or a path, so a URL pasted in fails at start.
 */
export function publicHost(value: string | undefined): string {
  if (
    value === undefined ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/.test(value)
  ) {
    throw new Error(
      "COWORKER_PUBLIC_HOST must be the host Slack reaches the coworker on, such as coworker.example.com, with no scheme or path",
    );
  }
  return value.toLowerCase();
}

/** The request's body was over `MAX_BODY_BYTES`. */
export class BodyTooLargeError extends Error {
  override readonly name = "BodyTooLarge";
}

/** Reads the whole body, refusing one over `maxBytes` as soon as it passes it. */
export async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) throw new BodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * The event API Gateway's HTTP API would give the chat Lambda for this request. Header names are
 * lower case, as the HTTP API sends them; a repeated header is joined with commas, and cookies with
 * `; `. The body goes base64-encoded, so its bytes reach the handler exactly as sent.
 */
export function toChatEvent(
  request: Pick<IncomingMessage, "method" | "url" | "headers">,
  body: Buffer,
  host: string,
): APIGatewayProxyEventV2 {
  const url = new URL(request.url ?? "/", "http://placeholder");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers[name.toLowerCase()] = Array.isArray(value)
      ? value.join(name.toLowerCase() === "cookie" ? "; " : ", ")
      : value;
  }
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    requestContext: {
      domainName: host,
      http: { method: request.method ?? "GET", path: url.pathname },
    },
    body: body.toString("base64"),
    isBase64Encoded: true,
  } as unknown as APIGatewayProxyEventV2;
}

/** Writes the handler's result as the HTTP API would. */
export function writeResult(
  response: ServerResponse,
  result: APIGatewayProxyStructuredResultV2,
): void {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(result.headers ?? {})) headers[name] = String(value);
  if (result.cookies !== undefined && result.cookies.length > 0) {
    headers["set-cookie"] = [...result.cookies];
  }
  response.writeHead(result.statusCode ?? 200, headers);
  const body = result.body ?? "";
  response.end(result.isBase64Encoded === true ? Buffer.from(body, "base64") : body);
}

/** A request listener that serves `handle` from `host`'s public origin. */
export function chatListener(
  handle: (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>,
  host: string,
  maxBodyBytes: number = MAX_BODY_BYTES,
) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let body: Buffer;
    try {
      body = await readBody(request, maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        response.writeHead(413, { connection: "close" }).end();
        request.destroy();
        return;
      }
      response.writeHead(400).end();
      return;
    }
    try {
      writeResult(response, await handle(toChatEvent(request, body, host)));
    } catch (error) {
      console.error(
        "coworker: the chat service couldn't answer a request",
        error instanceof Error ? error.name : typeof error,
      );
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  };
}
