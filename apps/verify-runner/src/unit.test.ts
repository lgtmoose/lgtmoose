import { describe, expect, it } from "vitest";
import { onLoopback } from "./browser.js";
import { RunnerInputSchema } from "./input.js";
import {
  MINIMAL_PATH,
  OutputBuffer,
  appEnvironment,
  outputEndBytes,
  spawnErrorMessage,
} from "./process.js";
import { MAX_CLEAN_WINDOW, REDACTED, createRedactor } from "./redact.js";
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
    const started = Date.now();
    const out = redactor.cleanCut(huge, 1000);
    expect(Date.now() - started).toBeLessThan(200);
    expect(out).toBe(`${"x".repeat(990)}${REDACTED}…`);
  });

  it("cuts after a value that runs across the cut, never through it", () => {
    const redactor = createRedactor([KEY]);
    expect(redactor.cleanCut(`abc${KEY}${"z".repeat(50)}`, 10)).toBe(`abc${REDACTED}…`);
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
    expect(cut(`ab${smile}`, 3)).toBe("ab…");
    expect(cut(`ab${smile}c`, 4)).toBe(`ab${smile}…`);
  });

  it("redacts a value hidden with tag characters", () => {
    const redactor = createRedactor([KEY]);
    expect(redactor.clean(`k=${KEY.slice(0, 5)}${hidden}${KEY.slice(5)}`)).toBe(`k=${REDACTED}`);
  });
});

describe("OutputBuffer: multibyte output", () => {
  it("cuts by bytes, so multibyte output stays within the cap", () => {
    const buffer = new OutputBuffer(1024, createRedactor([]));
    buffer.write(Buffer.from("€".repeat(3000)));
    const [head = "", tail = ""] = buffer.text().split(/\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/);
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
    const text = `${"a".repeat(995)}${KEY.slice(0, 8)}${split}${KEY.slice(8)}${"z".repeat(50)}`;
    expect(redactor.cleanCut(text, 1000)).toBe(`${"a".repeat(995)}${REDACTED}…`);
  });

  it.each([
    ["a zero-width space", zwsp],
    ["a terminal escape", escape],
  ])("is redacted whole at an output cut, split by %s", (_, split) => {
    const redactor = createRedactor([KEY]);
    const buffer = new OutputBuffer(1024, redactor);
    buffer.write(Buffer.from(`${"a".repeat(505)}${KEY.slice(0, 8)}${split}${KEY.slice(8)}`));
    buffer.write(Buffer.from("b".repeat(3000)));
    const out = buffer.text();
    expect(out).not.toMatch(/top|secret|ABCDEF|MNOP/);
    expect(out.startsWith(`${"a".repeat(505)}${REDACTED}`)).toBe(true);
  });
});

describe("OutputBuffer: a character split between head and tail", () => {
  it("decodes it whole when nothing was dropped", () => {
    const redactor = createRedactor([]);
    // A cap above what the head keeps, so nothing is cut: the euro sign's three bytes start at
    // the head's last byte, so the head ends inside it.
    const cap = 4 * 1024 * 1024;
    const head = outputEndBytes(cap, redactor);
    const buffer = new OutputBuffer(cap, redactor);
    buffer.write(Buffer.from(`${"a".repeat(head - 1)}€${"b".repeat(500)}`));
    const out = buffer.text();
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

  it("never shows part of a value when redaction shortens the text (a value on every line)", () => {
    const secret = "S".repeat(40) + "0123456789".repeat(6) + "TT";
    const redactor = createRedactor([secret]);
    const buffer = new OutputBuffer(64 * 1024, redactor);
    for (let i = 0; i < 20000; i++) buffer.write(Buffer.from(`req ${i} KEY=${secret}\n`));
    const out = buffer.text();
    expect(out).toMatch(/bytes dropped/);
    expect(showsPart(out, secret)).toBe(false);
    // Still about half the cap at each end, as before.
    const [head = "", tail = ""] = out.split(/\n\[\.\.\. \d+ bytes dropped \.\.\.\]\n/);
    expect(Buffer.byteLength(head)).toBeGreaterThan(30 * 1024);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(30 * 1024);
  }, 30_000);

  it("never shows part of a value when stripping shortens the text (invisible padding)", () => {
    const secret = "SUPERSECRETVALUE-0123";
    const redactor = createRedactor([secret]);
    const zwsp = String.fromCodePoint(0x200b);
    // Each line is 206 bytes, mostly invisible; offsets move where each end's edge falls in it.
    for (let offset = 0; offset < 206; offset += 11) {
      const buffer = new OutputBuffer(1024, redactor);
      buffer.write(Buffer.from("a".repeat(offset)));
      for (let i = 0; i < 100; i++) buffer.write(Buffer.from(`${zwsp.repeat(60)}KEY=${secret}\n`));
      const out = buffer.text();
      expect(out).toMatch(/bytes dropped/);
      expect(showsPart(out, secret), `offset ${offset}`).toBe(false);
      expect(out).toContain(`KEY=${REDACTED}`);
    }
  }, 30_000);

  it("never shows part of a value cut off at the edge of an end", () => {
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
      const out = buffer.text();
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
    (_, value) => {
      const redactor = createRedactor([value]);
      // Each end's bytes are fixed: at most 5.5 MiB, however the output strips.
      expect(outputEndBytes(MiB, redactor)).toBeLessThanOrEqual(5.5 * MiB);
      const buffer = new OutputBuffer(MiB, redactor);
      const before = process.memoryUsage().heapUsed;
      const started = Date.now();
      let slowestWrite = 0;
      for (let i = 0; i < 256; i++) {
        const at = Date.now();
        buffer.write(flood);
        slowestWrite = Math.max(slowestWrite, Date.now() - at);
      }
      const out = buffer.text();
      // A write only copies bytes, so it never holds up the event loop (a signal is handled).
      expect(slowestWrite).toBeLessThan(100);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(512 * MiB);
      expect(out).toMatch(/bytes dropped/);
      expect(out.includes(value.slice(0, 12))).toBe(false);
    },
    60_000,
  );

  it("reads ordinary logs quickly, however long", () => {
    const redactor = createRedactor(["SUPERSECRETVALUE-0123"]);
    const buffer = new OutputBuffer(64 * 1024, redactor);
    const chunk = Buffer.from(
      Array.from({ length: 1000 }, (_, i) => `GET /api/items/${i} 200 3ms user=alice\n`).join(""),
    );
    const started = Date.now();
    while (buffer.bytes < 100 * MiB) buffer.write(chunk);
    const out = buffer.text();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out).toMatch(/^GET \/api\/items\/0 200/);
  }, 30_000);

  it("reads a bounded window of a page full of invisible characters", () => {
    const secret = "SUPERSECRETVALUE-0123";
    const redactor = createRedactor([secret]);
    // Zero-width spaces and line separators: stripping leaves nothing, and the separators, being
    // whitespace, make the redactor build its collapsed views over whatever it reads.
    const line = `${String.fromCodePoint(0x200b).repeat(999)}${String.fromCodePoint(0x2028)}`;
    const filler = (chars: number) => line.repeat(Math.ceil(chars / 1000)).slice(0, chars);
    // The value runs across the end of the most `cleanCut` reads, and 32 Mi characters follow.
    const page = `${"x".repeat(2000)}${filler(MAX_CLEAN_WINDOW - 2008)}${secret}${filler(32 * 1024 * 1024)}`;
    const started = Date.now();
    const out = redactor.cleanCut(page, 3000);
    // About a second for 4 Mi characters read; the whole page takes over 20.
    expect(Date.now() - started).toBeLessThan(8000);
    // Stripping leaves less than the cap, so the window grew to its most. Its end can hold part
    // of a value, so the cut keeps clear of it: what's shown stops short of the 2000 x's.
    expect(out).toMatch(/^x{900,1999}…$/);
  }, 30_000);
});
