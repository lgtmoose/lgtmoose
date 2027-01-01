import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import type { Scenario } from "@lgtmoose/verify-scenarios";
import {
  cleanEvidence,
  describeStep,
  evidenceDeadline,
  fillEnvProblem,
  noteRefusedOrigin,
  onLoopback,
  pendingEvidence,
  raw,
  runScenario,
  timeRanOut,
} from "./browser.js";
import { RunnerInputSchema, envValuesOf } from "./input.js";
import {
  MINIMAL_PATH,
  OutputBuffer,
  appEnvironment,
  outputEndBytes,
  runToCompletion,
  spawnErrorMessage,
  REAPER_SOURCE,
  spawnReaper,
  startProcess,
} from "./process.js";
import {
  MAX_CLEAN_WINDOW,
  OutOfTime,
  REDACTED,
  createRedactor,
  createRedactorAsync,
  formHash,
  hashKey,
} from "./redact.js";
import { EXIT_CODES, exitCodeFor } from "./exit-codes.js";
import { SLICE_MS, paced, runSteps } from "./steps.js";
import { sanitize, sanitizeSteps } from "./text.js";
import { emptyEvidence, type VerifyResult } from "./result.js";
import { runVerify } from "./run.js";
import { cartScenario, inputFor } from "./test-helpers.js";

const KEY = "top secret/key-ABCDEFGHIJKLMNOP";

/**
 * The most work one step may do (see `Steps`): a pass yields every STEP (32 Ki) characters, and
 * a run of plain text read at once adds at most 32 Ki more; decoding takes 64 KiB a step.
 */
const MAX_STEP_WORK = 64 * 1024;

/** The work `cleanCut` does, step by step. */
function cutWork(redactor: ReturnType<typeof createRedactor>, text: string, max: number) {
  const steps: number[] = [];
  const out = redactor.cleanCut(text, max, { onStep: (work) => steps.push(work) });
  return { out, steps, total: steps.reduce((a, b) => a + b, 0) };
}
const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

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

  it("keeps about the first and last halves of the cap and counts what it dropped", async () => {
    const buffer = new OutputBuffer(10, none);
    buffer.write(Buffer.from("0123456789"));
    buffer.write(Buffer.from("abcdefghij"));
    expect(buffer.bytes).toBe(20);
    expect(buffer.truncated).toBe(true);
    expect(await buffer.text()).toBe("01234\n[... 10 bytes dropped ...]\nfghij");
  });

  it("keeps everything under the cap", async () => {
    const buffer = new OutputBuffer(100, none);
    buffer.write(Buffer.from("hello "));
    buffer.write(Buffer.from("world"));
    expect(buffer.truncated).toBe(false);
    expect(await buffer.text()).toBe("hello world");
  });

  it.each([500, 510, 1000, 1500, 2500, 3990])(
    "redacts a value that runs across a cut (at byte %i), whole",
    async (at) => {
      const redactor = createRedactor([KEY]);
      const buffer = new OutputBuffer(1024, redactor);
      const text = `${"a".repeat(at)}${KEY}${"b".repeat(4000 - at)}`;
      // Written in small chunks, as a process writes, so the value is split between writes too.
      for (let i = 0; i < text.length; i += 7) buffer.write(Buffer.from(text.slice(i, i + 7)));
      const out = await buffer.text();
      expect(out).not.toMatch(/top|secret|ABCDEF|MNOP/);
      expect(out).toMatch(/bytes dropped/);
    },
  );

  it("redacts an encoded value across a cut", async () => {
    const redactor = createRedactor([KEY]);
    const buffer = new OutputBuffer(1024, redactor);
    buffer.write(Buffer.from(`${"a".repeat(505)}${encodeURIComponent(KEY)}${"b".repeat(3000)}`));
    expect(await buffer.text()).not.toMatch(/top|secret|ABCDEF|MNOP/);
  });

  it("strips terminal escapes, C1 controls and invisible characters", () => {
    expect(sanitize("\u001B[31mred\u001B[0m\r\nok\u0007 \u009B2J\u202Eab\u200Bc\uFEFF")).toBe(
      "red\nok abc",
    );
  });
});

describe("cleanCut", () => {
  it("marks a cut", () => {
    const redactor = createRedactor([]);
    expect(redactor.cleanCut("abcdef", 3)).toBe("abc…");
    expect(redactor.cleanCut("abc", 3)).toBe("abc");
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

describe("createRedactor: hostile values and text", () => {
  it("builds for a 32 KiB value, and redacts it raw, JSON-escaped and in base64", () => {
    // A single alternation regex over this many forms is too large for the engine; the matcher
    // isn't a regex.
    const value = Array.from({ length: 32 * 1024 }, (_, i) =>
      String.fromCharCode(97 + ((i * 7) % 26)),
    ).join("");
    const redactor = createRedactor([value, `${value}/"x`]);
    const base64 = Buffer.from(`ab${value}`).toString("base64");
    const out = redactor.text(`raw ${value} json ${JSON.stringify(`${value}/"x`)} b64 ${base64}`);
    expect(out).toBe(`raw ${REDACTED} json "${REDACTED}" b64 ${base64.slice(0, 3)}${REDACTED}`);
  });

  it.each(["hunter", "hunter2"])(
    "redacts the base64 of %s at every alignment, with bytes before and after",
    (value) => {
      const redactor = createRedactor([value]);
      for (const before of ["", "a", "ab"]) {
        for (const after of ["", "z", "yz"]) {
          const standard = Buffer.from(`${before}${value}${after}`).toString("base64");
          for (const encoded of [standard, standard.replace(/\+/g, "-").replace(/\//g, "_")]) {
            const out = redactor.text(encoded);
            expect(out).toContain(REDACTED);
            // Only the characters that hold the bytes around the value are left: at most 3
            // before it, and 4 after it with the padding.
            expect(out.replace(REDACTED, "").length).toBeLessThanOrEqual(9);
          }
        }
      }
    },
  );

  it("redacts a 6-character value at the end of Basic credentials", () => {
    const redactor = createRedactor(["hunter"]);
    expect(redactor.text("Authorization: Basic dXNlcjpodW50ZXI=")).toBe(
      `Authorization: Basic dXNlcjp${REDACTED}`,
    );
    expect(redactor.text("dWh1bnRlcg==")).toBe(`dW${REDACTED}`);
  });

  it("redacts a value written with JSON's and JavaScript's single-character escapes", () => {
    const value = "wJalrXUtnFEMI/K7MDENG/bPxRfiCY";
    const redactor = createRedactor([value, `it's "quoted"`]);
    // PHP's json_encode escapes every slash.
    expect(redactor.text('{"k":"wJalrXUtnFEMI\\/K7MDENG\\/bPxRfiCY"}')).toBe(`{"k":"${REDACTED}"}`);
    // JSON inside JSON: the quotes and the backslashes are escaped again.
    const twice = JSON.stringify(JSON.stringify({ k: `it's "quoted"` }));
    expect(redactor.text(twice)).not.toContain("quoted");
    expect(redactor.text("'it\\'s \"quoted\"'")).toBe(`'${REDACTED}'`);
  });

  it("redacts a value escaped and then percent-encoded, as the README says", () => {
    const redactor = createRedactor(["secretvalue"]);
    expect(redactor.text("k=secr%5Cu0065tvalue&x=1")).toBe(`k=${REDACTED}&x=1`);
    // Not covered, as documented: percent-encoded, then escaped so the % itself is escaped.
    expect(redactor.text("k=secr\\u002565tvalue")).toBe("k=secr\\u002565tvalue");
  });

  it("redacts a value with percent and backslash escapes mixed", () => {
    const redactor = createRedactor(["secretvalue"]);
    expect(redactor.text("k=secr\\u0065t%76alue&x=1")).toBe(`k=${REDACTED}&x=1`);
    expect(redactor.text("k=%73ecr\\x65tvalu%65")).toBe(`k=${REDACTED}`);
  });

  it("reads far enough to find a value percent-encoded inside backslash escapes", () => {
    const value = "fakekey_0123456789abcdefghijABCDEFGHIJxyz";
    const redactor = createRedactor([value]);
    const escaped = value
      .split("")
      .map((c) =>
        `BSu${c.charCodeAt(0).toString(16).padStart(4, "0")}`.replace(
          "BS",
          String.fromCharCode(92),
        ),
      )
      .join("");
    const encoded = escaped
      .split("")
      .map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
      .join("");
    // 18 characters for each of the value's.
    expect(encoded).toHaveLength(738);
    const url = `http://127.0.0.1:4100/api?k=${encoded}&rest=${"y".repeat(2000)}`;
    expect(redactor.text(url)).toBe(
      `http://127.0.0.1:4100/api?k=${REDACTED}&rest=${"y".repeat(2000)}`,
    );
    const out = redactor.cleanCut(url, 300);
    expect(out.startsWith(`http://127.0.0.1:4100/api?k=${REDACTED}&rest=yyy`)).toBe(true);
    expect(out.endsWith("y…")).toBe(true);
  });

  it("reads only the start of a huge text when it cleans and cuts it", () => {
    const redactor = createRedactor([KEY]);
    const huge = `${"x".repeat(990)}${KEY}${"y".repeat(48 * 1024 * 1024)}`;
    const { out, total } = cutWork(redactor, huge, 1000);
    expect(out).toBe(`${"x".repeat(990)}${REDACTED}…`);
    // Work for the window read (the cap and the margin, a few views of it), not for 48 MiB.
    expect(total).toBeLessThan(64 * (1000 + redactor.maxMatchLength));
  });

  it("cuts before a value that runs across the cut, never through it", () => {
    const redactor = createRedactor([KEY]);
    expect(redactor.cleanCut(`abc${KEY}${"z".repeat(50)}`, 10)).toBe("abc…");
    expect(redactor.cleanCut(`abc${KEY}${"z".repeat(50)}`, 15)).toBe(`abc${REDACTED}zz…`);
    expect(redactor.cleanCut("short", 10)).toBe("short");
  });
});

describe("sanitize and cut: every invisible character", () => {
  const hidden = String.fromCodePoint(
    0xe0001, // language tag
    0xe0041, // tag letter A
    0xe007f, // cancel tag
    0x2028, // line separator
    0x2029, // paragraph separator
    0xad, // soft hyphen
    0x180e, // Mongolian vowel separator
    0x3164, // Hangul filler
    0x115f, // Hangul choseong filler
    0x1160, // Hangul jungseong filler
    0xffa0, // halfwidth Hangul filler
    0xfff9, // interlinear annotation anchor
    0xfffa, // interlinear annotation separator
    0xfffb, // interlinear annotation terminator
    0x2066, // left-to-right isolate
  );

  it("strips tag characters, separators, fillers and annotation marks", () => {
    expect(sanitize(`to${hidden}tal`)).toBe("total");
  });

  it("keeps whole surrogate pairs and strips lone ones", () => {
    const smile = String.fromCodePoint(0x1f600);
    const lone = String.fromCharCode(0xd83d);
    expect(sanitize(`a${smile}b${lone}c`)).toBe(`a${smile}bc`);
  });

  it("never cuts a surrogate pair in two", () => {
    const smile = String.fromCodePoint(0x1f600);
    const redactor = createRedactor([]);
    expect(redactor.cleanCut(`ab${smile}`, 3)).toBe("ab…");
    expect(redactor.cleanCut(`ab${smile}c`, 4)).toBe(`ab${smile}…`);
  });

  it("redacts a value hidden with tag characters", () => {
    const redactor = createRedactor([KEY]);
    expect(redactor.clean(`k=${KEY.slice(0, 5)}${hidden}${KEY.slice(5)}`)).toBe(`k=${REDACTED}`);
  });
});

describe("OutputBuffer: multibyte output", () => {
  it("cuts by bytes, so multibyte output stays within the cap", async () => {
    const buffer = new OutputBuffer(1024, createRedactor([]));
    buffer.write(Buffer.from("€".repeat(3000)));
    const [head = "", tail = ""] = (await buffer.text()).split(
      /\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/,
    );
    expect(Buffer.byteLength(head) + Buffer.byteLength(tail)).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(head)).toBeGreaterThan(500);
    expect(head).not.toContain(String.fromCharCode(0xfffd));
  });
});

describe("createRedactor: whitespace in a value", () => {
  it("redacts a value with a trailing space or carriage return once the app trims it", () => {
    const redactor = createRedactor(["trailing-space-secret ", "trailing-cr-secret\r"]);
    expect(redactor.text("a=trailing-space-secret; b=trailing-cr-secret.")).toBe(
      `a=${REDACTED}; b=${REDACTED}.`,
    );
  });

  it("redacts the base64 of a value the app trims (Basic auth)", () => {
    const redactor = createRedactor(["abcdefghijklmnop1234\n"]);
    const alone = Buffer.from("abcdefghijklmnop1234").toString("base64");
    expect(alone).toBe("YWJjZGVmZ2hpamtsbW5vcDEyMzQ=");
    expect(redactor.text(`Authorization: Basic ${alone}`)).toBe(`Authorization: Basic ${REDACTED}`);
    const withUser = Buffer.from("user:abcdefghijklmnop1234").toString("base64");
    expect(redactor.text(`Authorization: Basic ${withUser}`)).toContain(REDACTED);
  });

  it("redacts a value whose whitespace a page collapses or widens", () => {
    const redactor = createRedactor(["pass\tword123"]);
    expect(redactor.text("Tab: pass word123")).toBe(`Tab: ${REDACTED}`);
    expect(redactor.text("Tab: pass \n  word123!")).toBe(`Tab: ${REDACTED}!`);
    expect(redactor.text("Tab: pass\tword123")).toBe(`Tab: ${REDACTED}`);
  });
});

describe("cuts: a value split by an invisible character or a terminal escape", () => {
  const zwsp = String.fromCodePoint(0x200b);
  const escape = `${String.fromCharCode(0x1b)}[31m`;

  it.each([
    ["a zero-width space", zwsp],
    ["a terminal escape", escape],
  ])("is redacted whole at a cleanCut, split by %s", (_, split) => {
    const redactor = createRedactor([KEY]);
    const text = `${"a".repeat(985)}${KEY.slice(0, 8)}${split}${KEY.slice(8)}${"z".repeat(50)}`;
    expect(redactor.cleanCut(text, 1000)).toBe(`${"a".repeat(985)}${REDACTED}zzzzz…`);
  });

  it.each([
    ["a zero-width space", zwsp],
    ["a terminal escape", escape],
  ])("is redacted whole at an output cut, split by %s", async (_, split) => {
    const redactor = createRedactor([KEY]);
    const buffer = new OutputBuffer(1024, redactor);
    buffer.write(Buffer.from(`${"a".repeat(495)}${KEY.slice(0, 8)}${split}${KEY.slice(8)}`));
    buffer.write(Buffer.from("b".repeat(3000)));
    const out = await buffer.text();
    expect(out).not.toMatch(/top|secret|ABCDEF|MNOP/);
    expect(out.startsWith(`${"a".repeat(495)}${REDACTED}`)).toBe(true);
  });
});

describe("OutputBuffer: a character split between head and tail", () => {
  it("decodes it whole when nothing was dropped", async () => {
    const redactor = createRedactor([]);
    // A cap above what the head keeps, so nothing is cut: the euro sign's three bytes start at
    // the head's last byte, so the head ends inside it.
    const cap = 4 * 1024 * 1024;
    const head = outputEndBytes(cap, redactor);
    const buffer = new OutputBuffer(cap, redactor);
    buffer.write(Buffer.from(`${"a".repeat(head - 1)}€${"b".repeat(500)}`));
    const out = await buffer.text();
    expect(out).toContain("€");
    expect(out).not.toContain(String.fromCharCode(0xfffd));
  });
});

describe("sanitize: variation selectors and joiners", () => {
  it("strips every variation selector, the combining grapheme joiner and the Mongolian free variation selectors", () => {
    const hidden = String.fromCodePoint(
      0xfe00,
      0xfe0f,
      0xe0100,
      0xe01ef,
      0x34f,
      0x180b,
      0x180c,
      0x180d,
      0x180f,
    );
    expect(sanitize(`to${hidden}tal`)).toBe("total");
  });
});

describe("onLoopback", () => {
  it("knows every name Chromium resolves to loopback", () => {
    for (const origin of [
      "http://localhost:3000",
      "http://localhost.:3000",
      "http://app.localhost",
      "http://app.localhost.",
      "http://127.8.9.10",
      "http://[::1]:80",
      "http://0.0.0.0:39999",
      "http://[::]:39999",
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:7f00:1]",
      "http://[0:0:0:0:0:ffff:127.200.3.4]/",
    ]) {
      expect(onLoopback(origin)).toBe(true);
    }
    for (const origin of [
      "http://localhost.example",
      "http://example.com",
      "http://10.0.0.1",
      "http://0.0.0.1",
      "http://[::ffff:10.0.0.1]",
      "http://[::ffff:8000:1]",
    ]) {
      expect(onLoopback(origin)).toBe(false);
    }
  });
});

describe("RunnerInputSchema: the app's origin", () => {
  it("refuses an https baseUrl: a loopback certificate is never trusted", () => {
    const input = {
      version: 1,
      checkoutDir: "/work",
      app: { start: "npm start", baseUrl: "https://127.0.0.1:3000" },
      ready: { url: "/", timeoutMs: 1000 },
      env: {},
      scenarios: {},
    };
    expect(RunnerInputSchema.safeParse(input).success).toBe(false);
    expect(
      RunnerInputSchema.safeParse({
        ...input,
        app: { ...input.app, baseUrl: "http://127.0.0.1:3000" },
      }).success,
    ).toBe(true);
  });
});

describe("OutputBuffer: a value at the edge of what was dropped", () => {
  /** Whether `out` shows any 8 characters of `value` in a row. */
  const showsPart = (out: string, value: string) =>
    Array.from({ length: value.length - 7 }, (_, i) => value.slice(i, i + 8)).some((part) =>
      out.includes(part),
    );

  it("never shows part of a value when redaction shortens the text (a value on every line)", async () => {
    const secret = "S".repeat(40) + "0123456789".repeat(6) + "TT";
    const redactor = createRedactor([secret]);
    const buffer = new OutputBuffer(64 * 1024, redactor);
    for (let i = 0; i < 20000; i++) buffer.write(Buffer.from(`req ${i} KEY=${secret}\n`));
    const out = await buffer.text();
    expect(out).toMatch(/bytes dropped/);
    expect(showsPart(out, secret)).toBe(false);
    // Still about half the cap at each end, as before.
    const [head = "", tail = ""] = out.split(/\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/);
    expect(Buffer.byteLength(head)).toBeGreaterThan(30 * 1024);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(30 * 1024);
  }, 30_000);

  it("never shows part of a value when stripping shortens the text (invisible padding)", async () => {
    const secret = "SUPERSECRETVALUE-0123";
    const redactor = createRedactor([secret]);
    const zwsp = String.fromCodePoint(0x200b);
    // Each line is 206 bytes, mostly invisible; offsets move where each end's edge falls in it.
    for (let offset = 0; offset < 206; offset += 11) {
      const buffer = new OutputBuffer(1024, redactor);
      buffer.write(Buffer.from("a".repeat(offset)));
      for (let i = 0; i < 100; i++) buffer.write(Buffer.from(`${zwsp.repeat(60)}KEY=${secret}\n`));
      const out = await buffer.text();
      expect(out).toMatch(/bytes dropped/);
      expect(showsPart(out, secret), `offset ${offset}`).toBe(false);
      expect(out).toContain(`KEY=${REDACTED}`);
    }
  }, 30_000);

  it("never shows part of a value cut off at the edge of an end", async () => {
    const secret = "SUPERSECRETVALUE-0123";
    const redactor = createRedactor([secret]);
    // A stripped control character: bytes that leave no text behind.
    const filler = (bytes: number) => Buffer.alloc(bytes, 1);
    // The raw bytes each end keeps, so the edges can be placed exactly.
    const limit = outputEndBytes(1024, redactor);
    for (const inHead of [2, 6, 12, 20]) {
      const buffer = new OutputBuffer(1024, redactor);
      // The head ends inside the value.
      buffer.write(filler(limit - 4 - inHead));
      buffer.write(Buffer.from(`KEY=${secret}\n`));
      // The tail keeps the last `limit` bytes, which start inside the value.
      buffer.write(filler(limit * 2));
      buffer.write(Buffer.concat([Buffer.from(`KEY=${secret}`), filler(limit - inHead)]));
      const out = await buffer.text();
      expect(out).toMatch(/bytes dropped/);
      expect(showsPart(out, secret), `${inHead} bytes in`).toBe(false);
    }
  }, 30_000);
});

describe("OutputBuffer: bounded memory and time", () => {
  const MiB = 1024 * 1024;
  /** A 32 KiB value, the longest the input allows. */
  const long = Array.from({ length: 32 * 1024 }, (_, i) =>
    String.fromCharCode(97 + ((i * 7) % 26)),
  ).join("");
  /** 1 MiB of a control character, which stripping removes, with a newline every 60000 bytes. */
  const flood = Buffer.alloc(MiB, 1);
  for (let i = 59_999; i < MiB; i += 60_000) flood[i] = 10;

  it.each([
    ["a 32 KiB value", long],
    ["a 21-character value", "SUPERSECRETVALUE-0123"],
  ])(
    "keeps a flood of stripped output to a fixed size, and reads it quickly, with %s",
    async (_, value) => {
      const redactor = createRedactor([value]);
      // Each end's bytes are fixed: at most 5.5 MiB, however the output strips.
      expect(outputEndBytes(MiB, redactor)).toBeLessThanOrEqual(5.5 * MiB);
      const buffer = new OutputBuffer(MiB, redactor);
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 256; i++) buffer.write(flood);
      let total = 0;
      const out = await buffer.text({ onStep: (work) => (total += work) });
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(512 * MiB);
      // The work is bounded by what the ends keep, not by the 256 MiB written: each end is read
      // in windows that double, each decoded, made plain and searched a few times.
      expect(total).toBeLessThan(64 * outputEndBytes(MiB, redactor));
      expect(out).toMatch(/bytes dropped/);
      expect(out.includes(value.slice(0, 12))).toBe(false);
    },
    60_000,
  );

  it("reads ordinary logs quickly, however long", async () => {
    const redactor = createRedactor(["SUPERSECRETVALUE-0123"]);
    const buffer = new OutputBuffer(64 * 1024, redactor);
    const chunk = Buffer.from(
      Array.from({ length: 1000 }, (_, i) => `GET /api/items/${i} 200 3ms user=alice\n`).join(""),
    );
    while (buffer.bytes < 100 * MiB) buffer.write(chunk);
    let total = 0;
    const out = await buffer.text({ onStep: (work) => (total += work) });
    expect(out).toMatch(/^GET \/api\/items\/0 200/);
    // Bounded by what the ends keep, not by the 100 MiB written.
    expect(total).toBeLessThan(64 * outputEndBytes(64 * 1024, redactor));
  }, 30_000);

  it("reads a bounded window of a page full of invisible characters", () => {
    const secret = "SUPERSECRETVALUE-0123";
    const redactor = createRedactor([secret]);
    // Zero-width spaces and line separators: stripping leaves nothing, and the separators, being
    // whitespace, make the redactor build its collapsed views over whatever it reads.
    const line = `${String.fromCodePoint(0x200b).repeat(999)}${String.fromCodePoint(0x2028)}`;
    const filler = (chars: number) => line.repeat(Math.ceil(chars / 1000)).slice(0, chars);
    // The value runs across the end of what `cleanCut` reads at most, past the margin, and
    // 32 Mi characters follow.
    const page = `${"x".repeat(2000)}${filler(MAX_CLEAN_WINDOW - 2008)}${secret}${filler(32 * 1024 * 1024)}`;
    const { out, total, steps } = cutWork(redactor, page, 3000);
    // Work for at most MAX_CLEAN_WINDOW and the margin read, a few times, not for 36 Mi
    // characters; and none of it in one long step.
    expect(total).toBeLessThan(16 * (MAX_CLEAN_WINDOW + redactor.maxMatchLength));
    expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
    // The plain text is shorter than the cap, so the window grew to its most. The value is in
    // the margin at the end of the plain text read, so it's left out, and so is the margin.
    expect(out).toMatch(/^x+…$/);
    expect(out.length).toBe(2000 + secret.length - redactor.maxMatchLength + 1);
  }, 30_000);
});

describe("cleanCut: a short value beside a long one", () => {
  const parts = (value: string) =>
    Array.from({ length: Math.max(0, value.length - 5) }, (_, i) => value.slice(i, i + 6));
  const log = (values: string[]) =>
    Array.from(
      { length: 200 },
      (_, i) => `line ${i}: level=info ok=${values[i % values.length]} took ${i}ms\n`,
    ).join("");

  it.each([[["1", "tok-live-abcdef123456"]], [["true", "postgres://u:p@db/app"]], [["3000"]]])(
    "shows close to the whole cap of a long text, and no part of a value (%j)",
    (values) => {
      const redactor = createRedactor(values);
      const out = redactor.cleanCut(log(values), 2000);
      expect(out.endsWith("…")).toBe(true);
      expect(out.length).toBeGreaterThan(1900);
      expect(out.length).toBeLessThanOrEqual(2001);
      for (const value of values.filter((v) => v.length >= 6)) {
        expect(
          parts(value).some((part) => out.includes(part)),
          value,
        ).toBe(false);
      }
    },
  );

  it("stays within the cap when redaction lengthens text that was under it", () => {
    const redactor = createRedactor(["a"]);
    const text = "a ".repeat(1000);
    const out = redactor.cleanCut(text, 5000);
    expect(out.length).toBeLessThanOrEqual(5001);
    expect(out).toMatch(/^(\[REDACTED\] )+…$/);
  });
});

describe("OutputBuffer: redaction that lengthens output under the cap", () => {
  it("cuts it to the cap", async () => {
    const redactor = createRedactor(["a"]);
    const buffer = new OutputBuffer(4096, redactor);
    buffer.write(Buffer.from("a\n".repeat(1500)));
    const out = await buffer.text();
    expect(out).toMatch(/bytes dropped/);
    const shown = out.replace(/\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/, "");
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(4096);
    expect(shown).not.toMatch(/\[RED(?!ACTED\])|(?<!\[REDACT)ED\]/);
  });

  it("shows multibyte output over the cap without a broken character", async () => {
    const buffer = new OutputBuffer(1000, createRedactor([]));
    buffer.write(Buffer.from(`${"€".repeat(33_333)}x`));
    expect(await buffer.text()).not.toContain(String.fromCharCode(0xfffd));
  });
});

describe("createRedactor: encodings applied twice", () => {
  const value = "pässwörd-0123";
  const backslash = String.fromCharCode(92);
  /** Every character as a `\uXXXX` escape, the way Python's ensure_ascii writes the non-ASCII ones. */
  const escapeAll = (text: string) =>
    text
      .split("")
      .map((c) => `${backslash}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
  const pythonEscape = (text: string) =>
    text.replace(
      /[^\x20-\x7e]/g,
      (c) => `${backslash}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );

  it.each([
    ["percent-encoded twice", encodeURIComponent(encodeURIComponent(value))],
    ["JSON-escaped twice (Python, ensure_ascii)", JSON.stringify(pythonEscape(value)).slice(1, -1)],
    ["every character escaped, then JSON-escaped", JSON.stringify(escapeAll(value)).slice(1, -1)],
    ["percent-encoded, then JSON-escaped", JSON.stringify(encodeURIComponent(value)).slice(1, -1)],
  ])("redacts a value %s", (_, form) => {
    const redactor = createRedactor([value]);
    expect(redactor.clean(`body=${form};`)).toBe(`body=${REDACTED};`);
  });
});

describe("clean: a terminal escape at or inside a value", () => {
  const ESC = String.fromCharCode(0x1b);
  const value = "Kx9fQ2mZ7pL4wR8t";

  it.each([
    ["directly before it", `a ${ESC}[${value} b`],
    ["with parameters, directly before it", `a ${ESC}[31${value} b`],
    ["after a whole escape, before it", `a ${ESC}[K${value} b`],
  ])("redacts the value with an escape %s, and keeps the marker whole", (_, text) => {
    const out = createRedactor([value]).clean(text);
    expect(out).toBe(`a ${REDACTED} b`);
  });

  it("joins a value an escape splits, but not one whose character the escape took", () => {
    const redactor = createRedactor([value]);
    expect(redactor.clean(`a Kx9f${ESC}[0mQ2mZ7pL4wR8t b`)).toBe(`a ${REDACTED} b`);
    // Not covered (README): `ESC [` reads `Q` as its final character, and the rest is joined
    // without it. Only an app that writes a broken escape into a value does this.
    expect(redactor.clean(`a Kx9f${ESC}[Q2mZ7pL4wR8t b`)).toBe("a Kx9f2mZ7pL4wR8t b");
  });
});

describe("the redactor's matcher: long runs of one character", () => {
  it("matches a 4 KiB value of zeros in 256 KiB of zeros by hash, never by comparing it", () => {
    const form = "0".repeat(4096);
    const redactor = createRedactor([form]);
    // Comparing the form at each of 256 Ki positions would read it whole each time: 1 Gi
    // characters. A hash compares in constant time.
    const startsWith = vi.spyOn(String.prototype, "startsWith");
    try {
      const out = redactor.text("0".repeat(256 * 1024));
      expect(out.startsWith(REDACTED)).toBe(true);
      const compared = startsWith.mock.calls.filter(([what]) => what.length >= 4096);
      expect(compared).toEqual([]);
    } finally {
      startsWith.mockRestore();
    }
  });
});

describe("cleanEvidence", () => {
  it("cleans what the page produced while there's time", async () => {
    const pending = pendingEvidence();
    pending.consoleErrors.push({ text: raw(`failed: ${KEY}`) });
    pending.failedRequests.push({
      method: raw("GET"),
      url: raw("http://127.0.0.1/x"),
      status: 500,
    });
    const evidence = emptyEvidence();
    await cleanEvidence(pending, evidence, createRedactor([KEY]), { until: Date.now() + 5000 });
    expect(evidence.consoleErrors).toEqual([{ text: `failed: ${REDACTED}` }]);
    expect(evidence.failedRequests).toHaveLength(1);
  });

  it("drops and counts what is left when the time runs out or the run is aborted", async () => {
    const pending = pendingEvidence();
    pending.consoleErrors.push({ text: raw(KEY) }, { text: raw(KEY) });
    pending.failedRequests.push({ method: raw("GET"), url: raw(KEY) });
    const evidence = emptyEvidence();
    await cleanEvidence(pending, evidence, createRedactor([KEY]), { until: Date.now() - 1 });
    expect(evidence.consoleErrors).toEqual([]);
    expect(evidence.failedRequests).toEqual([]);
    expect(evidence.dropped).toMatchObject({ consoleErrors: 2, failedRequests: 1 });

    const controller = new AbortController();
    controller.abort();
    const again = pendingEvidence();
    again.consoleErrors.push({ text: raw(KEY) });
    const after = emptyEvidence();
    await cleanEvidence(again, after, createRedactor([KEY]), {
      until: Date.now() + 5000,
      signal: controller.signal,
    });
    expect(after.dropped.consoleErrors).toBe(1);
  });

  it("sees an abort that arrives while it cleans", async () => {
    const pending = pendingEvidence();
    for (let i = 0; i < 50; i++) pending.consoleErrors.push({ text: raw(`error ${i}: ${KEY}`) });
    const evidence = emptyEvidence();
    const controller = new AbortController();
    const cleaning = cleanEvidence(pending, evidence, createRedactor([KEY]), {
      until: Date.now() + 60_000,
      signal: controller.signal,
    });
    // Fires once cleaning has started: between two items, never before the first.
    setImmediate(() => controller.abort());
    await cleaning;
    expect(evidence.consoleErrors.length).toBeGreaterThan(0);
    expect(evidence.consoleErrors.length).toBeLessThan(50);
    expect(evidence.consoleErrors.length + evidence.dropped.consoleErrors).toBe(50);
  });

  it("gives each scenario its own time, cut short by the run's deadline", () => {
    const now = 1_000_000;
    expect(evidenceDeadline(now, now + 60_000)).toBe(now + 2000);
    expect(evidenceDeadline(now, now + 1000)).toBe(now + 1000);
    expect(evidenceDeadline(now, now - 5000)).toBe(now + 500);
  });

  it("counts a step that failed a moment before the deadline as out of time", () => {
    const deadline = 1_000_000;
    expect(timeRanOut(deadline + 5, deadline)).toBe(true);
    expect(timeRanOut(deadline, deadline)).toBe(true);
    // A timer that fired a millisecond early.
    expect(timeRanOut(deadline - 1, deadline)).toBe(true);
    expect(timeRanOut(deadline - 1000, deadline)).toBe(false);
  });

  it("cuts a refused origin, cleans it later, and bounds the origins it remembers", async () => {
    const pending = pendingEvidence();
    const evidence = emptyEvidence();
    noteRefusedOrigin(pending, evidence, `http://${"a".repeat(100_000)}${KEY}.invalid`);
    for (let i = 0; i < 300; i++) noteRefusedOrigin(pending, evidence, `http://host${i}.invalid`);
    // Held raw until the scenario ends; nothing is cleaned in the event handler.
    expect(evidence.refusedOrigins).toEqual([]);
    expect(pending.seenOrigins.size).toBe(200);
    await cleanEvidence(pending, evidence, createRedactor([KEY]), { until: Date.now() + 5000 });
    expect(evidence.refusedOrigins).toHaveLength(20);
    expect(evidence.refusedOrigins[0]!.length).toBeLessThanOrEqual(1001);
    // 300 + 1 origins: 20 listed, the other 180 remembered counted once, and 101 refusals of
    // origins past the set's bound counted each time.
    expect(evidence.dropped.refusedOrigins).toBe(281);
  });
});

describe("raw evidence", () => {
  it("holds a copy of the start of a huge string, not the whole string", () => {
    // `gc` is only exposed when asked for; V8 allows asking at run time.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    gc();
    const before = process.memoryUsage().heapUsed;
    const held: unknown[] = [];
    for (let i = 0; i < 30; i++) {
      // A flat 16 MB string each time, as a page's console error arrives.
      const huge = `${String(i).padStart(4, "0")}${"x".repeat(16 * 1024 * 1024)}`.toLowerCase();
      held.push(raw(huge));
    }
    gc();
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(100 * 1024 * 1024);
    expect(held).toHaveLength(30);
  }, 60_000);

  it("keeps every UTF-16 code unit as it was, lone surrogates included", () => {
    const text = `a${String.fromCharCode(0xd800)}b${String.fromCodePoint(0x1f600)}c`;
    expect(raw(text)).toEqual({ text, complete: true });
  });
});

describe("stopping a process group", () => {
  /** A group member that ignores SIGTERM, then writes `file` after 500 ms. */
  const lingering = (file: string) =>
    `(trap '' TERM; touch '${file}.ready'; sleep 0.5; echo done > '${file}') >/dev/null 2>&1 & ` +
    `while [ ! -e '${file}.ready' ]; do sleep 0.02; done;`;

  it("waits for the rest of the group, not only its leader, before SIGKILL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-runner-group-"));
    try {
      const file = join(dir, "done");
      const output = new OutputBuffer(1024, createRedactor([]));
      const child = startProcess(`${lingering(file)} sleep 30`, { cwd: dir, env: {}, output });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await child.stop();
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a finished setup command's leftover processes the grace period too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-runner-group-"));
    try {
      const file = join(dir, "done");
      const output = new OutputBuffer(1024, createRedactor([]));
      const result = await runToCompletion(`${lingering(file)} exit 0`, {
        cwd: dir,
        env: {},
        output,
        timeoutMs: 10_000,
      });
      expect(result).toMatchObject({ ended: "exited", code: 0 });
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runVerify before anything starts", () => {
  it("reports aborted for a signal that fired before the run began", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runVerify(inputFor({ fixture: "working", port: 1, scenarios: [] }), {
      outputDir: tmpdir(),
      signal: controller.signal,
    });
    expect(result.blocked).toEqual({ reason: "aborted", message: "The run was stopped." });
  });

  it("treats a required variable named like an object property as missing", async () => {
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port: 1,
        requiredEnv: ["constructor", "toString"],
        scenarios: [cartScenario],
      }),
      { outputDir: tmpdir() },
    );
    expect(result.blocked?.reason).toBe("env_missing");
  });
});

describe("redaction: a value that holds another value", () => {
  const ESC = String.fromCharCode(0x1b);
  const ZWSP = String.fromCodePoint(0x200b);

  it.each([
    [
      "a database URL with its port, its host coloured",
      ["postgres://app:Xk9pQ2mZ7wLs@db.internal:5432/app", "5432"],
      `url=postgres://app:Xk9pQ2mZ7wLs@${ESC}[36mdb.internal${ESC}[0m:5432/app ok`,
    ],
    [
      "a key id and the key, split by a zero-width space",
      ["AKIAID1234", "AKIAID1234:topsecretpart"],
      `creds=AKIAID1234:top${ZWSP}secretpart ok`,
    ],
  ])("redacts %s whole", async (_, values, text) => {
    const redactor = createRedactor(values);
    const leaks = (out: string) => /Xk9pQ2|db\.internal|topsecret|secretpart/.test(out);
    expect(redactor.clean(text)).toMatch(/=\[REDACTED\] ok$/);
    expect(leaks(redactor.cleanCut(`${text}${"z".repeat(5000)}`, 200))).toBe(false);
    const buffer = new OutputBuffer(1024, redactor);
    buffer.write(Buffer.from(`${text}\n`.repeat(400)));
    expect(leaks(await buffer.text())).toBe(false);
  });
});

describe("cleanCut: a very long value beside a one-character value", () => {
  it("still shows close to the whole cap", () => {
    const long = Array.from({ length: 20_000 }, (_, i) => ALPHABET[(i * 7) % 26]).join("");
    const redactor = createRedactor([long, "1"]);
    // 6 MB of log with no whole token `1` in it.
    const text = Array.from({ length: 400_000 }, (_, i) => `entry x${i} ok\n`).join("");
    const out = redactor.cleanCut(text, 1000);
    expect(out.length).toBeGreaterThan(900);
    expect(out.length).toBeLessThanOrEqual(1001);
    expect(out.startsWith("entry x0 ok\nentry x1 ok\n")).toBe(true);
  });
});

describe("OutputBuffer: the line that counts what isn't shown", () => {
  it("never says 0 bytes when it cut", async () => {
    const buffer = new OutputBuffer(4096, createRedactor(["a"]));
    buffer.write(Buffer.from("a\n".repeat(1500)));
    expect(await buffer.text()).toMatch(/\n\[\.\.\. [1-9]\d* bytes dropped \.\.\.\]\n/);
  });
});

describe("stop: a group that's already gone", () => {
  it("sends it no signal, since its id can be reused", async () => {
    const output = new OutputBuffer(1024, createRedactor([]));
    const child = startProcess([process.execPath, "-e", ""], { cwd: tmpdir(), env: {}, output });
    await child.exited;
    // The group was only the leader: it's gone once the leader is reaped.
    const kill = vi.spyOn(process, "kill");
    try {
      await child.stop();
      const signals = kill.mock.calls.map(([, signal]) => signal).filter((s) => s !== 0);
      expect(signals).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("clean: OSC, DCS, SOS, PM and APC strings", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(7);
  const secret = "hyperlinked-secret-value";

  it("strips each whole, with what it carries", () => {
    expect(sanitize(`a${ESC}]8;;http://example.invalid/x${BEL}b`)).toBe("ab");
    expect(sanitize(`a${ESC}]0;a title${ESC}\\b`)).toBe("ab");
    expect(sanitize(`a${ESC}Pq#0;2;0;0;0${ESC}\\b`)).toBe("ab");
    expect(sanitize(`a${ESC}_an APC string${ESC}\\b`)).toBe("ab");
  });

  it("redacts a value an OSC 8 hyperlink splits", () => {
    const redactor = createRedactor([secret]);
    for (const end of [BEL, `${ESC}\\`]) {
      const link = `${ESC}]8;;http://example.invalid/docs${end}`;
      const text = `see ${secret.slice(0, 11)}${link}${secret.slice(11)}${ESC}]8;;${end} done`;
      expect(redactor.clean(text)).toBe(`see ${REDACTED} done`);
    }
  });
});

describe("createRedactor: line-wrapped base64", () => {
  // 90 bytes: 120 characters of base64, so `base64` wraps it at 76 and `openssl` at 64.
  const secret = "wrapped-secret-".repeat(6);
  /** What a tool prints for `input`, or the same wrapping done here where the tool is missing. */
  const encode = (command: string, args: string[], input: string, width: number) => {
    try {
      return execFileSync(command, args, { input, encoding: "utf8" });
    } catch {
      const flat = Buffer.from(input).toString("base64");
      return `${flat.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n")}\n`;
    }
  };

  it.each([
    ["base64", ["-w", "76"], 76],
    ["openssl", ["base64"], 64],
  ] as const)("redacts what %s prints for a 90-byte value", (command, args, width) => {
    const redactor = createRedactor([secret]);
    for (const input of [secret, `user:${secret}`, `ab${secret}\n`]) {
      const encoded = encode(command, [...args], input, width);
      expect(encoded.split("\n").length).toBeGreaterThan(2);
      // On lines of its own, or with its first line after a label.
      for (const out of [
        redactor.clean(`token:\n${encoded}end`),
        redactor.clean(`token: ${encoded}end`),
      ]) {
        expect(out).toContain(REDACTED);
        // No line of the value's base64 is left, at any alignment.
        const flat = out.replace(/\n/g, "");
        for (const pad of ["", "a", "ab"]) {
          const core = Buffer.from(pad + secret)
            .toString("base64")
            .slice(4, -4);
          for (let i = 0; i + 12 <= core.length; i++) {
            expect(flat).not.toContain(core.slice(i, i + 12));
          }
        }
      }
    }
  });
});

describe("createRedactor: line breaks joined only inside wrapped base64", () => {
  it("leaves a value split across ordinary lines as it is, beside a wrapped block", () => {
    const redactor = createRedactor(["splitsecret"]);
    const block = `${"QUJD".repeat(19)}\n${"QUJD".repeat(19)}\nQUJD\n`;
    // Not covered (README): the value split across lines isn't joined, though base64 is.
    expect(redactor.clean(`${block}split\nsecret`)).toBe(`${block}split\nsecret`);
    expect(redactor.clean(`${block}splitsecret`)).toBe(`${block}${REDACTED}`);
  });
});

describe("createRedactor: a value split by what the plain text leaves out", () => {
  const secret = "stripped-run-secret";
  const ZWSP = String.fromCodePoint(0x200b);
  const ESC = String.fromCharCode(0x1b);

  it("joins a run of invisible characters of any length first", () => {
    const redactor = createRedactor([secret]);
    const run = ZWSP.repeat(100_000);
    expect(redactor.clean(`a ${secret.slice(0, 9)}${run}${secret.slice(9)} b`)).toBe(
      `a ${REDACTED} b`,
    );
    // The margin counts only plain text, so a run inside a value doesn't widen it.
    expect(redactor.maxMatchLength).toBeLessThan(36 * 4 * secret.length);
  });

  it("joins a value split by escapes and control strings", () => {
    const redactor = createRedactor(["db-password"]);
    expect(redactor.clean(`a db-pa${ESC}[0mssword b`)).toBe(`a ${REDACTED} b`);
    expect(redactor.clean(`a db-pa${ESC}[38;5;196m${ESC}]8;;x${ESC}\\ssword b`)).toBe(
      `a ${REDACTED} b`,
    );
    // Encoded and split: joined, then decoded.
    expect(redactor.clean(`a db%2Dpa${ESC}[0mssword b`)).toBe(`a ${REDACTED} b`);
  });

  it("matches what's left of a value whose first characters an escape took", () => {
    const redactor = createRedactor(["Kabcdefghijklmnop", "12;3mqrstuvwxyz"]);
    expect(redactor.clean(`a ${ESC}[Kabcdefghijklmnop b`)).toBe(`a ${REDACTED} b`);
    expect(redactor.clean(`a ${ESC}Kabcdefghijklmnop b`)).toBe(`a ${REDACTED} b`);
    expect(redactor.clean(`a ${ESC}[12;3mqrstuvwxyz b`)).toBe(`a ${REDACTED} b`);
  });

  it("matches what's left of every long form, base64 included, after an escape", () => {
    const value = "fakeTokenValue123";
    const base64 = Buffer.from(value).toString("base64");
    const redactor = createRedactor([value, "[bracketvalue99", "two\twords  here"]);
    for (const escape of [`${ESC}[`, ESC, String.fromCharCode(0x9b)]) {
      // The base64 form: the escape takes its first character.
      expect(redactor.clean(`a ${escape}${base64} b`)).toBe(`a ${REDACTED} b`);
      // The collapsed form, as a page's text shows it.
      expect(redactor.clean(`a ${escape}two words here b`)).toBe(`a ${REDACTED} b`);
    }
    // After ESC alone, a value that starts with `[` begins a CSI sequence, which its `b` ends.
    expect(sanitize(`${ESC}[bracketvalue99`)).toBe("racketvalue99");
    expect(redactor.clean(`a ${ESC}[bracketvalue99 b`)).toBe(`a ${REDACTED} b`);
  });
});

describe("cleanCut: a cap of 0", () => {
  it("returns only the mark of a cut, with no values or with some", () => {
    expect(createRedactor([]).cleanCut("abc", 0)).toBe("…");
    expect(createRedactor(["x"]).cleanCut("abc", 0)).toBe("…");
    expect(createRedactor([]).cleanCut("", 0)).toBe("");
  });
});

describe("reading in time", () => {
  it("throws OutOfTime from cleanCut past its deadline", () => {
    const redactor = createRedactor([KEY]);
    const until = Date.now() - 1;
    expect(() => redactor.cleanCut(`a ${KEY}`, 100, { until })).toThrow(OutOfTime);
  });

  it("shows no output, only why, once the time is up", async () => {
    const buffer = new OutputBuffer(64, createRedactor([KEY]));
    buffer.write(Buffer.from(`log ${KEY}\n`.repeat(50)));
    expect(await buffer.text({ until: Date.now() - 1 })).toBe(
      `[... ${buffer.bytes} bytes not read: they couldn't be cleaned in time ...]`,
    );
  });

  it("reads the output when the signal came before the read, over the cap too", async () => {
    const buffer = new OutputBuffer(64, createRedactor([KEY]));
    buffer.write(Buffer.from(`log ${KEY}\n`.repeat(50)));
    const controller = new AbortController();
    controller.abort();
    const out = await buffer.text({ signal: controller.signal });
    expect(out).toMatch(/^log \[REDACTED\]\n/);
    expect(out).toMatch(/bytes dropped/);
  });

  it("drops an evidence item whose cleaning runs past the budget", async () => {
    const pending = pendingEvidence();
    pending.consoleErrors.push({ text: raw(`failed: ${KEY}`) });
    const evidence = emptyEvidence();
    // The clock passes the budget once the item has started: inside `cleanCut`.
    const start = Date.now();
    let calls = 0;
    const now = vi
      .spyOn(Date, "now")
      .mockImplementation(() => (calls++ === 0 ? start : start + 60_000));
    try {
      await cleanEvidence(pending, evidence, createRedactor([KEY]), { until: start + 1000 });
    } finally {
      now.mockRestore();
    }
    expect(evidence.consoleErrors).toEqual([]);
    expect(evidence.dropped.consoleErrors).toBe(1);
  });
});

describe("the reaper", () => {
  it("logs once that it couldn't start, and the runner goes on", async () => {
    const lines: string[] = [];
    const reaper = spawnReaper(join(tmpdir(), "no-such-node", "node"), (line) => lines.push(line));
    reaper.watch(12345);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    reaper.forget(12345);
    reaper.watch(12346);
    expect(lines).toEqual([
      "the reaper couldn't start (ENOENT): if the runner dies without its exit handlers, the app can keep running",
    ]);
  });
});

describe("runVerify: old screenshots on an early return", () => {
  it.each([
    ["an input it refuses", {}, false],
    ["a run stopped before it starts", { version: 1 }, true],
  ])("removes them for %s", async (_, input, aborted) => {
    const folder = mkdtempSync(join(tmpdir(), "verify-runner-early-"));
    try {
      mkdirSync(join(folder, "screenshots"));
      writeFileSync(join(folder, "screenshots", "01-01-old.png"), "stale");
      writeFileSync(join(folder, "screenshots", "holiday.png"), "someone else's");
      const controller = new AbortController();
      if (aborted) controller.abort();
      const result = await runVerify(input, { outputDir: folder, signal: controller.signal });
      expect(result.blocked?.reason).toBe(aborted ? "aborted" : "input_invalid");
      expect(readdirSync(join(folder, "screenshots"))).toEqual(["holiday.png"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("a redactor from hundreds of thousands of forms", () => {
  /** Values of 32 KiB, each of distinct 8-character lines. */
  const lineValues = (count: number) =>
    Array.from({ length: count }, (_, v) =>
      Array.from({ length: 3640 }, (_, i) => (v * 10_000 + i).toString(36).padStart(8, "q")).join(
        "\n",
      ),
    );

  it("builds, with every line and what an escape leaves of it matched", () => {
    // 60 values: about 218k lines, more forms than can be passed as arguments even before what
    // an escape leaves of each is added.
    const values = lineValues(60);
    const redactor = createRedactor(values);
    const line = values[7]!.split("\n")[1234]!;
    expect(redactor.clean(`a ${line} b`)).toBe(`a ${REDACTED} b`);
    expect(redactor.clean(`a ${String.fromCharCode(0x1b)}[${line} b`)).toBe(`a ${REDACTED} b`);
    // The longest form is the collapsed value: a newline in it as a space stands for up to 8.
    expect(redactor.maxMatchLength).toBe(36 * values[0]!.length + 252 * 3639);
  }, 60_000);

  it("is built in steps, and stops at a check that throws", async () => {
    const values = lineValues(60);
    const steps: number[] = [];
    const redactor = await createRedactorAsync(values, async (work) => {
      steps.push(work);
    });
    expect(redactor.clean(`a ${values[3]!.split("\n")[9]!} b`)).toBe(`a ${REDACTED} b`);
    // Steps of about STEP characters each, over 60 values of 32 KiB.
    expect(steps.length).toBeGreaterThan(50);
    let calls = 0;
    await expect(
      createRedactorAsync(values, async () => {
        if (++calls === 5) throw new OutOfTime();
      }),
    ).rejects.toThrow(OutOfTime);
    expect(calls).toBe(5);
  }, 60_000);

  it("ends a run stopped while the redactor is built as stopped", async () => {
    const folder = mkdtempSync(join(tmpdir(), "verify-runner-build-"));
    try {
      const env = Object.fromEntries(lineValues(60).map((value, i) => [`LINES_${i}`, value]));
      const controller = new AbortController();
      setImmediate(() => controller.abort());
      const result = await runVerify(
        { version: 1, env },
        { outputDir: folder, signal: controller.signal },
      );
      expect(result.blocked?.reason).toBe("aborted");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it("blocks an input it refuses as input_invalid, with such an env or one past the limits", async () => {
    const folder = mkdtempSync(join(tmpdir(), "verify-runner-env-"));
    try {
      const big = Object.fromEntries(lineValues(60).map((value, i) => [`LINES_${i}`, value]));
      // 250 variables, some over 32 KiB: refused, and only what a valid env may hold is read.
      const over = Object.fromEntries(
        Array.from({ length: 250 }, (_, i) => [`V_${i}`, "z".repeat(i % 2 ? 40 * 1024 : 64)]),
      );
      for (const env of [big, over]) {
        const result = await runVerify({ version: 1, env }, { outputDir: folder });
        expect(result.blocked?.reason).toBe("input_invalid");
        expect(JSON.stringify(result)).not.toMatch(/z{40}|q{4}/);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("matching an indented value", () => {
  // 1000 lines of a YAML value, each indented 8 spaces: about 30 KB.
  const yaml = Array.from(
    { length: 1000 },
    (_, i) =>
      `        key-${String(i).padStart(4, "0")}: value-${(i * 7919).toString(16).padStart(6, "0")}`,
  ).join("\n");

  it("costs work linear in the text, however many lines share the indent", () => {
    const redactor = createRedactor([yaml]);
    const work = (size: number) => {
      const { out, total } = cutWork(redactor, " ".repeat(size), 2 * size);
      expect(out).toBe(" ".repeat(size));
      return total;
    };
    // 64 and 128 KiB of spaces: twice the text, twice the work, and a few units of work a
    // character, not one compare a character for each of the 1000 lines.
    const half = work(64 * 1024);
    const full = work(128 * 1024);
    expect(full / half).toBeGreaterThan(1.5);
    expect(full / half).toBeLessThan(2.5);
    expect(full).toBeLessThanOrEqual(16 * 128 * 1024);
  });

  it("still finds each line where it's written with its indent", () => {
    const redactor = createRedactor([yaml]);
    const line = yaml.split("\n")[500]!;
    expect(redactor.clean(`config:\n${line}\nnext: 1`)).toBe(
      `config:\n        ${REDACTED}\nnext: 1`,
    );
    expect(redactor.clean(`config:\n${yaml}\n`)).toBe(`config:\n${REDACTED}\n`);
  });
});

describe("forms of a short source", () => {
  it("are matched only as a whole token, however long a form of it is", () => {
    // A 4-character line, and a 5-character value, each with a form of 6 characters or more.
    const redactor = createRedactor(['header line\n"id"', "a\tb\tc"]);
    const body = 'body={\\"id\\": 42}';
    expect(redactor.clean(body)).toBe(body);
    const tabs = "x a\\tb\\tcd y";
    expect(redactor.clean(tabs)).toBe(tabs);
    // The whole short value is still matched as a token.
    expect(redactor.clean("x a\tb\tc y")).toBe(`x ${REDACTED} y`);
  });
});

describe("a value with characters the plain text leaves out", () => {
  const ZW = String.fromCharCode(0x200b);

  it.each([
    // A line's plain form.
    [
      "a line with a zero-width space",
      `header line\nsecret${ZW}pass99`,
      "got secretpass99 here",
      `got ${REDACTED} here`,
    ],
    // The whole value, plain and collapsed.
    [
      "a value with a zero-width space and a tab",
      `secret${ZW}value\tpart2x`,
      "got secretvalue part2x here",
      `got ${REDACTED} here`,
    ],
    // A line, plain and collapsed.
    [
      "a line with a zero-width space and a tab",
      `header line\nuser:${ZW}\tsecretpass99`,
      "got user: secretpass99 here",
      `got ${REDACTED} here`,
    ],
    // A line JSON-encoded: decoded in a view of the text, then matched as it is.
    [
      "a line JSON-encoded",
      "header line\nuser:\tsecretpass99",
      '{"v":"user:\\tsecretpass99"} here',
      `{"v":"${REDACTED}"} here`,
    ],
  ])("is matched: %s", (_, value, text, expected) => {
    expect(createRedactor([value]).clean(text)).toBe(expected);
  });
});

describe("sanitize", () => {
  it("gives what the steps give, for text with only characters to take out", () => {
    const pool = [
      "a",
      " ",
      "\t",
      "\n",
      "\u200b",
      "\u00ad",
      "\ufeff",
      "\u2028",
      "\x01",
      "\x7f",
      "\ud800",
      "\udc00",
      "\ud83d\ude00",
      "\udb40\udc41",
      "\u3164",
      "\ufe0f",
      "\x0c",
    ];
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31);
    for (let n = 0; n < 20_000; n++) {
      let text = "";
      for (let k = 0; k < (n % 12) + 1; k++) text += pool[next() % pool.length];
      expect(sanitize(text)).toBe(runSteps(sanitizeSteps(text)));
    }
  });
});

describe("a line of a multi-line value", () => {
  it("is matched once its whitespace is collapsed: a tab, or two spaces, shown as one", () => {
    for (const inner of ["\t", "  "]) {
      const redactor = createRedactor([`header line\nuser:${inner}secretpass99`]);
      expect(redactor.clean("page: user: secretpass99 end")).toBe(`page: ${REDACTED} end`);
      expect(redactor.clean(`log user:${inner}secretpass99 end`)).toBe(`log ${REDACTED} end`);
    }
  });

  it("is matched when lines end with CR alone, or CRLF", () => {
    for (const end of ["\r", "\r\n"]) {
      const redactor = createRedactor([`header line${end}secretpass99${end}more text here`]);
      expect(redactor.clean("got secretpass99 here")).toBe(`got ${REDACTED} here`);
    }
  });
});

describe("the hashes of long forms", () => {
  /** Both hashes of a form. */
  const hashOf = (form: string) => {
    const steps = formHash(form);
    for (;;) {
      const next = steps.next();
      if (next.done) return next.value;
    }
  };

  it("match only on both hashes, not on their sum", () => {
    // Two forms of the same length and first characters whose two hashes add up the same.
    const a = "collide-whztzzgqknbnvidgxvuijdwknnk";
    const b = "collide-oddytadwoffkuxujphczaauiyct";
    const ha = hashOf(a);
    const hb = hashOf(b);
    expect(a).toHaveLength(b.length);
    expect(ha.h1 + ha.h2).toBe(hb.h1 + hb.h2);
    expect(hashKey(ha.h1, ha.h2)).not.toBe(hashKey(hb.h1, hb.h2));
    expect(createRedactor([a]).clean(`x ${b} y`)).toBe(`x ${b} y`);
    expect(createRedactor([a]).clean(`x ${a} y`)).toBe(`x ${REDACTED} y`);
  });

  it("are all made even when a read stops while it hashes them", async () => {
    // Forms over 32 characters that start the same: as it is, JSON-escaped and collapsed. The
    // text holds the collapsed one, hashed last.
    const value = "secretvalue-abcdef\tghijklmnop-0123456789-xyz";
    const text = "head secretvalue-abcdef ghijklmnop-0123456789-xyz tail";
    const expected = `head ${REDACTED} tail`;
    const count = async () => {
      let steps = 0;
      await createRedactor([value]).prepare(text, async () => {
        steps++;
      });
      return steps;
    };
    const all = await count();
    for (let k = 1; k <= all; k++) {
      const redactor = createRedactor([value]);
      let steps = 0;
      await expect(
        redactor.prepare(text, async () => {
          if (++steps === k) throw new OutOfTime();
        }),
      ).rejects.toThrow(OutOfTime);
      expect(redactor.clean(text)).toBe(expected);
    }
  });
});

describe("envValuesOf", () => {
  const env = (count: number, longest: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`V_${i}`, i === 7 ? "x".repeat(longest) : `v${i}`]),
    );

  it("keeps every value of a valid env: 200 variables, one of exactly 32 KiB", () => {
    const values = envValuesOf({ env: env(200, 32 * 1024) });
    expect(values).toHaveLength(200);
    expect(values[7]).toHaveLength(32 * 1024);
    expect(values[199]).toBe("v199");
    expect(RunnerInputSchema.shape.env.safeParse(env(200, 32 * 1024)).success).toBe(true);
  });

  it("reads no more than a valid env may hold", () => {
    // The 201st variable, and a value one character too long, are left out.
    expect(envValuesOf({ env: env(201, 10) })).toHaveLength(200);
    expect(envValuesOf({ env: env(201, 10) })).not.toContain("v200");
    const long = envValuesOf({ env: env(10, 32 * 1024 + 1) });
    expect(long).toHaveLength(9);
    expect(long).not.toContain("x".repeat(32 * 1024 + 1));
    expect(envValuesOf({ env: { A: 1, B: "b-value" } })).toEqual(["b-value"]);
    expect(envValuesOf({})).toEqual([]);
  });
});

describe("a flood of control-string introducers", () => {
  const MiB = 1024 * 1024;
  const value = Array.from({ length: 32 * 1024 }, (_, i) =>
    String.fromCharCode(97 + ((i * 7) % 26)),
  ).join("");
  const ESC = String.fromCharCode(0x1b);

  it.each([
    ["U+0090 (DCS)", String.fromCharCode(0x90)],
    ["U+009D (OSC)", String.fromCharCode(0x9d)],
    ["ESC ]", `${ESC}]`],
    ["ESC P", `${ESC}P`],
  ])(
    "is read in linear time: 2 and 4 Mi characters of %s",
    (_, introducer) => {
      const redactor = createRedactor([KEY]);
      const work = (size: number) => {
        const result = cutWork(redactor, introducer.repeat(size / introducer.length), 3000);
        expect(result.out).toBe("");
        expect(Math.max(...result.steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
        return result.total;
      };
      // Twice the text, twice the work: about 2, where quadratic would be about 4.
      const ratio = work(4 * MiB) / work(2 * MiB);
      expect(ratio).toBeGreaterThan(1.5);
      expect(ratio).toBeLessThan(2.5);
    },
    // Only a catastrophe: quadratic, 4 Mi characters of U+0090 took over a minute.
    60_000,
  );

  /** 4 Mi characters of short values on every token, with a 32 KiB value: long views. */
  const dense = () => {
    const lines: string[] = [];
    for (let i = 0, length = 0; length < 4 * MiB; i++) {
      const line = `1 x 0 1 x 0 ${i} 1 x 0\n`;
      lines.push(line);
      length += line.length;
    }
    return lines.join("");
  };

  it.each([
    ["a flood of U+0090", () => String.fromCharCode(0x90).repeat(4 * MiB)],
    ["short values on every token", dense],
  ])(
    "stops cleanCut at the first step past its deadline, whichever step that is: %s",
    (_, make) => {
      const redactor = createRedactor([value, "1", "x", "0"]);
      const text = make();
      const all = cutWork(redactor, text, 3000).steps.length;
      // The first step (making the text plain), one in the middle (for the dense text, inside
      // the search of a view over a megabyte long), and the last but one.
      for (const at of new Set([1, Math.ceil(all / 2), all - 1])) {
        const start = Date.now();
        const steps: number[] = [];
        // Past the deadline once step `at` is done.
        const now = vi
          .spyOn(Date, "now")
          .mockImplementation(() => (steps.length >= at ? start + 1 : start));
        try {
          expect(() =>
            redactor.cleanCut(text, 3000, { until: start, onStep: (work) => steps.push(work) }),
          ).toThrow(OutOfTime);
        } finally {
          now.mockRestore();
        }
        // Stopped right after that step, and no step was a whole view of megabytes.
        expect(steps).toHaveLength(at);
        expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
      }
    },
    30_000,
  );

  it.each([
    ["a flood of U+0090", Buffer.from(String.fromCharCode(0x90).repeat(256 * 1024))],
    ["short values on every token", Buffer.from(dense().slice(0, 512 * 1024))],
  ])(
    "never holds up other events for long while it reads the output: %s",
    async (_, chunk) => {
      const buffer = new OutputBuffer(MiB, createRedactor([value, "1", "x", "0"]));
      while (buffer.bytes < 20 * MiB) buffer.write(chunk);
      // Turns of the event loop while the output is read, on a clock that moves 1 ms a step:
      // the read is paced as it is in a run, so it lets other events in every SLICE_MS steps.
      let turns = 0;
      let reading = true;
      const tick = () => {
        turns++;
        if (reading) setImmediate(tick);
      };
      setImmediate(tick);
      let clock = Date.now();
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      const steps: number[] = [];
      try {
        await buffer.text({
          onStep: (work) => {
            steps.push(work);
            clock += 1;
          },
        });
      } finally {
        now.mockRestore();
        reading = false;
      }
      // No step holds the thread for more than MAX_STEP_WORK characters (a whole view did,
      // before), and the event loop had a turn every SLICE_MS steps or so.
      expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
      expect(turns).toBeGreaterThanOrEqual(Math.floor(steps.length / SLICE_MS));
      // The steps cover the read: at least every byte kept, once.
      expect(steps.reduce((a, b) => a + b, 0)).toBeGreaterThan(2 * 5 * MiB);
    },
    30_000,
  );

  it("sees a signal during the output read, and shows only why", async () => {
    const buffer = new OutputBuffer(MiB, createRedactor([value]));
    const chunk = Buffer.from(String.fromCharCode(0x90).repeat(256 * 1024));
    while (buffer.bytes < 20 * MiB) buffer.write(chunk);
    const controller = new AbortController();
    // The signal comes in the middle of the read, after 30 steps, on a clock that moves 1 ms a
    // step. The read is paced as in a run, so it stops at the next paced check: within SLICE_MS
    // steps.
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    let steps = 0;
    let after = 0;
    let out: string;
    try {
      out = await buffer.text({
        signal: controller.signal,
        onStep: () => {
          clock += 1;
          if (controller.signal.aborted) after++;
          if (++steps === 30) controller.abort();
        },
      });
    } finally {
      now.mockRestore();
    }
    expect(after).toBeLessThanOrEqual(SLICE_MS);
    expect(out).toBe(`[... ${buffer.bytes} bytes not read: the run was stopped ...]`);
  }, 30_000);
});

describe("clean: a value inside a control string", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(7);
  const secret = "link-target-secret";

  it("takes out the whole OSC 8 link, with a value in its target, before searching", () => {
    const redactor = createRedactor([secret]);
    for (const end of [BEL, `${ESC}\\`, String.fromCharCode(0x9c)]) {
      const link = `${ESC}]8;;http://example.invalid/?token=${secret}&next=1${end}`;
      expect(redactor.clean(`see ${link}the docs${ESC}]8;;${end} now`)).toBe("see the docs now");
    }
  });

  it("doesn't read the backslash that ends a control string as an escape", () => {
    const redactor = createRedactor([secret]);
    const backslash = String.fromCharCode(92);
    // Every character of the value as a `\uXXXX` escape, right after the link's ST (ESC \).
    const escaped = secret
      .split("")
      .map((c) => `${backslash}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const st = `${ESC}${backslash}`;
    const text = `${ESC}]8;;http://example.invalid/${st}docs${ESC}]8;;${st}${escaped}!`;
    expect(redactor.clean(text)).toBe(`docs${REDACTED}!`);
  });

  it("takes out a window title that holds a value, and leaves other text alone", () => {
    const redactor = createRedactor([secret]);
    const title = `${String.fromCharCode(0x9d)}0;job ${secret} running${BEL}`;
    expect(redactor.clean(`a ${title}b`)).toBe("a b");
    expect(redactor.clean(`a ${secret} ${ESC}]0;title${BEL}b`)).toBe(`a ${REDACTED} b`);
  });
});

describe("cleanCut: an escape cut at the edge", () => {
  it("leaves no stray [ where the cut falls inside an escape", () => {
    const options = { complete: false };
    expect(createRedactor([]).cleanCut("start \x1B[1;3", 100, options)).toBe("start …");
    expect(createRedactor([]).cleanCut("start \x1B", 100, options)).toBe("start …");
    expect(createRedactor([]).cleanCut("start \x1B]8;;http://x", 100, options)).toBe("start …");
  });
});

describe("the reaper forgets a group", () => {
  it("as soon as the group's leader exits, while the group is still there", async () => {
    const calls: string[] = [];
    const reaper = {
      watch: (pid: number) => calls.push(`+${pid}`),
      forget: (pid: number) => calls.push(`-${pid}`),
    };
    // The leader starts a child in its group and exits; the child stays.
    const child = startProcess("sleep 30 & exit 0", {
      cwd: tmpdir(),
      env: appEnvironment({}),
      output: new OutputBuffer(1024, createRedactor([])),
      reaper,
    });
    const pid = child.pid!;
    expect(calls).toEqual([`+${pid}`]);
    await child.exited;
    await vi.waitFor(() => expect(calls).toEqual([`+${pid}`, `-${pid}`]));
    // The group outlived its leader; the runner itself still stops it.
    expect(() => process.kill(-pid, 0)).not.toThrow();
    await child.stop(100);
  });

  it("and the reaper process signals only the groups it still has", async () => {
    const start = () => {
      const group = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      return group.pid!;
    };
    const kept = start();
    const killed = start();
    try {
      const reaper = spawn(process.execPath, ["-e", REAPER_SOURCE], {
        stdio: ["pipe", "ignore", "ignore"],
      });
      // As the runner writes it: both watched, then the first forgotten. Closing the pipe is
      // the runner dying.
      reaper.stdin.end(`+${kept}\n+${killed}\n-${kept}\n`);
      await new Promise((resolve) => reaper.once("exit", resolve));
      await vi.waitFor(() => expect(() => process.kill(-killed, 0)).toThrow());
      expect(() => process.kill(-kept, 0)).not.toThrow();
    } finally {
      for (const pid of [kept, killed]) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });
});

describe("sanitize: control strings and their ends", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(7);
  const ST = `${ESC}\\`;

  it("reads a BEL inside a DCS, SOS, PM or APC string as part of it, and only ST as its end", () => {
    for (const introducer of ["P", "X", "^", "_"]) {
      expect(sanitize(`a ${ESC}${introducer}q${BEL}hidden payload${ST}b`)).toBe("a b");
    }
    for (const introducer of [0x90, 0x98, 0x9e, 0x9f]) {
      const text = `a ${String.fromCharCode(introducer)}q${BEL}hidden${String.fromCharCode(0x9c)}b`;
      expect(sanitize(text)).toBe("a b");
    }
    // An OSC string does end at BEL.
    expect(sanitize(`a ${ESC}]0;title${BEL}b`)).toBe("a b");
  });

  it("ends a control string at CAN or SUB, or at an ESC that isn't ST", () => {
    expect(sanitize(`a ${ESC}]0;title${String.fromCharCode(0x18)}b`)).toBe("a b");
    expect(sanitize(`a ${ESC}Pq data${ESC}[31mb`)).toBe("a b");
  });

  it("takes out an escape or string the end of the text cuts short", () => {
    for (const cut of [ESC, `${ESC}[`, `${ESC}[38;5;19`, `${ESC}]8;;http://example.invalid/`]) {
      expect(sanitize(`ok ${cut}`)).toBe("ok ");
    }
  });

  it("takes out the rest of an escape or control string at a cut start", () => {
    const startEdge = { startEdge: true };
    expect(sanitize("8;5;196mred", startEdge)).toBe("red");
    expect(sanitize("[38;5;196mred", startEdge)).toBe("red");
    expect(sanitize(`example.invalid/target${ST}link`, startEdge)).toBe("link");
    expect(sanitize(`example.invalid/target${BEL}link`, startEdge)).toBe("link");
    // A BEL after a newline is a bell, not the end of a string.
    expect(sanitize(`\nline${BEL} text`, startEdge)).toBe("\nline text");
  });
});

describe("OutputBuffer: cuts that fall inside escapes", () => {
  const ESC = String.fromCharCode(0x1b);
  const ST = `${ESC}\\`;
  const colored = `${ESC}[38;5;196mab${ESC}[0m`;
  const target = `http://example.invalid/${"t".repeat(5000)}`;
  const linked = `${ESC}]8;;${target}${ST}ab${ESC}]8;;${ST}`;

  /** What's shown, less the line that counts what was dropped. */
  const shown = (out: string) => out.replace(/\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/, "");

  it.each([
    // A window's first read is 4 KiB: about 480 characters of this once plain, so with half the
    // cap near that, all of a window is shown, the start of the tail's included.
    ["a CSI sequence", colored, 4000, [64, 936, 944, 952, 960, 968]],
    ["an OSC 8 link with a long target", linked, 40, [64]],
  ])("leaves no part of %s at either end, wherever the cut falls", async (_, unit, count, caps) => {
    for (const cap of caps) {
      for (let pad = 0; pad < unit.length; pad += unit === colored ? 1 : 97) {
        const buffer = new OutputBuffer(cap, createRedactor([]));
        // Padding at both ends moves both cuts: the head's from the start, the tail's from the
        // end.
        buffer.write(Buffer.from(`${"a".repeat(pad)}${unit.repeat(count)}${"b".repeat(pad)}`));
        expect(buffer.truncated).toBe(true);
        const out = shown(await buffer.text());
        expect(out).toMatch(/^[ab]+$/);
      }
    }
  });

  it("leaves none where bytes were dropped between the ends", async () => {
    for (const unit of [colored, linked]) {
      const buffer = new OutputBuffer(1024, createRedactor([]));
      const chunk = Buffer.from(unit.repeat(Math.ceil(64_000 / unit.length)));
      while (buffer.bytes < 3 * 1024 * 1024) buffer.write(chunk.subarray(0, chunk.length - 7));
      const out = shown(await buffer.text());
      expect(out).toMatch(/^[ab]+$/);
    }
  });

  it("leaves none at the end of a cleanCut read", () => {
    const redactor = createRedactor([]);
    for (const unit of [colored, linked]) {
      const text = unit.repeat(3);
      for (let end = 0; end <= text.length; end += unit === colored ? 1 : 89) {
        const out = redactor.cleanCut(text.slice(0, end), 10_000, { complete: false });
        expect(out).toMatch(/^[ab]*…$/);
      }
    }
  });
});

describe("every pass steps: about 3 MB through each", () => {
  const MB = 3 * 1024 * 1024;
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length));
  // A 32 KiB value, so cleanCut's margin (and the text it reads) is over a megabyte.
  const wide = Array.from({ length: 32 * 1024 }, (_, i) =>
    String.fromCharCode(97 + ((i * 11) % 26)),
  ).join("");
  // A value whose base64 is longer than a step: hashed when the text first holds it.
  const emoji = String.fromCodePoint(0x1f600).repeat(16 * 1024);
  const backslash = String.fromCharCode(92);
  const cases: [string, string[], () => string][] = [
    [
      "the hashed path: a form longer than a step, and the text's prefix hashes",
      [emoji, wide],
      () => fill(`${Buffer.from(emoji).toString("base64")} `),
    ],
    ["percent decoding: runs of %41", ["percent-value-1", wide], () => fill("%41")],
    [
      "unescaping twice, mapped through the first view: \\u0041",
      ["escaped-value-1", wide],
      () => fill(`${backslash}${backslash}u0041`),
    ],
    ["the whitespace-collapsed view: runs of tabs", ["spaced value 1", wide], () => fill("ab\t")],
    // Over 64 Ki matches, so rendering them is many steps too.
    ["rendering many matches", ["match-value-1", wide], () => fill("match-value-1 ")],
  ];

  it.each(cases)(
    "no step does more than MAX_STEP_WORK: %s",
    async (_, values, make) => {
      const text = make();
      const steps: number[] = [];
      const check = async (work: number) => {
        steps.push(work);
      };
      const part = await createRedactor(values).prepare(text, check);
      expect(part.length).toBeGreaterThan(0);
      // Rendered whole, from the start and from the end.
      await part.render(0, part.length);
      await part.render(0, part.length, { fromEnd: true });
      expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
      expect(steps.reduce((a, b) => a + b, 0)).toBeGreaterThan(text.length);
    },
    60_000,
  );

  /**
   * The work `cleanCut` counts for a text where each of `places` places starts with `shared`,
   * with one form of each length in `lengths` starting there too.
   */
  const groupWork = (lengths: number[], places: number) => {
    const value = lengths.map((length) => `shared${"y".repeat(length - 6)}`).join("\n");
    const text = "sharedq ".repeat(places);
    const { steps, total } = cutWork(createRedactor([value]), text, 3000);
    return { steps, total, text };
  };
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it.each([
    // Compared by the text there: each lookup reads that many characters.
    ["forms of up to 32 characters", range(7, 32), (length: number) => length],
    // Compared by hash: each lookup is one unit of work.
    ["hashed forms, over 32 characters", range(33, 250), () => 1],
  ])(
    "counts each lookup in a group of forms that share their first characters: %s",
    (_, lengths, cost) => {
      const places = 2000;
      const { steps, total, text } = groupWork(lengths, places);
      // Every place looks up every length once, and that work is counted, so the checks between
      // steps keep coming however many forms share a place.
      const lookups = places * lengths.reduce((sum, length) => sum + cost(length), 0);
      expect(total).toBeGreaterThanOrEqual(text.length + lookups);
      expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
    },
    60_000,
  );

  it.each(cases)(
    "cleanCut stops at the step its deadline passes, in the middle: %s",
    (_, values, make) => {
      const redactor = createRedactor(values);
      const text = make();
      const all = cutWork(redactor, text, 3000).steps.length;
      const at = Math.ceil(all / 2);
      const start = Date.now();
      const steps: number[] = [];
      const now = vi
        .spyOn(Date, "now")
        .mockImplementation(() => (steps.length >= at ? start + 1 : start));
      try {
        expect(() =>
          redactor.cleanCut(text, 3000, { until: start, onStep: (work) => steps.push(work) }),
        ).toThrow(OutOfTime);
      } finally {
        now.mockRestore();
      }
      expect(steps).toHaveLength(at);
      expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
    },
    60_000,
  );
});

describe("prepare: a long text of escapes and values", () => {
  it("checks after every step, and no step is long: 3 MB of escapes before values", async () => {
    const ESC = String.fromCharCode(0x1b);
    const unit = `${ESC}[0mdb-password-1 `;
    const text = unit.repeat(Math.ceil((3 * 1024 * 1024) / unit.length));
    const redactor = createRedactor(["db-password-1"]);
    // The work of each step: the check runs after every one.
    const steps: number[] = [];
    const check = async (work: number) => {
      steps.push(work);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const part = await redactor.prepare(text, check);
    const out = await part.render(0, part.length);
    expect(out.startsWith(`${REDACTED} ${REDACTED} `)).toBe(true);
    expect(out).not.toContain("password");
    // No step does more than MAX_STEP_WORK characters of work, across the sanitize pass, the
    // search and the render; and the steps cover the text, every character at least once.
    expect(Math.max(...steps)).toBeLessThanOrEqual(MAX_STEP_WORK);
    expect(steps.reduce((a, b) => a + b, 0)).toBeGreaterThan(text.length);
  }, 30_000);
});

describe("paced", () => {
  it("runs the check only once SLICE_MS has passed since it last ran", async () => {
    let clock = 1_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      let checks = 0;
      const step = paced(async () => {
        checks++;
      });
      // 100 steps of 1 ms: a check at 20, 40, 60, 80 and 100 ms.
      for (let i = 0; i < 100; i++) {
        clock += 1;
        await step(1);
      }
      expect(checks).toBe(100 / SLICE_MS);
      // Steps with no time passing: no check.
      for (let i = 0; i < 100; i++) await step(1);
      expect(checks).toBe(100 / SLICE_MS);
    } finally {
      now.mockRestore();
    }
  });
});

describe("exitCodeFor", () => {
  const result = (parts: Partial<VerifyResult>): VerifyResult => ({
    version: 1,
    status: "completed",
    summary: { pass: 1, fail: 0, blocked: 0 },
    scenarios: [],
    appOutput: { untrusted: true, text: "", bytes: 0, truncated: false },
    timing: { startedAt: new Date(0).toISOString(), totalMs: 1 },
    ...parts,
  });

  it("exits as stopped for a signal that came while the result was written", () => {
    const controller = new AbortController();
    expect(exitCodeFor(result({}), controller.signal)).toBe(EXIT_CODES.written);
    controller.abort();
    expect(exitCodeFor(result({}), controller.signal)).toBe(EXIT_CODES.stopped);
  });

  it("exits as stopped for a stop the result records, whatever else blocked it", () => {
    const signal = new AbortController().signal;
    const blocked = { reason: "input_invalid", message: "x" } as const;
    expect(exitCodeFor(result({ status: "blocked", blocked }), signal)).toBe(
      EXIT_CODES.inputRefused,
    );
    expect(exitCodeFor(result({ status: "blocked", blocked, stopped: true }), signal)).toBe(
      EXIT_CODES.stopped,
    );
  });
});

describe("runVerify: the runner's own failure", () => {
  it.each([
    ["notes a stop beside it", true],
    ["has no note without a stop", false],
  ])("%s", async (_, aborted) => {
    const folder = mkdtempSync(join(tmpdir(), "verify-runner-failure-"));
    try {
      // A directory where an old screenshot would be: removing it fails, inside the runner.
      mkdirSync(join(folder, "screenshots", "01-01-old.png"), { recursive: true });
      writeFileSync(join(folder, "screenshots", "01-01-old.png", "kept"), "x");
      const controller = new AbortController();
      if (aborted) controller.abort();
      const result = await runVerify({}, { outputDir: folder, signal: controller.signal });
      expect(result.blocked?.reason).toBe("runner_error");
      expect(result.blocked?.message).toMatch(
        aborted
          ? /^The runner failed \(\w+\)\. The run was stopped\.$/
          : /^The runner failed \(\w+\)\.$/,
      );
      expect(result.stopped).toBe(aborted ? true : undefined);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("fill from the environment", () => {
  const fill = (fromEnv: string) =>
    ({ action: "fill", target: { label: "Password" }, fromEnv }) as const;
  const scenario = (...steps: Scenario["steps"]): Scenario => ({ id: "s", title: "S", steps });

  it("blocks the first step whose variable is missing, empty or short, naming it but never its value", () => {
    const env = {
      VERIFY_LOGIN_OK: "long enough",
      VERIFY_LOGIN_EMPTY: "",
      VERIFY_LOGIN_SHORT: "1234567",
      // Eight characters with the padding, five without.
      VERIFY_LOGIN_PADDED: " abcde  ",
    };
    const redactor = createRedactor(Object.values(env));
    const problem = (...names: string[]) =>
      fillEnvProblem(scenario(...names.map(fill)), env, redactor);
    expect(problem("VERIFY_LOGIN_OK")).toBeUndefined();
    expect(problem("VERIFY_LOGIN_OK", "VERIFY_LOGIN_ABSENT", "VERIFY_LOGIN_SHORT")).toEqual({
      reason: "env_missing",
      message:
        "Step 2 fills VERIFY_LOGIN_ABSENT, which is missing or empty in the run's environment.",
    });
    expect(problem("VERIFY_LOGIN_EMPTY")?.reason).toBe("env_missing");
    expect(problem("VERIFY_LOGIN_SHORT")).toEqual({
      reason: "env_value_short",
      message: "Step 1 fills VERIFY_LOGIN_SHORT, whose value is shorter than 8 characters.",
    });
    expect(problem("VERIFY_LOGIN_PADDED")?.reason).toBe("env_value_short");
    // A literal value is never checked.
    const literal = scenario({ action: "fill", target: { label: "Name" }, value: "x" });
    expect(fillEnvProblem(literal, {}, redactor)).toBeUndefined();
  });

  it("describes the step by the variable's name", () => {
    expect(describeStep(fill("VERIFY_LOGIN_PASSWORD"))).toBe(
      'Filling the field labelled "Password" from VERIFY_LOGIN_PASSWORD',
    );
    expect(describeStep({ action: "fill", target: { label: "Name" }, value: "Ann" })).toBe(
      'Filling the field labelled "Name"',
    );
  });

  it("types the value and masks the field in every later screenshot", async () => {
    const value = "moose-pass-2026";
    const filled: string[] = [];
    const masks: unknown[] = [];
    const locators = new Map<string, unknown>();
    const locator = (label: string) => {
      if (!locators.has(label)) {
        locators.set(label, { fill: (text: string) => Promise.resolve(void filled.push(text)) });
      }
      return locators.get(label);
    };
    const page = {
      setDefaultTimeout: () => undefined,
      setDefaultNavigationTimeout: () => undefined,
      on: () => undefined,
      getByLabel: locator,
      screenshot: (options: { mask?: unknown }) => {
        masks.push(options.mask);
        return Promise.resolve(Buffer.from("png"));
      },
      isClosed: () => false,
    };
    const context = {
      newPage: () => Promise.resolve(page),
      on: () => undefined,
      close: () => Promise.resolve(),
    };
    const browser = {
      newContext: () => Promise.resolve(context),
      on: () => undefined,
      off: () => undefined,
      isConnected: () => true,
    } as unknown as Browser;
    const outputDir = mkdtempSync(join(tmpdir(), "verify-runner-mask-"));
    try {
      const result = await runScenario(
        browser,
        scenario(
          { action: "screenshot", name: "before" },
          { action: "fill", target: { label: "Name" }, value: "Ann" },
          { action: "screenshot", name: "literal" },
          fill("VERIFY_LOGIN_PASSWORD"),
          { action: "screenshot", name: "after" },
        ),
        {
          baseUrl: "http://127.0.0.1:3000",
          stepTimeoutMs: 1000,
          deadline: Date.now() + 10_000,
          outputDir,
          scenarioIndex: 0,
          screenshots: { remaining: 10 },
          maxConsoleErrors: 10,
          maxFailedRequests: 10,
          redactor: createRedactor([value]),
          env: { VERIFY_LOGIN_PASSWORD: value },
        },
      );
      expect(result.verdict).toBe("pass");
      expect(filled).toEqual(["Ann", value]);
      expect(masks).toEqual([undefined, undefined, [locators.get("Password")]]);
      expect(JSON.stringify(result)).not.toContain(value);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
