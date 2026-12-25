import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { SQSClient } from "@aws-sdk/client-sqs";
import { afterEach, describe, expect, it } from "vitest";

import { CHAT_QUEUE_SEND_TIMEOUT_MS, queueSender } from "./queue-sender.js";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** An SQS endpoint that answers the first `answers` requests, then takes requests and is silent. */
async function sqsServer(answers: number) {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      bodies.push(body);
      if (bodies.length > answers) return;
      response.setHeader("content-type", "application/x-amz-json-1.0");
      // The client checks the hash of the body it sent.
      const sent = (JSON.parse(body) as { MessageBody: string }).MessageBody;
      const MD5OfMessageBody = createHash("md5").update(sent).digest("hex");
      response.end(JSON.stringify({ MessageId: "m1", MD5OfMessageBody }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new SQSClient({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  closers.push(() => {
    client.destroy();
    server.closeAllConnections();
    server.close();
  });
  return { client, bodies };
}

describe("queueSender (NIC-2463)", () => {
  it("sends the body to the queue", async () => {
    const { client, bodies } = await sqsServer(1);
    await queueSender(client)("https://sqs.test/1/turns", "wake");
    expect(JSON.parse(bodies[0]!)).toMatchObject({
      QueueUrl: "https://sqs.test/1/turns",
      MessageBody: "wake",
    });
  });

  it("gives up on a kept connection that no longer answers", async () => {
    const { client, bodies } = await sqsServer(1);
    const send = queueSender(client, 200);
    await send("https://sqs.test/1/turns", "wake");
    const started = performance.now();
    await expect(send("https://sqs.test/1/turns", "wake")).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(bodies).toHaveLength(2);
  });

  it("leaves the chat endpoint time to answer Slack within three seconds", () => {
    expect(CHAT_QUEUE_SEND_TIMEOUT_MS).toBeLessThanOrEqual(1500);
  });
});
