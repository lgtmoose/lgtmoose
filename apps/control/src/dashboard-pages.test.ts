import { MAX_RETURN_LENGTH } from "@lgtmoose/config/browser";
import { describe, expect, it } from "vitest";
import { DASHBOARD_PAGES, dashboardPage, signInReturn } from "./dashboard-pages.js";

describe("signInReturn (NIC-2716)", () => {
  it("returns to each of the dashboard's pages but the sign-in page", () => {
    for (const page of DASHBOARD_PAGES) {
      const expected = page === "/signed-out" ? undefined : page;
      expect(signInReturn(page), page).toBe(expected);
      expect(signInReturn(`${page}/`), page).toBe(expected);
    }
  });

  it.each([
    "/findings?repo=acme%2Fapi.js&pr=7",
    "/findings?severity=blocking&state=open&q=a+b%2Bc.ts",
    "/runs?repo=acme%2Fapi&outcome=approve&kind=full",
    "/learnings?status=active",
    "/findings?q=caf%C3%A9+%2F%2F+%5C+%23",
  ])("keeps the filters of %s", (address) => {
    expect(signInReturn(address)).toBe(address);
  });

  it("encodes a query again, so it means the same and holds only safe characters", () => {
    const asked = "/findings?repo=acme/api&q=<é>\r\nset-cookie: a=b\\//evil.example#x";
    const returned = signInReturn(asked) ?? "";
    expect(returned).toMatch(/^\/findings\?[A-Za-z0-9*._+%&=-]+$/);
    expect([...new URL(returned, "https://d.example").searchParams]).toEqual([
      ...new URLSearchParams(asked.slice(asked.indexOf("?"))),
    ]);
  });

  it("reads a link from before the dashboard had paths", () => {
    expect(signInReturn("#/findings?repo=acme/api")).toBe("/findings?repo=acme%2Fapi");
    expect(signInReturn("#//evil.example")).toBeUndefined();
  });

  it.each([
    "",
    "/",
    "?next=/findings",
    "findings",
    "//evil.example",
    "//evil.example/findings",
    "///findings",
    "//findings",
    "/findings//",
    "/findings//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/findings\\evil.example",
    "/%2Fevil.example",
    "/%2f%2fevil.example",
    "%2F%2Fevil.example",
    "/%5Cevil.example",
    "/findings%2F..%2F..",
    "/findings/../api/auth/logout",
    "/./findings",
    "https://evil.example",
    "https://evil.example/findings",
    "https:/findings",
    "javascript:alert(1)",
    "data:text/html,x",
    "/findings@evil.example",
    ".evil.example/findings",
    "/findings#//evil.example",
    "/findings;x",
    " /findings",
    "/findings ",
    "\t/findings",
    "/\t/evil.example",
    "/find\nings",
    "/findings\r\nlocation: https://evil.example",
    "/findings\u0000",
    "\u2028/findings",
    "／findings",
    "/FINDINGS",
    "/api",
    "/api/auth/login",
    "/api/auth/login?next=/findings",
    "/api/auth/callback?code=x&state=y",
    "/index.html",
    "/app.js",
    "/billing",
    "/signed-out?error=expired",
    "/constructor",
    "/__proto__",
  ])("doesn't return to %j", (address) => {
    expect(signInReturn(address)).toBeUndefined();
  });

  it("doesn't return to a very long address, as given or as encoded", () => {
    const address = (fill: string, length: number) => `/findings?q=${fill.repeat(length)}`;
    const room = MAX_RETURN_LENGTH - address("", 0).length;
    expect(signInReturn(address("a", room))).toHaveLength(MAX_RETURN_LENGTH);
    expect(signInReturn(address("a", room + 1))).toBeUndefined();
    expect(signInReturn(address("é", room / 2))).toBeUndefined();
  });

  it("returns nothing when nothing was asked", () => {
    expect(signInReturn(undefined)).toBeUndefined();
  });
});

describe("dashboardPage", () => {
  it("takes one slash at the end, and nothing else", () => {
    expect(dashboardPage("/runs/")).toBe("/runs");
    for (const path of ["/", "", "/runs//", "/runs/1", "runs", "/%72uns"]) {
      expect(dashboardPage(path), path).toBeUndefined();
    }
  });
});
