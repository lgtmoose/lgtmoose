import { Agent, request as httpRequest, createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { afterEach, describe, expect, it } from "vitest";

import { createChatHandler, MANIFEST_ROUTE } from "../chat-lambda.js";
import { localChatDeps, startChatService } from "./chat-main.js";
import { chatListener, MAX_BODY_BYTES, publicHost } from "./http.js";

const HOST = "coworker.example.com";
let server: Server | undefined;

afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  server = undefined;
});

/** Serves `listener` on a free port and returns its port. */
async function serve(listener: ReturnType<typeof chatListener>): Promise<number> {
  server = createServer((request, response) => void listener(request, response));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** Sends a request and returns its status, headers and body. */
function send(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string | string[]> },
  body?: Buffer | string,
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

describe("the Compose chat service's HTTP front (NIC-1922)", () => {
  it("takes only a bare host for the public origin", () => {
    expect(publicHost("Coworker.Example.com")).toBe("coworker.example.com");
    expect(publicHost("coworker.example.com:8443")).toBe("coworker.example.com:8443");
    for (const value of [
      undefined,
      "",
      "https://coworker.example.com",
      "coworker.example.com/slack",
      "coworker.example.com:",
      "user@coworker.example.com",
      "-coworker.example.com",
      "coworker example.com",
      // A browser's Origin never names 443, so the admin and connect pages would refuse every post.
      "coworker.example.com:443",
      "coworker.example.com:0",
      "coworker.example.com:99999",
    ]) {
      expect(() => publicHost(value)).toThrow("COWORKER_PUBLIC_HOST");
    }
  });

  it("builds the manifest's URLs from the configured host, never the request's Host header", async () => {
    const handle = createChatHandler(localChatDeps({ COWORKER_SECRETS_DIR: "/nonexistent" }));
    const port = await serve(chatListener(handle, HOST));
    const answer = await send(port, {
      path: MANIFEST_ROUTE,
      headers: { host: "attacker.example", "x-forwarded-host": "attacker.example" },
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toContain(`https://${HOST}/`);
    expect(answer.body).not.toContain("attacker");
  });

  it("passes the body on byte for byte, with the headers as the HTTP API sends them", async () => {
    const seen: APIGatewayProxyEventV2[] = [];
    const port = await serve(
      chatListener(async (event) => {
        seen.push(event);
        return { statusCode: 200, body: "ok" };
      }, HOST),
    );
    // A body with bytes that aren't text, and a form body Slack would sign as sent.
    const body = Buffer.concat([
      Buffer.from("payload=%7B%22a%22%3A1%7D&x=caf\u00e9 "),
      Buffer.from([0xff, 0x00, 0x0a]),
    ]);
    const answer = await send(
      port,
      {
        method: "POST",
        path: "/slack/events?a=1&b=2",
        headers: {
          "X-Slack-Signature": "v0=abc",
          "X-Slack-Request-Timestamp": "1700000000",
          cookie: "a=1",
          host: "attacker.example",
        },
      },
      body,
    );
    expect(answer).toMatchObject({ status: 200, body: "ok" });
    const event = seen[0]!;
    expect(Buffer.from(event.body!, "base64").equals(body)).toBe(true);
    expect(event.isBase64Encoded).toBe(true);
    expect(event.rawPath).toBe("/slack/events");
    expect(event.rawQueryString).toBe("a=1&b=2");
    expect(event.requestContext.http.method).toBe("POST");
    expect(event.requestContext.domainName).toBe(HOST);
    expect(event.headers).toMatchObject({
      "x-slack-signature": "v0=abc",
      "x-slack-request-timestamp": "1700000000",
      cookie: "a=1",
    });
  });

  it("passes the path raw, as API Gateway does, and refuses a target with no single leading slash (NIC-1924)", async () => {
    const seen: { path: string; query: string }[] = [];
    const port = await serve(
      chatListener(async (event) => {
        seen.push({ path: event.rawPath, query: event.rawQueryString });
        return { statusCode: 404, body: "" };
      }, HOST),
    );
    for (const path of ["/\\x/admin", "/a/../admin", "/admin?code=1&state=a?b"]) {
      expect((await send(port, { path })).status).toBe(404);
    }
    expect(seen).toEqual([
      { path: "/\\x/admin", query: "" },
      { path: "/a/../admin", query: "" },
      { path: "/admin", query: "code=1&state=a?b" },
    ]);
    for (const path of ["//x/admin", "http://other.example/admin"]) {
      expect((await send(port, { path })).status).toBe(400);
    }
    expect(seen).toHaveLength(3);
  });

  it("refuses a body over the limit without calling the handler", async () => {
    let calls = 0;
    const port = await serve(
      chatListener(
        async () => {
          calls += 1;
          return { statusCode: 200, body: "" };
        },
        HOST,
        1024,
      ),
    );
    // Declared too large, and sent in chunks with no length.
    expect((await send(port, { method: "POST" }, Buffer.alloc(2048))).status).toBe(413);
    expect(
      (
        await send(
          port,
          { method: "POST", headers: { "transfer-encoding": "chunked" } },
          Buffer.alloc(4096),
        )
      ).status,
    ).toBe(413);
    expect(calls).toBe(0);
    expect(MAX_BODY_BYTES).toBe(1024 * 1024);
  });

  it("writes the handler's status, headers and cookies, and a 500 for a handler that throws", async () => {
    let fail = false;
    const port = await serve(
      chatListener(async () => {
        if (fail) throw new Error("secret-detail");
        return {
          statusCode: 302,
          headers: { location: "https://slack.com/openid" },
          cookies: ["a=1; Secure; HttpOnly", "b=2; Secure"],
          body: "",
        };
      }, HOST),
    );
    const answer = await send(port, { path: "/admin" });
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBe("https://slack.com/openid");
    expect(answer.headers["set-cookie"]).toEqual(["a=1; Secure; HttpOnly", "b=2; Secure"]);
    fail = true;
    const failed = await send(port, { path: "/admin" });
    expect(failed).toMatchObject({ status: 500, body: "" });
  });

  it("on a stop, closes the connection of a request under way once it ends, and then stops", async () => {
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, resolve));
    const port = (free.address() as AddressInfo).port;
    await new Promise((resolve) => free.close(resolve));

    const service = startChatService({
      COWORKER_PUBLIC_HOST: HOST,
      COWORKER_PORT: String(port),
      COWORKER_SECRETS_DIR: "/nonexistent",
    });
    await new Promise((resolve) => service.server.once("listening", resolve));
    const closed = new Promise((resolve) => service.server.once("close", resolve));
    const agent = new Agent({ keepAlive: true });
    const get = () =>
      new Promise<string | undefined>((resolve, reject) => {
        const req = httpRequest({ port, path: MANIFEST_ROUTE, agent }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.headers.connection));
        });
        req.on("error", reject);
        req.end();
      });

    expect(await get()).toBe("keep-alive");
    // The stop comes while a request is under way: its connection closes when it ends, and the
    // server then stops, rather than keeping the connection for the next request.
    service.server.once("request", () => service.stop());
    expect(await get()).toBe("close");
    await closed;
    agent.destroy();
  });
});
