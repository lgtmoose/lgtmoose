// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type {
  ContributorRow,
  Contributors,
  OwnAccount,
  OwnAccounts,
  ProviderForms,
} from "../types.js";
import { when } from "../format.js";
import { ContributorsPage, loadContributors } from "./contributors.js";

/** Your several accounts for one provider (NIC-2618). Names and tokens are made up. */

const CLAUDE: ProviderForms = {
  providerId: "claude",
  harness: "claude-code",
  authMethods: ["oauth-token"],
  forms: [{ auth: "oauth-token", warning: "Token warning." }],
  cli: [],
  removeCommand: "pnpm lgtmoose auth remove --mine --id claude",
};
const PATH = "/api/me/credentials/claude/accounts";
const CONTRIBUTORS = "GET /api/contributors";

const account = (number: number, over: Partial<OwnAccount> = {}): OwnAccount => ({
  account: number,
  label: `Account ${number}`,
  auth: "oauth-token",
  storedAt: "2026-11-01T00:00:00Z",
  state: "ready",
  ...over,
});
const WORK = account(1, { label: "Work" });
const PERSONAL = account(2, { label: "Personal" });

function page(
  accounts: OwnAccount[] | undefined,
  own: Partial<OwnAccounts> = {},
  over: Partial<Contributors> = {},
): Contributors {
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
    own:
      accounts === undefined
        ? []
        : [{ providerId: "claude", accounts, canAdd: true, removed: 0, ...own }],
    rows: [],
    ...over,
  };
}

/** Shows `data`, with a reload that loads the page again, as the router does. */
function show(data: Contributors) {
  const controls = fakeControls();
  const { reload, renders } = controls;
  const view = renderPage(<ContributorsPage key={0} data={data} waiting={undefined} />, {
    ...controls,
    renders,
    async reload() {
      await reload();
      const loaded = await loadContributors();
      view.unmount();
      renderPage(<ContributorsPage {...loaded} />, controls);
    },
  });
  return controls;
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const labels = () =>
  screen.getAllByRole("listitem").map((item) => item.querySelector("strong")?.textContent);

function fill(token = "sk-ant-oat01-test"): void {
  const field = screen.getByRole("textbox", { name: "Claude token from claude setup-token" });
  fireEvent.change(field, { target: { value: token } });
  fireEvent.click(screen.getByRole("checkbox"));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("with none or one", () => {
  it("adds the first, never replacing one that another tab stored meanwhile", async () => {
    const sent = stubApi({
      [`POST ${PATH}`]: {},
      [CONTRIBUTORS]: { body: page([account(1), account(2)]) },
    });
    show(page([]));
    expect(screen.queryByText(/order|Add an account/)).toBeNull();
    fill();
    fireEvent.click(button("Store token"));
    expect(await screen.findByText("Your token is stored.")).toBeTruthy();
    expect(sent[0]).toMatchObject({ path: PATH });
    expect(labels()).toEqual(["Account 1", "Account 2"]);
  });

  it("stays as it was with one: no names or order, and a way to add another", () => {
    show(page([account(1)]));
    expect(
      screen.getByRole("heading", { name: "Your claude credential (claude-code)" }),
    ).toBeTruthy();
    expect(button("Replace token")).toBeTruthy();
    expect(button("Remove")).toBeTruthy();
    expect(screen.queryByText(/Account 1|in order|Ready/)).toBeNull();
    fireEvent.click(button("Add an account"));
    // In place of the other form, so only one can be filled in.
    expect(screen.queryByRole("button", { name: "Replace token" })).toBeNull();
    expect(screen.getByText(/Every account must be your own/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Add an account" }));
    fireEvent.click(button("Cancel"));
    expect(document.activeElement).toBe(button("Add an account"));
  });

  it("says when a wait it shows is from", () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    show(page([account(1, { state: "resting", restingUntil: until })]));
    expect(screen.getByText(/^Resting until /)).toBeTruthy();
    expect(screen.getByText(/That's as of your last finished review\.$/)).toBeTruthy();
    cleanup();
    // An expiry isn't from a review.
    show(page([account(1, { state: "resting", restingUntil: until, expiry: "expired" })]));
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.queryByText(/last finished review/)).toBeNull();
  });

  it("replaces the one it shows by its number, whichever that is", async () => {
    const sent = stubApi({ [`POST ${PATH}/3`]: {}, [CONTRIBUTORS]: { body: page([account(3)]) } });
    show(page([account(3)]));
    fill();
    fireEvent.click(button("Replace token"));
    await screen.findByText("Your token is stored.");
    expect(sent[0]?.path).toBe(`${PATH}/3`);
  });

  it("claims nothing when it couldn't check, and offers to check again", async () => {
    stubApi({ [CONTRIBUTORS]: { body: page([]) } });
    show(page(undefined));
    expect(screen.getByText(/couldn't check what you have stored/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(button("Check again"));
    expect(await screen.findByText("You haven't stored one for this provider.")).toBeTruthy();
  });

  it("gives the CLI's commands for a kind the form doesn't take", () => {
    const command = "pnpm lgtmoose auth codex --mine --id claude";
    const codex = { ...CLAUDE, forms: [], cli: [{ auth: "chatgpt-login", command }] };
    show(page([account(1)], {}, { providers: [codex] }));
    fireEvent.click(button("Add an account"));
    expect(screen.getByText(`${command} --account <name>`)).toBeTruthy();
    cleanup();
    show(page([WORK, PERSONAL], {}, { providers: [codex] }));
    fireEvent.click(button("Replace Personal"));
    expect(screen.getByText(`${command} --account 'Account 2'`)).toBeTruthy();
  });
});

describe("with several", () => {
  it("says until when they rest once: on each, or above when none is listed", () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    const rests = { state: "resting", restingUntil: until, restingReason: "rate_limit" } as const;
    const row: ContributorRow = {
      login: "ada",
      userId: 7,
      you: true,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [
        {
          providerId: "claude",
          token: "stored",
          runsOn: "own",
          accounts: 2,
          coolingDownUntil: until,
          coolingDownReason: "rate_limit",
        },
      ],
    };
    show(
      page(
        [
          { ...WORK, ...rests },
          { ...PERSONAL, ...rests },
        ],
        {},
        { rows: [row] },
      ),
    );
    expect(screen.getAllByText(/^Resting until /)).toHaveLength(2);
    expect(screen.getByText("Reviews run on")).toBeTruthy();
    expect(screen.queryByText("Cooling down")).toBeNull();
    cleanup();
    // What's stored couldn't be checked, so there's no list.
    show(page(undefined, {}, { rows: [row] }));
    expect(screen.getByText("Cooling down").nextElementSibling?.textContent).toBe(
      `Until ${when(until)} (rate limit)`,
    );
  });

  it("lists them in order, saying which is resting and until when", () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    show(
      page([
        { ...WORK, state: "resting", restingUntil: until, restingReason: "plan_limit" },
        PERSONAL,
      ]),
    );
    expect(
      screen.getByRole("heading", { name: "Your claude accounts (claude-code)" }),
    ).toBeTruthy();
    const [work, personal] = screen.getAllByRole("listitem");
    expect(within(work!).getByText(/^Resting until /)).toBeTruthy();
    expect(within(work!).getByText(/end the wait/)).toBeTruthy();
    expect(within(personal!).getByText("Ready")).toBeTruthy();
    // The ends of the list have nowhere to go.
    expect([button("Move Work up").disabled, button("Move Work down").disabled]).toEqual([
      true,
      false,
    ]);
    expect(button("Move Personal down").disabled).toBe(true);
  });

  it("moves one, says so, and goes back to a button that still works", async () => {
    const third = account(3);
    const sent = stubApi({
      [`POST ${PATH}/order`]: { body: { ordered: true } },
      [CONTRIBUTORS]: { body: page([PERSONAL, WORK, third]) },
    });
    show(page([WORK, PERSONAL, third]));
    fireEvent.click(button("Move Personal up"));
    expect(await screen.findByText("Personal is now number 1 of 3.")).toBeTruthy();
    expect(sent[0]?.body).toEqual({ order: [2, 1, 3] });
    expect(labels()).toEqual(["Personal", "Work", "Account 3"]);
    // It's first now, so up is off.
    expect(document.activeElement).toBe(button("Move Personal down"));
  });

  it("sends one change for a double click, and holds every button while it's out", async () => {
    let answer: () => void = () => undefined;
    const fetched = vi.fn((path: string) =>
      path === "/api/contributors"
        ? Promise.resolve(Response.json(page([PERSONAL, WORK])))
        : new Promise<Response>(
            (resolve) => (answer = () => resolve(Response.json({ ordered: true }))),
          ),
    );
    vi.stubGlobal("fetch", fetched);
    show(page([WORK, PERSONAL]));
    const down = button("Move Work down");
    fireEvent.click(down);
    fireEvent.click(down);
    expect(fetched).toHaveBeenCalledTimes(1);
    for (const one of screen.getAllByRole("button")) {
      expect([one.textContent, (one as HTMLButtonElement).disabled]).toEqual([
        one.textContent,
        true,
      ]);
    }
    answer();
    await waitFor(() => expect(labels()).toEqual(["Personal", "Work"]));
  });

  it("renames one, and keeps a refused name to fix", async () => {
    let refuse = true;
    const sent = stubApi({
      [`POST ${PATH}/2/name`]: () =>
        refuse
          ? { status: 400, body: { error: "account-name-taken", reason: "You already have it." } }
          : {},
      [CONTRIBUTORS]: { body: page([WORK, { ...PERSONAL, label: "Side" }]) },
    });
    show(page([WORK, PERSONAL]));
    fireEvent.click(button("Rename Personal"));
    const name = screen.getByRole("textbox", { name: /New name for Personal/ }) as HTMLInputElement;
    expect(document.activeElement).toBe(name);
    fireEvent.change(name, { target: { value: "work" } });
    button("Save name").focus();
    fireEvent.click(button("Save name"));
    expect(await screen.findByText("You already have it.")).toBeTruthy();
    expect(name.value).toBe("work");
    // Back on the field: it was off while the change was out.
    await waitFor(() => expect(document.activeElement).toBe(name));
    refuse = false;
    fireEvent.change(name, { target: { value: " Side " } });
    fireEvent.click(button("Save name"));
    expect(await screen.findByText("Renamed to Side.")).toBeTruthy();
    expect(sent.at(-2)?.body).toEqual({ name: "Side" });
    expect(document.activeElement).toBe(button("Rename Side"));
  });

  it("adds one with a name, and keeps what's typed when it's refused", async () => {
    let status = 400;
    let refusal: Record<string, unknown> = { reason: "Too short." };
    const sent = stubApi({
      [`POST ${PATH}`]: () => ({ status, body: status === 400 ? refusal : {} }),
      [CONTRIBUTORS]: { body: page([WORK, PERSONAL, account(3, { label: "Third" })]) },
    });
    show(page([WORK, PERSONAL]));
    fireEvent.click(button("Add an account"));
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), {
      target: { value: "Third" },
    });
    fill();
    fireEvent.click(button("Add account"));
    expect(await screen.findByText("Too short.")).toBeTruthy();
    const field = screen.getByDisplayValue("sk-ant-oat01-test");
    await waitFor(() => expect(document.activeElement).toBe(field));
    // On the name when that's what was refused.
    refusal = { error: "account-name-taken", reason: "You already have it." };
    fireEvent.click(button("Add account"));
    expect(await screen.findByText("You already have it.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: /^Name/ })),
    );
    expect(screen.getByDisplayValue("sk-ant-oat01-test")).toBeTruthy();
    status = 200;
    fireEvent.click(button("Add account"));
    expect(await screen.findByText("Account added. Your token is stored.")).toBeTruthy();
    expect(sent.at(-2)?.body).toEqual({
      token: "sk-ant-oat01-test",
      auth: "oauth-token",
      confirm: true,
      name: "Third",
    });
    expect(labels()).toEqual(["Work", "Personal", "Third"]);
  });

  it("removes the one named, saying it counts until it's deleted", async () => {
    const sent = stubApi({
      [`POST ${PATH}/1/remove`]: { body: { status: "removed", scheduled: false } },
      [CONTRIBUTORS]: { body: page([PERSONAL], { removed: 1 }) },
    });
    const confirm = vi.fn((_text: string) => true);
    vi.stubGlobal("confirm", confirm);
    show(page([WORK, PERSONAL]));
    fireEvent.click(button("Remove Work"));
    expect(confirm.mock.calls[0]?.[0]).toMatch(
      /^Remove your claude account "Work"\?.+still counts toward/,
    );
    // With what finishes it, by number: its name went with it.
    expect(
      await screen.findByText(/^Work: LGTMoose no longer uses.+--id claude --account 'Account 1'/),
    ).toBeTruthy();
    expect(sent[0]?.path).toBe(`${PATH}/1/remove`);
  });

  it.each([
    ["a refusal", () => ({ status: 409, body: { reason: "That account isn't stored any more." } })],
    [
      "no answer",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("ends with what's stored after %s", async (_what, reply) => {
    stubApi({ [`POST ${PATH}/order`]: reply, [CONTRIBUTORS]: { body: page([PERSONAL]) } });
    const controls = show(page([WORK, PERSONAL]));
    fireEvent.click(button("Move Work down"));
    const status = await screen.findByText(/This shows what's stored now\.$/);
    expect(document.activeElement).toBe(status);
    // Only the one that's left.
    expect(button("Replace token")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(controls.reloads).toBe(1);
  });

  it("doesn't call a move or a rename that failed a token that wasn't saved", async () => {
    const failed = { status: 502, body: { error: "store-failed" } };
    stubApi({
      [`POST ${PATH}/order`]: failed,
      [CONTRIBUTORS]: { body: page([WORK, PERSONAL]) },
    });
    show(page([WORK, PERSONAL]));
    fireEvent.click(button("Move Work down"));
    expect(
      await screen.findByText(
        "The change couldn't be made just now. Try again in a moment. This shows what's stored now.",
      ),
    ).toBeTruthy();
  });

  it("says why there's no adding when it's full, and leaves the rest working", () => {
    show(page([WORK, PERSONAL], { canAdd: false, removed: 3, freeAt: "2027-01-03T10:00:00Z" }));
    expect(screen.queryByRole("button", { name: "Add an account" })).toBeNull();
    expect(screen.getByText(/3 you removed still count until deleted/)).toBeTruthy();
    expect(button("Replace Work").disabled).toBe(false);
  });
});

it("says a removed credential's provider is gone when its card is too", async () => {
  const orphan = {
    providerId: "old",
    account: 1,
    removeCommand: "pnpm lgtmoose auth remove --mine --id old",
  };
  stubApi({
    "POST /api/me/credentials/old/accounts/1/remove": { body: { status: "missing" } },
    [CONTRIBUTORS]: { body: page([]) },
  });
  vi.stubGlobal("confirm", () => true);
  const controls = show(page([], {}, { orphaned: [orphan] }));
  fireEvent.click(button("Remove"));
  await waitFor(() => expect(controls.notices).toEqual(["You had no token stored."]));
});

it("tells an owner how many accounts someone has", () => {
  const credential = {
    providerId: "claude",
    token: "stored" as const,
    runsOn: "own" as const,
    accounts: 2,
  };
  const row = {
    login: "grace",
    you: false,
    bot: false,
    token: "stored" as const,
    runsOn: "own" as const,
    credentials: [credential],
  };
  renderPage(
    <ContributorsPage
      view="team"
      data={page([], {}, { scope: "owner", ownerOrgs: ["acme"], rows: [row] })}
      waiting={undefined}
    />,
  );
  expect(screen.getByText("claude, 2 accounts")).toBeTruthy();
});
