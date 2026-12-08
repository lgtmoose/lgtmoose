import { describe, expect, it } from "vitest";
import { RunnerInputSchema } from "./input.js";
import { MINIMAL_PATH, OutputBuffer, appEnvironment, sanitize } from "./process.js";
import { REDACTED, createRedactor } from "./redact.js";

describe("createRedactor", () => {
  it("redacts long values anywhere, even inside other text", () => {
    const redactor = createRedactor(["s3cr3t-token-value"]);
    expect(redactor.text("Bearer s3cr3t-token-valueXYZ")).toBe(`Bearer ${REDACTED}XYZ`);
  });

  it("redacts short values only as whole tokens", () => {
    const redactor = createRedactor(["abc12", "on"]);
    expect(redactor.text("key=abc12; xabc12 abc12y button on")).toBe(
      `key=${REDACTED}; xabc12 abc12y button ${REDACTED}`,
    );
  });

  it("redacts the URL-encoded and JSON-escaped forms, and each line of a multi-line value", () => {
    const value = 'p@ss word/"quoted"\nsecond-line-of-key';
    const redactor = createRedactor([value]);
    expect(redactor.text(`?k=${encodeURIComponent(value)}`)).toBe(`?k=${REDACTED}`);
    expect(redactor.text(JSON.stringify({ k: value }))).toBe(`{"k":"${REDACTED}"}`);
    expect(redactor.text("line: second-line-of-key")).toBe(`line: ${REDACTED}`);
  });

  it("redacts the longer of two overlapping values whole", () => {
    const redactor = createRedactor(["abcdef", "abcdefghij"]);
    expect(redactor.text("abcdefghij")).toBe(REDACTED);
  });

  it("redacts every string in a JSON value and leaves the rest alone", () => {
    const redactor = createRedactor(["hunter22"]);
    expect(redactor.deep({ a: ["x hunter22", 3, true, null], b: { c: "hunter22" } })).toEqual({
      a: [`x ${REDACTED}`, 3, true, null],
      b: { c: REDACTED },
    });
  });

  it("ignores empty values", () => {
    expect(createRedactor(["", "  "]).text("a b")).toBe("a b");
  });
});

describe("OutputBuffer", () => {
  it("keeps the first and last halves of the cap and counts what it dropped", () => {
    const buffer = new OutputBuffer(10);
    buffer.write(Buffer.from("0123456789"));
    buffer.write(Buffer.from("abcdefghij"));
    expect(buffer.bytes).toBe(20);
    expect(buffer.truncated).toBe(true);
    expect(buffer.text()).toBe("01234\n[... 10 bytes dropped ...]\nfghij");
  });

  it("keeps everything under the cap", () => {
    const buffer = new OutputBuffer(100);
    buffer.write(Buffer.from("hello "));
    buffer.write(Buffer.from("world"));
    expect(buffer.truncated).toBe(false);
    expect(buffer.text()).toBe("hello world");
  });

  it("strips terminal escapes and control characters", () => {
    expect(sanitize("\u001B[31mred\u001B[0m\r\nok\u0007")).toBe("red\nok");
  });
});

describe("appEnvironment", () => {
  it("is exactly the given variables plus a minimal PATH", () => {
    expect(appEnvironment({ A: "1" })).toEqual({ A: "1", PATH: MINIMAL_PATH });
  });
});

describe("RunnerInputSchema", () => {
  const input = {
    version: 1,
    checkoutDir: "/work/checkout",
    app: { start: "npm start", baseUrl: "http://127.0.0.1:3000" },
    ready: { url: "/health", timeoutMs: 30_000 },
    env: { API_KEY: "x" },
    scenarios: { version: 1, scenarios: [] },
  };

  it("fills in the default limits", () => {
    const parsed = RunnerInputSchema.parse(input);
    expect(parsed.limits).toMatchObject({ stepTimeoutMs: 10_000, maxScreenshots: 10 });
  });

  it.each([
    ["a non-loopback base URL", { app: { ...input.app, baseUrl: "http://example.com" } }],
    ["a base URL with a path", { app: { ...input.app, baseUrl: "http://127.0.0.1:3000/app" } }],
    ["a cwd outside the checkout", { app: { ...input.app, cwd: "../other" } }],
    ["a relative checkout", { checkoutDir: "checkout" }],
    ["both ready checks", { ready: { url: "/", port: 3000, timeoutMs: 1000 } }],
    ["a bad variable name", { env: { "A-B": "x" } }],
    ["an unknown field", { network: "any" }],
    ["a step timeout over the ceiling", { limits: { stepTimeoutMs: 10 * 60_000 } }],
  ])("refuses %s", (_name, change) => {
    expect(RunnerInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
  });
});
