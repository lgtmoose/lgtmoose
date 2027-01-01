// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DASHBOARD_CSP } from "@lgtmoose/config";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "./shell/menus.js";
import { GoTo } from "./shell/go-to.js";
import { NavLinks } from "./shell/nav.js";
import { Drawer } from "./shell/sidebar.js";
import { openMenu, stubApi, stubRadixDom } from "./testing.js";
import { Select } from "./ui/kit.js";

/** The page under its Content-Security-Policy (NIC-1498). */

const dir = dirname(fileURLToPath(import.meta.url));

beforeAll(() => {
  stubRadixDom();
  // No classic scrollbar: the lock's text is the one the CSP's hash is for.
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: window.innerWidth,
  });
});

afterEach(cleanup);

/** The text of every <style> now on the page, each of which the CSP must allow by its hash. */
function allowedStyles(): string[] {
  const styles = [...document.querySelectorAll("style")].map((style) => style.textContent);
  const styleSrc = DASHBOARD_CSP.split("; ").find((part) => part.startsWith("style-src "));
  for (const text of styles) {
    const hash = createHash("sha256").update(text, "utf8").digest("base64");
    expect(styleSrc?.split(" ")).toContain(`'sha256-${hash}'`);
  }
  return styles;
}

describe("the dashboard under its CSP", () => {
  it("loads its fonts from files it ships, with their licences", async () => {
    const css = await readFile(join(dir, "app.css"), "utf8");
    const urls = [...css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map((match) => match[1]);
    expect(urls).toEqual([
      "inter-latin-wght-normal.woff2",
      "jetbrains-mono-latin-wght-normal.woff2",
    ]);
    const files = await readdir(join(dir, "fonts"));
    for (const url of urls) expect(files).toContain(url);
    expect(files).toEqual(expect.arrayContaining(["inter-OFL.txt", "jetbrains-mono-OFL.txt"]));
  });

  it("allows the styles an open Radix Select adds, by hash", () => {
    render(
      <Select
        label="Choice"
        value="a"
        options={[
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ]}
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Choice" }));
    expect(screen.getByRole("listbox")).toBeTruthy();
    // Its scroll lock and its viewport's scrollbar hiding.
    expect(allowedStyles()).toHaveLength(2);
  });

  it("allows the one style the open drawer adds: the same scroll lock", () => {
    render(
      <Drawer open onOpenChange={() => undefined}>
        <AccountMenu
          me={{ login: "ada", orgs: [], repos: 0, writeRepos: 0, ownerOrgs: [], expiresAt: "" }}
        />
      </Drawer>,
    );
    expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();
    expect(allowedStyles()).toHaveLength(1);
    // A menu open in it adds none.
    openMenu(screen.getByRole("button", { name: "Account: ada" }));
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    expect(allowedStyles()).toHaveLength(1);
  });

  it("needs no style of its own for Go to", async () => {
    stubApi({ "GET /api/repos": { body: { repos: [] } }, "GET /api/runs": { body: { runs: [] } } });
    render(
      <GoTo
        menu={[]}
        sections={[]}
        parts={[]}
        route={undefined}
        open
        onOpenChange={() => undefined}
      />,
    );
    expect(await screen.findByText(/Nothing matches/)).toBeTruthy();
    expect(allowedStyles()).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("needs no style of its own for a tooltip", async () => {
    render(
      <NavLinks
        collapsed
        groups={[
          { items: [{ key: "a", label: "Runs", href: "/runs", icon: "runs", current: false }] },
        ]}
      />,
    );
    fireEvent.focus(screen.getByRole("link", { name: "Runs" }));
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    expect(allowedStyles()).toEqual([]);
  });
});
