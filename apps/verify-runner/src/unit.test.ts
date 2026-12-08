import { describe, expect, it } from "vitest";
import { RunnerInputSchema } from "./input.js";
import { MINIMAL_PATH, OutputBuffer, appEnvironment, spawnErrorMessage } from "./process.js";
import { REDACTED, createRedactor } from "./redact.js";
import { cut, sanitize } from "./text.js";

const KEY = "top secret/key-ABCDEFGHIJKLMNOP";

/** Every way the tests expect a value to be written, encoded or not. */
function encodedForms(value: string): string[] {
  const base64 = Buffer.from(value).toString("base64").replace(/=+$/, "");
  return [
    value,
    encodeURIComponent(value),
    encodeURI(value),
    encodeURIComponent(value).replace(/%20/g, "+"),
    value.replace(/ /g, "%20"),
    base64,
    base64.replace(/\+/g, "-").replace(/\//g, "_"),
    value
      .split("")
      .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
    JSON.stringify(value).slice(1, -1),
  ];
}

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

  it.each(encodedForms(KEY).map((form) => [form]))("redacts the value written as %s", (form) => {
    const redactor = createRedactor([KEY]);
    const out = redactor.text(`GET http://127.0.0.1:4100/api?k=${form}&x=1 done`);
    for (const leak of encodedForms(KEY)) expect(out).not.toContain(leak);
    expect(out).toContain(REDACTED);
    expect(out).toMatch(/^GET http:\/\/127\.0\.0\.1:4100\/api\?k=.*&x=1 done$/);
  });

  it("redacts a partly percent-encoded value and a mixed form", () => {
    const redactor = createRedactor([KEY]);
    expect(redactor.text("a=top%20secret%2Fkey-ABCDEFGHIJKLMNOP;b")).toBe(`a=${REDACTED};b`);
    expect(redactor.text("a=top+secret/key-%41BCDEFGHIJKLMNOP")).toBe(`a=${REDACTED}`);
  });

  it("redacts base64 of a value inside longer base64 text, at every alignment", () => {
    const redactor = createRedactor([KEY]);
    for (const prefix of ["", "x", "xy", "xyz"]) {
      const encoded = Buffer.from(`${prefix}${KEY}trailing`).toString("base64");
      const core = Buffer.from(KEY).toString("base64").slice(4, 20);
      expect(redactor.text(encoded), prefix).toContain(REDACTED);
      expect(redactor.text(encoded)).not.toContain(core);
    }
  });

  it("redacts each line of a multi-line value", () => {
    const redactor = createRedactor(["first-line-of-key\nsecond-line-of-key"]);
    expect(redactor.text("line: second-line-of-key")).toBe(`line: ${REDACTED}`);
  });

  it("redacts overlapping values whole", () => {
    const redactor = createRedactor(["abcdefgh12", "12xyzwvu99"]);
    expect(redactor.text("<abcdefgh12xyzwvu99>")).toBe(`<${REDACTED}>`);
    const nested = createRedactor(["abcdef", "abcdefghij"]);
    expect(nested.text("abcdefghij")).toBe(REDACTED);
  });

  it("redacts short values once decoded, as whole tokens", () => {
    const redactor = createRedactor(["zq81"]);
    expect(redactor.text("?pin=zq81&a=%7Aq81 xzq81")).toBe(`?pin=${REDACTED}&a=${REDACTED} xzq81`);
  });

  it("redacts only the interpolated strings in a tagged message", () => {
    const redactor = createRedactor(["1", "pass", "hunter22"]);
    expect(redactor.tag`Step ${1} failed: pass ${"hunter22 x"} ${"1"}`).toBe(
      `Step 1 failed: pass ${REDACTED} x ${REDACTED}`,
    );
  });

  it("cleans untrusted text: redacts across stripped invisible characters", () => {
    const redactor = createRedactor(["hunter22"]);
    expect(redactor.clean("pw: hun\u200Bter22 \u202Eok")).toBe(`pw: ${REDACTED} ok`);
  });

  it("doesn't match the base64 of a short value", () => {
    expect(createRedactor(["1"]).text("MQ== 1")).toBe(`MQ== ${REDACTED}`);
  });

  it("ignores empty values", () => {
    expect(createRedactor(["", "  "]).text("a b")).toBe("a b");
  });
});

describe("OutputBuffer", () => {
  const none = createRedactor([]);

  it("keeps about the first and last halves of the cap and counts what it dropped", () => {
    const buffer = new OutputBuffer(10, none);
    buffer.write(Buffer.from("0123456789"));
    buffer.write(Buffer.from("abcdefghij"));
    expect(buffer.bytes).toBe(20);
    expect(buffer.truncated).toBe(true);
    expect(buffer.text()).toBe("01234\n[... 10 bytes dropped ...]\nfghij");
  });

  it("keeps everything under the cap", () => {
    const buffer = new OutputBuffer(100, none);
    buffer.write(Buffer.from("hello "));
    buffer.write(Buffer.from("world"));
    expect(buffer.truncated).toBe(false);
    expect(buffer.text()).toBe("hello world");
  });

  it.each([500, 510, 1000, 1500, 2500, 3990])(
    "redacts a value that runs across a cut (at byte %i), whole",
    (at) => {
      const redactor = createRedactor([KEY]);
      const buffer = new OutputBuffer(1024, redactor);
      const text = `${"a".repeat(at)}${KEY}${"b".repeat(4000 - at)}`;
      // Written in small chunks, as a process writes, so the value is split between writes too.
      for (let i = 0; i < text.length; i += 7) buffer.write(Buffer.from(text.slice(i, i + 7)));
      const out = buffer.text();
      expect(out).not.toMatch(/top|secret|ABCDEF|MNOP/);
      expect(out).toMatch(/bytes dropped/);
    },
  );

  it("redacts an encoded value across a cut", () => {
    const redactor = createRedactor([KEY]);
    const buffer = new OutputBuffer(1024, redactor);
    buffer.write(Buffer.from(`${"a".repeat(505)}${encodeURIComponent(KEY)}${"b".repeat(3000)}`));
    expect(buffer.text()).not.toMatch(/top|secret|ABCDEF|MNOP/);
  });

  it("strips terminal escapes, C1 controls and invisible characters", () => {
    expect(sanitize("\u001B[31mred\u001B[0m\r\nok\u0007 \u009B2J\u202Eab\u200Bc\uFEFF")).toBe(
      "red\nok abc",
    );
  });
});

describe("cut", () => {
  it("marks a cut", () => {
    expect(cut("abcdef", 3)).toBe("abc…");
    expect(cut("abc", 3)).toBe("abc");
  });
});

describe("appEnvironment", () => {
  it("is exactly the given variables plus a minimal PATH", () => {
    expect(appEnvironment({ A: "1" })).toEqual({ A: "1", PATH: MINIMAL_PATH });
  });
});

describe("spawnErrorMessage", () => {
  it("uses the runner's words, never Node's message", () => {
    const error = Object.assign(new Error("spawn /x/topsecret ENOENT"), { code: "ENOENT" });
    expect(spawnErrorMessage(error)).toBe("the command wasn't found");
    expect(spawnErrorMessage(new TypeError("topsecret\0value"))).toBe(
      "the command couldn't be started (unknown error)",
    );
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
    ["NUL in an env value", { env: { A: "topsecret\0value" } }],
    ["NUL in a command", { app: { ...input.app, start: "npm\0start" } }],
    ["NUL in an argv", { app: { ...input.app, start: ["node", "a\0b"] } }],
    ["an empty program name", { app: { ...input.app, setup: [[""]] } }],
    ["an unknown field", { network: "any" }],
    ["a step timeout over the ceiling", { limits: { stepTimeoutMs: 10 * 60_000 } }],
  ])("refuses %s", (_name, change) => {
    const parsed = RunnerInputSchema.safeParse({ ...input, ...change });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).not.toContain("topsecret");
  });
});
