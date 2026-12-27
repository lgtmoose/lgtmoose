// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeConfirmText } from "../format.js";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type { Contributors, OwnAccount, ProviderForms } from "../types.js";
import { ContributorsPage } from "./contributors.js";

const CLAUDE: ProviderForms = {
  providerId: "claude",
  harness: "claude-code",
  authMethods: ["oauth-token", "api-key"],
  forms: [
    { auth: "oauth-token", warning: "Token warning." },
    { auth: "api-key", warning: "Key warning." },
  ],
  cli: [],
  removeCommand: "pnpm lgtmoose auth remove --mine --id claude",
};

/** Your one Claude token. */
const ONE: OwnAccount = {
  account: 1,
  label: "Account 1",
  auth: "oauth-token",
  storedAt: "2026-11-01T00:00:00Z",
  expiry: "soon",
  expiresAt: "2026-12-20T00:00:00Z",
  state: "ready",
};

function contributors(overrides: Partial<Contributors> = {}): Contributors {
  return {
    scope: "self",
    ownerOrgs: [],
    available: true,
    enabled: true,
    canChange: true,
    manage: "dashboard",
    lifetimeDays: 365,
    warningDays: 330,
    recoveryDays: 7,
    providers: [CLAUDE],
    own: [{ providerId: "claude", accounts: [ONE], canAdd: true, removed: 0 }],
    rows: [
      {
        login: "ada",
        you: true,
        bot: false,
        token: "stored",
        runsOn: "own",
        credentials: [
          {
            providerId: "claude",
            token: "stored",
            runsOn: "own",
            auth: "oauth-token",
            storedAt: "2026-11-01T00:00:00Z",
            expiry: "soon",
            expiresAt: "2026-12-20T00:00:00Z",
          },
        ],
      },
    ],
    ...overrides,
  };
}

const STORE = "POST /api/me/credentials/claude/accounts/1";

function field(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "Claude token from claude setup-token" });
}

function confirmBox(): HTMLInputElement {
  return screen.getByRole("checkbox");
}

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("the contributors page", () => {
  it("says who pays for each credential's reviews (NIC-1499)", () => {
    const data = contributors();
    const [row] = data.rows;
    const [credential] = row!.credentials;
    renderPage(
      <ContributorsPage
        data={{
          ...data,
          rows: [
            {
              ...row!,
              credentials: [{ ...credential!, payer: { key: "plan", label: "person's plan" } }],
            },
          ],
        }}
        waiting={undefined}
      />,
    );
    expect(screen.getByRole("columnheader", { name: "Paid by" })).toBeTruthy();
    const cells = within(screen.getByText("ada (you)").closest("tr")!).getAllByRole("cell");
    expect(cells[2]?.textContent).toBe("Person's plan");
  });

  it("says when people's credentials aren't set up", () => {
    renderPage(<ContributorsPage data={contributors({ available: false })} waiting={undefined} />);
    expect(
      screen.getByText("People's own credentials aren't set up in this deployment."),
    ).toBeTruthy();
  });

  it("shows a row per person and provider, flagging an expiry soon", () => {
    renderPage(<ContributorsPage data={contributors()} waiting={undefined} />);
    const row = screen.getByText("ada (you)").closest("tr") as HTMLElement;
    expect(within(row).getByText("claude (Claude token (claude setup-token))")).toBeTruthy();
    expect(row.querySelector(".sev-should_fix")).not.toBeNull();
  });

  it("builds a token field no browser offers to save as a password", () => {
    renderPage(<ContributorsPage data={contributors()} waiting={undefined} />);
    const input = field();
    expect(input.type).toBe("text");
    expect(input.className).toBe("masked");
    expect(input.required).toBe(true);
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
    expect(input.getAttribute("data-1p-ignore")).toBe("true");
    expect(input.hasAttribute("name")).toBe(false);
    expect(input.hasAttribute("id")).toBe(false);
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("keeps the paste until the warning is confirmed, and empties the field once it's sent", async () => {
    const sent = stubApi({ [STORE]: { body: { storedAt: "2026-12-01T00:00:00Z" } } });
    renderPage(<ContributorsPage data={contributors()} waiting={undefined} />);
    fireEvent.change(field(), { target: { value: "sk-ant-oat01-test" } });
    fireEvent.submit(field().closest("form") as HTMLFormElement);
    expect(screen.getByText("Confirm that you've read the warning first.")).toBeTruthy();
    expect(field().value).toBe("sk-ant-oat01-test");
    expect(sent).toEqual([]);
    // Only in the field: never copied into its value attribute.
    expect(field().getAttribute("value")).toBeNull();
    fireEvent.click(confirmBox());
    fireEvent.submit(field().closest("form") as HTMLFormElement);
    expect(field().value).toBe("");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: "POST",
      path: "/api/me/credentials/claude/accounts/1",
      body: { token: "sk-ant-oat01-test", auth: "oauth-token", confirm: true },
    });
  });

  it("puts a refused paste back to fix, with the API's reason", async () => {
    stubApi({
      [STORE]: { status: 400, body: { error: "not-a-credential", reason: "Too short." } },
    });
    renderPage(<ContributorsPage data={contributors()} waiting={undefined} />);
    fireEvent.change(field(), { target: { value: "sk-ant-oat01-short" } });
    fireEvent.click(confirmBox());
    fireEvent.submit(field().closest("form") as HTMLFormElement);
    expect(await screen.findByText("Too short.")).toBeTruthy();
    expect(field().value).toBe("sk-ant-oat01-short");
  });

  it("starts a new, empty field for another kind of credential, and unticks the warning", () => {
    renderPage(<ContributorsPage data={contributors()} waiting={undefined} />);
    fireEvent.change(field(), { target: { value: "sk-ant-oat01-test" } });
    fireEvent.click(confirmBox());
    fireEvent.change(screen.getByRole("combobox", { name: "Kind of credential" }), {
      target: { value: "api-key" },
    });
    const key = screen.getByRole("textbox", { name: "API key" }) as HTMLInputElement;
    expect(key.value).toBe("");
    expect(confirmBox().checked).toBe(false);
    expect(screen.getByText("Key warning.")).toBeTruthy();
  });

  it("confirms a removal with the deployment's recovery window", async () => {
    const sent = stubApi({ "POST /api/me/credentials/claude/remove": { body: {} } });
    const confirm = vi.fn((_text: string) => false);
    vi.stubGlobal("confirm", confirm);
    renderPage(<ContributorsPage data={contributors({ recoveryDays: 14 })} waiting={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(confirm).toHaveBeenCalledWith(
      removeConfirmText(14, {
        name: "your claude credential",
        harness: "claude-code",
        auth: "oauth-token",
      }),
    );
    // Cancelled: nothing sent.
    expect(sent).toEqual([]);
  });

  it("points to the CLI under docker compose, and asks an old session to sign in again", () => {
    renderPage(
      <ContributorsPage
        data={contributors({ manage: "cli", canChange: false })}
        waiting={undefined}
      />,
    );
    expect(screen.getByText(CLAUDE.removeCommand)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    cleanup();
    renderPage(<ContributorsPage data={contributors({ canChange: false })} waiting={undefined} />);
    expect(screen.getByText(/Sign out and in again to add or change your credential/)).toBeTruthy();
  });

  it("offers to remove a credential for a provider no longer configured", async () => {
    const sent = stubApi({ "POST /api/me/credentials/old/accounts/1/remove": { body: {} } });
    vi.stubGlobal("confirm", () => true);
    const controls = fakeControls();
    renderPage(
      <ContributorsPage
        data={contributors({
          providers: [],
          orphaned: [
            { providerId: "old", account: 1, removeCommand: "pnpm lgtmoose auth remove --id old" },
          ],
        })}
        waiting={undefined}
      />,
      controls,
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(controls.reloads).toBe(1));
    expect(sent[0]?.path).toBe("/api/me/credentials/old/accounts/1/remove");
    // Its own reload, on the same page: the message is shown.
    expect(controls.notices).toEqual([
      "LGTMoose no longer uses your token. If it may have leaked, revoke it where it was issued too.",
    ]);
  });

  it("shows owners the pull requests waiting on credentials", () => {
    renderPage(
      <ContributorsPage
        data={contributors({ scope: "owner", ownerOrgs: ["acme"] })}
        waiting={{
          scope: "owner",
          available: true,
          pulls: [{ repo: "acme/api", number: 9, author: "bob", since: "2026-11-01T00:00:00Z" }],
        }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Waiting on credentials" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "acme/api#9" }).getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/9",
    );
  });

  it("says that the waiting list couldn't be loaded, not that there are none (NIC-2558)", () => {
    renderPage(
      <ContributorsPage
        data={contributors({ scope: "owner", ownerOrgs: ["acme"] })}
        waiting={undefined}
        waitingError="The dashboard API answered 500."
      />,
    );
    expect(screen.getByRole("heading", { name: "Waiting on credentials" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("The dashboard API answered 500.");
    expect(screen.queryByText("None")).toBeNull();
  });
});
