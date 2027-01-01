// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeConfirmText, when } from "../format.js";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type {
  ContributorRow,
  Contributors,
  CredentialStatus,
  OwnAccount,
  ProviderForms,
  Waiting,
} from "../types.js";
import { ContributorsPage } from "./contributors.js";
import { needAttention } from "./credential-status.js";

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
  /** What your card for a provider says about how reviews use it. */
  const facts = () =>
    [...document.querySelectorAll(".credential__use div")].map((fact) =>
      [...fact.children].map((part) => part.textContent?.trim()),
    );

  it("says how your reviews use your credential, and who pays for them (NIC-1499)", () => {
    const data = contributors();
    const [row] = data.rows;
    const [credential] = row!.credentials;
    const mine = (more: CredentialStatus) => ({
      ...data,
      rows: [{ ...row!, userId: 7, credentials: [more] }],
    });
    const { unmount } = renderPage(
      <ContributorsPage
        data={mine({
          ...credential!,
          payer: { key: "plan", label: "person's plan" },
          lastUsedAt: "2026-11-02T00:00:00Z",
          lastUse: { outcome: "limit", reason: "rate_limit", fellBackTo: "bedrock" },
          coolingDownUntil: "2026-11-03T00:00:00Z",
          coolingDownReason: "rate_limit",
        })}
        waiting={undefined}
      />,
    );
    expect(facts()).toEqual([
      ["Reviews run on", "Own credential"],
      ["Kind", "Claude token (claude setup-token)"],
      ["Paid by", "Person's plan"],
      ["Last used", when("2026-11-02T00:00:00Z")],
      ["Last use", "Hit a rate limit, fell back to bedrock"],
      ["Cooling down", `Until ${when("2026-11-03T00:00:00Z")} (rate limit)`],
    ]);
    unmount();
    renderPage(
      <ContributorsPage
        data={mine({ providerId: "claude", token: "none", runsOn: "shared" })}
        waiting={undefined}
      />,
    );
    expect(facts()).toEqual([["Reviews run on", "None stored"]]);
  });

  it("says when people's credentials aren't set up", () => {
    renderPage(<ContributorsPage data={contributors({ available: false })} waiting={undefined} />);
    expect(
      screen.getByText("People's own credentials aren't set up in this deployment."),
    ).toBeTruthy();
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

  describe("for an owner", () => {
    const pull = (number: number, author: string) => ({
      repo: "acme/api",
      number,
      author,
      since: "2026-11-01T00:00:00Z",
    });
    const waitingOn = (...pulls: Waiting["pulls"]): Waiting => ({
      scope: "owner",
      available: true,
      pulls,
    });
    const person = (login: string, credential: Partial<CredentialStatus> = {}): ContributorRow => ({
      login,
      you: false,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [{ providerId: "claude", token: "stored", runsOn: "own", ...credential }],
    });
    const owners = (...others: ContributorRow[]) =>
      contributors({
        scope: "owner",
        ownerOrgs: ["acme"],
        rows: [...contributors().rows, ...others],
      });
    /** The people in the team's table, in order. */
    const people = () =>
      [...document.querySelectorAll(".list tbody tr")].map(
        (row) => row.querySelector("td")?.textContent,
      );

    beforeEach(() => window.history.replaceState(null, "", "/contributors?view=team"));
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("shows their own first, and one line when pull requests wait on someone else's", () => {
      const show = (waiting: Waiting | undefined, error?: string) => {
        cleanup();
        renderPage(
          <ContributorsPage
            data={owners(person("bob"))}
            waiting={waiting}
            {...(error === undefined ? {} : { waitingError: error })}
          />,
        );
        const link = screen.queryByRole("link", { name: /^See/ });
        return [link?.closest("p")?.textContent, link?.getAttribute("href")];
      };
      const team = "/contributors?view=team";
      expect(show(waitingOn())).toEqual([undefined, undefined]);
      // Their own isn't someone else's.
      expect(show(waitingOn(pull(1, "Ada")))).toEqual([undefined, undefined]);
      const yours = screen.getByText(/until you store credentials/);
      expect(yours.textContent).toBe(
        "Your pull request acme/api#1 waits until you store credentials.",
      );
      expect(screen.getByRole("link", { name: "acme/api#1" }).getAttribute("href")).toBe(
        "https://github.com/acme/api/pull/1",
      );
      show(waitingOn(pull(1, "ada"), pull(4, "ada")));
      expect(screen.getByText(/until you store credentials/).textContent).toBe(
        "Your pull requests acme/api#1, acme/api#4 wait until you store credentials.",
      );
      expect(show(waitingOn(pull(1, "ada"), pull(2, "cy")))).toEqual([
        "1 pull request waits until its author stores credentials. See who to ask",
        team,
      ]);
      expect(show(waitingOn(pull(2, "cy"), pull(3, "bob")))).toEqual([
        "2 pull requests wait until their authors store credentials. See who to ask",
        team,
      ]);
      expect(show(undefined, "No answer.")).toEqual([
        "Couldn't check whether pull requests wait on credentials. See why",
        team,
      ]);
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your credentials");
      expect(field()).toBeTruthy();
      // Nobody else's status here.
      expect(screen.queryByText("bob")).toBeNull();
    });

    it("lists the team's status, without theirs or a form, flagging an expiry soon", () => {
      const soon = person("bob", { expiry: "soon", expiresAt: "2026-12-20T00:00:00Z" });
      renderPage(
        <ContributorsPage
          view="team"
          data={owners(soon)}
          waiting={waitingOn(pull(9, "cy"), pull(8, "ada"))}
        />,
      );
      expect(people()).toEqual(["bob"]);
      const row = screen.getByText("bob").closest("tr") as HTMLElement;
      expect(row.querySelector(".sev-should_fix")?.textContent).toContain("expires soon");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.getByRole("heading", { name: "Waiting on credentials" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "acme/api#9" }).getAttribute("href")).toBe(
        "https://github.com/acme/api/pull/9",
      );
      // Their own is on the first tab.
      expect(screen.queryByText("acme/api#8")).toBeNull();
    });

    it("finds who needs attention and a person by name, from the address too", () => {
      const data = owners(
        person("zoe"),
        person("bob", { expiry: "expired" }),
        person("abe"),
        person("Cy", { token: "none", runsOn: "shared" }),
        person("dee", { lastUse: { outcome: "refused" } }),
        person("eve", { lastUse: { outcome: "limit" } }),
      );
      const waiting = waitingOn(pull(1, "cy"), pull(2, "fay"), pull(3, "ada"));
      // The count on the tab: with fay, who isn't in the table yet, and without you.
      expect([...needAttention(data, waiting)].toSorted()).toEqual(["bob", "cy", "dee", "fay"]);
      window.history.replaceState(null, "", "/contributors?view=team&status=attention");
      renderPage(<ContributorsPage view="team" data={data} waiting={waiting} />);
      expect(people()).toEqual(["bob", "Cy", "dee"]);
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      // The same ones first, until it's sorted.
      expect(people()).toEqual(["bob", "Cy", "dee", "abe", "eve", "zoe"]);
      expect(screen.getByRole("status").textContent).toBe("6 rows, needs attention first");
      const byPerson = screen.getByRole("button", { name: "Person" });
      fireEvent.click(byPerson);
      expect(people()).toEqual(["abe", "bob", "Cy", "dee", "eve", "zoe"]);
      expect(window.location.search).toBe("?view=team&sort=person");
      const search = screen.getByRole("searchbox", { name: "Search people" });
      fireEvent.change(search, { target: { value: "E" } });
      expect(people()).toEqual(["abe", "dee", "eve", "zoe"]);
      fireEvent.blur(search);
      expect(window.location.search).toBe("?view=team&sort=person&q=E");
      // The list is of people, not of one repository's rows.
      expect(screen.queryByRole("combobox", { name: "Repository" })).toBeNull();
    });

    it("says that the waiting list couldn't be loaded, not that there are none (NIC-2558)", () => {
      renderPage(
        <ContributorsPage
          view="team"
          data={owners(person("bob"))}
          waiting={undefined}
          waitingError="The dashboard API answered 500."
        />,
      );
      expect(screen.getByRole("heading", { name: "Waiting on credentials" })).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toBe("The dashboard API answered 500.");
      expect(screen.queryByText("None")).toBeNull();
    });
  });

  it("shows anyone else their own credentials at the team's address", () => {
    renderPage(<ContributorsPage view="team" data={contributors()} waiting={undefined} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your credentials");
    expect(field()).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
