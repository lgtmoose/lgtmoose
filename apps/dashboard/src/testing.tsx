/** Helpers for the pages' tests (jsdom): a stub of the dashboard API, and a page's controls. */
import { fireEvent, render, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import type { SettingsSectionId } from "./format.js";
import { PageProvider, type PageControls } from "./page.js";
import type { Learning } from "./types.js";

/** One request the stub saw. */
export interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/** An answer: a status and a JSON body, or a function of the request for one. */
type Reply =
  { status?: number; body?: unknown } | ((sent: Sent) => { status?: number; body?: unknown });

/**
 * Replaces `fetch` with a stub that answers "METHOD /path?query" from `replies` (404 for anything
 * else) and records what was sent.
 */
export function stubApi(replies: Record<string, Reply>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const request: Sent = {
        method: init.method ?? "GET",
        path,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      };
      sent.push(request);
      const reply = replies[`${request.method} ${path}`] ?? { status: 404 };
      const { status = 200, body = {} } = typeof reply === "function" ? reply(request) : reply;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return sent;
}

/** A page's controls, recording what it asked for. */
export function fakeControls(): PageControls & {
  reloads: number;
  notices: string[];
  navigations: string[];
} {
  const controls = {
    reloads: 0,
    loads: 1,
    notices: [] as string[],
    navigations: [] as string[],
    navigate(to: string) {
      controls.navigations.push(to);
      controls.loads += 1;
    },
    replace(to: string) {
      window.history.replaceState(null, "", to);
    },
    reload() {
      controls.reloads += 1;
      controls.loads += 1;
      return Promise.resolve();
    },
    renders: () => controls.loads,
    notify(message: string) {
      controls.notices.push(message);
    },
  };
  return controls;
}

/** Renders a page with `controls` around it. */
export function renderPage(page: ReactNode, controls: PageControls = fakeControls()): RenderResult {
  return render(<PageProvider value={controls}>{page}</PageProvider>);
}

/**
 * Renders the Settings page at a section's address; `goTo` shows another one as the router does,
 * without a load.
 */
export function renderSettings(
  page: ReactNode,
  section?: SettingsSectionId,
  controls: PageControls = fakeControls(),
): { goTo: (section: SettingsSectionId) => void } {
  const at = (now: SettingsSectionId | undefined) => (
    <PageProvider value={{ ...controls, section: now }}>{page}</PageProvider>
  );
  const { rerender } = render(at(section));
  return { goTo: (next) => rerender(at(next)) };
}

/** A learning, for a page's test. */
export function learning(overrides: Partial<Learning> = {}): Learning {
  return {
    id: "l1",
    status: "pending",
    kind: "rule",
    category: "security",
    scope: "repo",
    org: "acme",
    repo: "acme/api",
    text: "Never log tokens.",
    author: "bob",
    sourceRepo: "acme/api",
    sourcePr: 3,
    hits: 2,
    createdAt: "2026-11-01T00:00:00Z",
    lastUsedAt: undefined,
    retiredAt: undefined,
    ...overrides,
  };
}

/** Opens a Radix menu from its button, as the keyboard does: jsdom has no pointer events. */
export function openMenu(button: HTMLElement): void {
  button.focus();
  fireEvent.keyDown(button, { key: "Enter" });
}

/**
 * What Radix's Select and Switch need from the DOM that jsdom doesn't have: pointer capture,
 * `scrollIntoView` and `ResizeObserver`. Call before rendering a page with them.
 */
export function stubRadixDom(): void {
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => undefined;
  proto.releasePointerCapture ??= () => undefined;
  proto.scrollIntoView ??= () => undefined;
  window.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}
