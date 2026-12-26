import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { MemoryTranscriptStore } from "../transcript.js";
import { AgentSdkHarness } from "./adapter.js";

/** How much input each request reports: plain, read from the cache, written to it. */
const INPUT = [
  [3, 0, 1000],
  [1, 1000, 500],
  [1, 1500, 20],
] as const;

let dir: string;
let api: Server;
let requests: number;

/**
 * A stand-in for the Messages API: each answer reads the file once more, and the last one files
 * the structured output.
 */
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-sdk-requests-"));
  await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  requests = 0;
  api = createServer((request, response) => {
    request.resume().on("end", () => {
      if (request.url?.startsWith("/v1/messages?") !== true && request.url !== "/v1/messages") {
        response.writeHead(404).end("{}");
        return;
      }
      const [input, read, write] = INPUT[Math.min(requests, INPUT.length - 1)]!;
      requests += 1;
      const done = requests >= INPUT.length;
      const id = String(requests);
      const send = (type: string, event: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`);
      const usage = {
        input_tokens: input,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
        output_tokens: 5,
      };
      const block = (index: number, content: object, delta: object) => {
        send("content_block_start", { index, content_block: content });
        send("content_block_delta", { index, delta });
        send("content_block_stop", { index });
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      send("message_start", {
        message: {
          id: `msg_${id}`,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      });
      // Two blocks, which the CLI prints as two lines with the same id.
      block(0, { type: "text", text: "" }, { type: "text_delta", text: "Looking." });
      block(
        1,
        {
          type: "tool_use",
          id: `toolu_${id}`,
          name: done ? "StructuredOutput" : "Read",
          input: {},
        },
        {
          type: "input_json_delta",
          partial_json: JSON.stringify(done ? { findings: [] } : { file_path: join(dir, "a.ts") }),
        },
      );
      send("message_delta", {
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      send("message_stop", {});
      response.end();
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

// The real Claude Code the SDK comes with, against the API above: no model is called. No time
// limit of its own (0), since how long the CLI takes to start says nothing here.
it(
  "counts the real CLI's requests and their sizes as the API reported them",
  { timeout: 0 },
  async () => {
    const harness = new AgentSdkHarness({
      transcripts: new MemoryTranscriptStore(),
      env: {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "not-a-key-0123456789",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      },
      tmpRoot: dir,
    });
    const result = await harness.run({
      prompt: "Review a.ts.",
      cwd: dir,
      schema: z.object({ findings: z.array(z.string()) }),
      model: "claude-sonnet-5-6",
      timeoutMs: 30 * 60_000,
    });
    expect(requests).toBe(3);
    expect(result.usage).toMatchObject({
      inputTokens: 5,
      cacheReadTokens: 2500,
      cacheWriteTokens: 1520,
      outputTokens: 15,
      modelCalls: 3,
      firstRequestTokens: 1003,
      largestContextTokens: 1521,
    });
  },
);
