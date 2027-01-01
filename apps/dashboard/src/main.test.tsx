// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openMenu, stubApi, stubRadixDom } from "./testing.js";

/**
 * Browsers can hold one release's index.html and another's app.js. The fixture is index.html as it
 * was before the shell (#1189).
 */
const page = (file: string) =>
  new DOMParser().parseFromString(
    readFileSync(join(import.meta.dirname, file), "utf8"),
    "text/html",
  );
const BEFORE = "fixtures/index-before-shell.html";

const ids = (html: Document) => [...html.querySelectorAll("[id]")].map(({ id }) => id);

beforeAll(stubRadixDom);

beforeEach(() => {
  vi.resetModules();
  window.history.replaceState(null, "", "/repos");
});

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("app.js and index.html of different releases", () => {
  it.each([
    ["this index.html", "index.html", []],
    ["the one before the shell", BEFORE, []],
    ["one with only the menu and the account", BEFORE, ["theme"]],
  ])("shows the page, the menu, the organizations and Sign out in %s", async (_, file, without) => {
    const tenants = ["acme", "beta"].map((login) => ({ tenantId: login, login, role: "member" }));
    const sent = stubApi({
      "GET /api/me": {
        body: {
          login: "ada",
          orgs: [],
          ownerOrgs: [],
          repos: 1,
          multiTenant: true,
          activeTenantId: "acme",
          tenants,
        },
      },
      "GET /api/repos": { body: { repos: [{ repo: "acme/api", openFindings: 3, blocking: 1 }] } },
      "POST /api/auth/logout": { body: {} },
    });
    document.body.innerHTML = page(file).body.innerHTML;
    for (const id of without) document.getElementById(id)?.remove();
    await act(async () => {
      await import("./main.js");
    });
    expect(await screen.findByText("acme/api")).toBeTruthy();
    const header = within(document.querySelector(".sidebar") as HTMLElement);
    expect(header.getByRole("link", { name: "Runs" }).getAttribute("href")).toBe("/runs");
    expect(header.getByRole("button", { name: "Organization: acme" })).toBeTruthy();
    openMenu(header.getByRole("button", { name: "Account: ada" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(window.location.pathname).toBe("/signed-out"));
    expect(sent.at(-1)).toMatchObject({ method: "POST", path: "/api/auth/logout" });
  });

  it("keeps every element the last app.js starts in", () => {
    expect(ids(page(BEFORE))).toEqual(["theme", "nav", "account", "main"]);
    expect(ids(page("index.html"))).toEqual(expect.arrayContaining(ids(page(BEFORE))));
  });
});
