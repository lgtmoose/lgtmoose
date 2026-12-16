// Shared by the tests; left out of the build.
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { CHROMIUM_LAUNCH_OPTIONS } from "./browser.js";
import type { VerifyResult } from "./result.js";

export const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));

// Browser tests run wherever Playwright's Chromium can start. LGTMOOSE_TEST_BROWSER=1 (the CI job
// that installs Chromium) makes a missing browser an error instead of a skip.
export const browserAvailable = await canLaunchChromium();
if (process.env.LGTMOOSE_TEST_BROWSER === "1" && !browserAvailable) {
  throw new Error("LGTMOOSE_TEST_BROWSER=1, but Playwright's Chromium couldn't start");
}

async function canLaunchChromium(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch(CHROMIUM_LAUNCH_OPTIONS);
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

export interface InputOptions {
  fixture: string;
  port: number;
  scenarios: unknown[];
  /** The scenario document's format version; 1 by default. */
  scenarioVersion?: number;
  env?: Record<string, string>;
  requiredEnv?: string[];
  args?: string[];
  setup?: unknown[];
  readyTimeoutMs?: number;
  /** Wait for the app's port to accept a connection, rather than for `/health`. */
  readyPort?: boolean;
  limits?: Record<string, number>;
}

export function inputFor(options: InputOptions) {
  return {
    version: 1,
    checkoutDir: join(FIXTURES, options.fixture),
    app: {
      // argv form, so the fixture runs with this Node without relying on PATH.
      start: [process.execPath, "server.mjs", String(options.port), ...(options.args ?? [])],
      baseUrl: `http://127.0.0.1:${options.port}`,
      ...(options.requiredEnv ? { requiredEnv: options.requiredEnv } : {}),
      ...(options.setup ? { setup: options.setup } : {}),
    },
    ready: {
      ...(options.readyPort ? { port: options.port } : { url: "/health" }),
      timeoutMs: options.readyTimeoutMs ?? 10_000,
    },
    env: options.env ?? {},
    scenarios: { version: options.scenarioVersion ?? 1, scenarios: options.scenarios },
    limits: { stepTimeoutMs: 3000, totalTimeoutMs: 60_000, ...options.limits },
  };
}

/**
 * A host off loopback that the browser's requests to are refused: `.invalid` never resolves, the
 * way a deny-by-default network without DNS refuses a host (net::ERR_NAME_NOT_RESOLVED).
 */
export const REFUSED_HOST = "refused.invalid";

/** A setup command that runs for 30 seconds unless it's stopped. */
export const SLOW_SETUP = [process.execPath, "-e", "setTimeout(() => {}, 30000)"];

/** Every way an app might write a value: raw, URL, form, base64 and JSON encodings. */
export function encodedForms(value: string): string[] {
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

/** Asserts that no env value appears anywhere in the result as written, in any encoding. */
export function expectNoEnvValues(result: VerifyResult, env: Record<string, string>) {
  const written = JSON.stringify(result, null, 2);
  for (const [name, value] of Object.entries(env)) {
    if (value.length >= 6) {
      for (const form of encodedForms(value)) {
        expect(written, `${name} as ${form}`).not.toContain(form);
        // The JSON-escaped form of each, as the file holds it.
        expect(written, `${name} as ${form}`).not.toContain(JSON.stringify(form).slice(1, -1));
      }
    } else {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(written, name).not.toMatch(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`));
    }
  }
}

/** Whether a process is still running: gone, or a zombie waiting to be reaped, is not. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

export async function waitUntilGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !pidAlive(pid);
}

/** Every live descendant of a process, from /proc (Linux). */
export function descendants(root: number): number[] {
  const parents = new Map<number, number>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      parents.set(Number(entry), ppid);
    } catch {
      // Gone already.
    }
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const [pid, ppid] of parents) {
      if (ppid === parent) {
        found.push(pid);
        queue.push(pid);
      }
    }
  }
  return found;
}

export const cartScenario = {
  id: "cart-total",
  title: "Adding two items shows a total of 20",
  steps: [
    { action: "navigate", url: "/" },
    { action: "expect_visible", target: { role: "heading", name: "Moose shop" } },
    { action: "fill", target: { label: "Quantity" }, value: "2" },
    { action: "select", target: { label: "Size" }, option: "Large" },
    { action: "click", target: { role: "button", name: "Add to cart" } },
    { action: "expect_text", target: { testId: "total" }, text: "Total: 20", exact: true },
    { action: "expect_text", target: { testId: "size" }, text: "Large" },
    { action: "screenshot", name: "cart-total" },
  ],
};

export const navigationScenario = {
  id: "cart-page",
  title: "The cart page opens from the shop",
  steps: [
    { action: "navigate", url: "/" },
    { action: "click", target: { role: "link", name: "View cart" } },
    { action: "wait_for", target: { role: "heading", name: "Your cart" } },
    { action: "expect_url", url: "/cart" },
    { action: "press", key: "Tab" },
    { action: "expect_status", url: "/health", status: 200 },
    { action: "expect_status", url: "/admin", method: "HEAD", status: 403 },
    { action: "expect_text", target: { text: "Back to the shop" }, text: "Back" },
  ],
};

/** A scenario that waits for a heading that never appears. */
export const waitingScenario = {
  id: "never-there",
  title: "Waits for something that never appears",
  steps: [
    { action: "navigate", url: "/" },
    { action: "wait_for", target: { role: "heading", name: "Never shown" } },
  ],
};
