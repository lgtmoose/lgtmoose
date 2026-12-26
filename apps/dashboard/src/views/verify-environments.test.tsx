// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPage, stubApi } from "../testing.js";
import type { VerifyEnvironmentsView } from "../types.js";
import { SettingsPage } from "./settings.js";
import { loadVerifyEnvironments, VerifyEnvironmentsSection } from "./verify-environments.js";

const LIST = "GET /api/verify/environments?repo=acme%2Fweb";
const ITEM = "/api/verify/environments/acme/web/staging";

const LISTED: VerifyEnvironmentsView = {
  repo: "acme/web",
  environments: [
    {
      environment: "staging",
      names: ["API_URL", "VERIFY_LOGIN_EMAIL"],
      count: 3,
      lastChanged: "2026-12-01T10:00:00Z",
    },
  ],
};

function section(view: VerifyEnvironmentsView | undefined = LISTED): void {
  renderPage(
    <VerifyEnvironmentsSection repos={["acme/web"]} {...(view === undefined ? {} : { view })} />,
  );
}

function form(): HTMLElement {
  return screen.getByRole("form", { name: "Save a verify environment" });
}

function type(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("verify environments", () => {
  it("lists each environment with its variables' names only", () => {
    section();
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(2);
    const cells = within(rows[1] as HTMLElement).getAllByRole("cell");
    expect(cells[0]?.textContent).toBe("staging");
    expect(
      Array.from(cells[1]?.querySelectorAll("code") ?? []).map((code) => code.textContent),
    ).toEqual(["API_URL", "VERIFY_LOGIN_EMAIL"]);
    // The tag couldn't hold every name.
    expect(cells[1]?.textContent).toContain("and 1 more");
    expect(within(table).getByRole("button", { name: "Remove staging" })).toBeTruthy();
  });

  it("offers the verify.repos the API lists, reviewed or not, and loads the first one's", async () => {
    const sent = stubApi({
      "GET /api/verify/environments": { body: { repos: ["acme/web", "acme/new"] } },
      "GET /api/verify/environments?repo=acme%2Fnew": {
        body: { repo: "acme/new", environments: [] },
      },
    });
    const data = await loadVerifyEnvironments(["Acme"]);
    expect(data).toEqual({
      repos: ["acme/new", "acme/web"],
      view: { repo: "acme/new", environments: [] },
    });
    expect(sent.map((request) => request.path)).toEqual([
      "/api/verify/environments",
      "/api/verify/environments?repo=acme%2Fnew",
    ]);
    renderPage(<VerifyEnvironmentsSection {...data} />);
    const options = [...document.querySelectorAll("#verify-env-repos option")];
    expect(options.map((option) => option.getAttribute("value"))).toEqual(["acme/new", "acme/web"]);
  });

  it.each([
    ["an older API refuses to list", { status: 400, body: { error: "Name the repository" } }],
    ["the API lists none", { body: { repos: [] } }],
  ])("offers the reviewed repositories in orgs the person owns when %s", async (_, answer) => {
    const sent = stubApi({
      "GET /api/verify/environments": answer,
      "GET /api/repos": {
        body: {
          repos: [
            { repo: "other/app", openFindings: 0, blocking: 0 },
            { repo: "acme/web", openFindings: 0, blocking: 0 },
            { repo: "acme/api", openFindings: 0, blocking: 0 },
          ],
        },
      },
      "GET /api/verify/environments?repo=acme%2Fapi": {
        body: { repo: "acme/api", environments: [] },
      },
    });
    expect(await loadVerifyEnvironments(["Acme"])).toEqual({
      repos: ["acme/api", "acme/web"],
      view: { repo: "acme/api", environments: [] },
    });
    expect(sent.map((request) => request.path)).toEqual([
      "/api/verify/environments",
      "/api/repos",
      "/api/verify/environments?repo=acme%2Fapi",
    ]);
  });

  it.each([
    ["the verify.repos", { status: 500 }, { body: { repos: [] } }],
    ["the reviewed ones", { body: { repos: [] } }, { status: 500 }],
  ])(
    "says that the repositories couldn't be loaded when %s fail to list and there are none to offer (NIC-2558)",
    async (_, listed, reviewed) => {
      stubApi({ "GET /api/verify/environments": listed, "GET /api/repos": reviewed });
      renderPage(<VerifyEnvironmentsSection {...await loadVerifyEnvironments(["acme"])} />);
      expect(screen.getByRole("alert").textContent).toBe(
        "The repositories couldn't be loaded: The dashboard API answered 500.",
      );
      // One can still be typed in.
      expect(screen.getByText(/Choose a repository as owner\/repo/)).toBeTruthy();
    },
  );

  it("says nothing failed when the API refuses to list, as an older one does, and there are none", async () => {
    stubApi({
      "GET /api/verify/environments": { status: 400, body: { error: "Name the repository" } },
      "GET /api/repos": { body: { repos: [] } },
    });
    renderPage(<VerifyEnvironmentsSection {...await loadVerifyEnvironments(["acme"])} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends the values once, then empties every field", async () => {
    const sent = stubApi({
      [`PUT ${ITEM}`]: {
        body: {
          repo: "acme/web",
          environment: "staging",
          outcome: "restored",
          names: ["API_URL", "VERIFY_LOGIN_PASSWORD"],
        },
      },
    });
    section({ repo: "acme/web", environments: [] });
    // Values are password fields the browser won't fill in.
    const value = screen.getByLabelText("Variable 1 value") as HTMLInputElement;
    expect(value.type).toBe("password");
    expect(value.getAttribute("autocomplete")).toBe("new-password");
    expect(value.getAttribute("data-1p-ignore")).toBe("true");
    expect(value.getAttribute("data-lpignore")).toBe("true");

    type("Environment", "staging");
    type("Variable 1 name", "API_URL");
    type("Variable 1 value", "https://staging.example.test");
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    expect((screen.getByLabelText("Variable 2 value") as HTMLInputElement).type).toBe("password");
    type("Variable 2 name", "VERIFY_LOGIN_PASSWORD");
    type("Variable 2 value", "s3cret-test-pass");
    fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));

    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "Saved staging in acme/web: restored from its removal.",
    );
    expect(sent).toEqual([
      {
        method: "PUT",
        path: ITEM,
        body: {
          variables: {
            API_URL: "https://staging.example.test",
            VERIFY_LOGIN_PASSWORD: "s3cret-test-pass",
          },
        },
      },
    ]);
    // One empty row again; nothing typed is left in the form.
    expect(screen.queryByLabelText("Variable 2 value")).toBeNull();
    expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Variable 1 name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Environment") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("s3cret-test-pass");
    // The list shows the names the API gave back.
    const codes = Array.from(screen.getByRole("table").querySelectorAll("code"));
    expect(codes.map((code) => code.textContent)).toEqual([
      "staging",
      "API_URL",
      "VERIFY_LOGIN_PASSWORD",
    ]);
  });

  it("sends a pasted .env file as it is, and empties it once saved", async () => {
    const sent = stubApi({
      [`PUT ${ITEM}`]: { body: { outcome: "created", names: ["A"] } },
    });
    section({ repo: "acme/web", environments: [] });
    type("Environment", "staging");
    fireEvent.click(screen.getByLabelText("Paste a .env file"));
    const dotenv = screen.getByLabelText(".env file");
    for (const [name, value] of [
      ["autocomplete", "off"],
      ["autocapitalize", "off"],
      ["autocorrect", "off"],
      ["spellcheck", "false"],
      ["data-1p-ignore", "true"],
      ["data-lpignore", "true"],
      ["data-form-type", "other"],
    ]) {
      expect(dotenv.getAttribute(name as string)).toBe(value);
    }
    type(".env file", "A=one\n");
    fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
    await screen.findByRole("status");
    expect(sent[0]?.body).toEqual({ dotenv: "A=one\n" });
    expect((screen.getByLabelText(".env file") as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps what was typed and shows the API's refusal when a save is refused", async () => {
    stubApi({
      [`PUT ${ITEM}`]: {
        status: 400,
        body: { error: "A variable's name is letters, digits and underscores. Nothing stored." },
      },
    });
    section({ repo: "acme/web", environments: [] });
    type("Environment", "staging");
    type("Variable 1 name", "1BAD");
    type("Variable 1 value", "kept");
    fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A variable's name is letters, digits and underscores. Nothing stored.",
    );
    expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).value).toBe("kept");
  });

  it("checks the environment's name before sending anything", () => {
    const sent = stubApi({});
    section({ repo: "acme/web", environments: [] });
    type("Environment", "Staging");
    type("Variable 1 name", "A");
    type("Variable 1 value", "one");
    fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
    expect(screen.getByRole("alert").textContent).toContain("lowercase letters");
    expect(sent).toEqual([]);
  });

  it("asks before replacing an environment that exists", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const sent = stubApi({});
    section();
    type("Environment", "staging");
    type("Variable 1 name", "A");
    type("Variable 1 value", "one");
    fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Replace staging in acme/web?"));
    expect(sent).toEqual([]);
  });

  it("confirms a removal first, then says how to restore it", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    const sent = stubApi({
      [`DELETE ${ITEM}`]: {
        body: { repo: "acme/web", environment: "staging", status: "scheduled", recoveryDays: 7 },
      },
    });
    section();
    fireEvent.click(screen.getByRole("button", { name: "Remove staging" }));
    expect(confirm.mock.calls[0]?.[0]).toBe(
      "Remove staging from acme/web? Verify runs can't use it after this. Saving an environment named staging within 7 days restores it, with the values entered then.",
    );
    expect(sent).toEqual([]);

    confirm.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove staging" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "Removed staging from acme/web. It's deleted after 7 days; saving staging again before then restores it, with the values you enter.",
    );
    expect(sent).toEqual([{ method: "DELETE", path: ITEM, body: undefined }]);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("acme/web has no verify environments yet.")).toBeTruthy();
  });

  it.each([
    [
      "verify runs off for the repository",
      403,
      "acme/web isn't in this deployment's verify.repos in lgtmoose.config.ts, so it has no verify environments to manage",
    ],
    ["not an owner", 403, "only an owner of acme may manage acme/web's verify environments"],
    ["multi-tenant", 404, "verify environments can't be managed on a multi-tenant deployment"],
    [
      "docker compose",
      404,
      "this dashboard can't manage verify environments: under docker compose, use `lgtmoose verify env set <owner/repo> <env> --secrets-dir deploy/compose/secrets/verify`",
    ],
  ])("shows the API's message and no form: %s", async (_case, status, error) => {
    stubApi({ [LIST]: { status, body: { error } } });
    section(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect((await screen.findByRole("alert")).textContent).toBe(error);
    expect(screen.queryByRole("form", { name: "Save a verify environment" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("names the repository the form writes to", () => {
    section();
    expect(within(form()).getByRole("heading").textContent).toBe(
      "Add or replace an environment in acme/web",
    );
  });

  it("changes nothing while the field names a repository that isn't shown yet", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const sent = stubApi({});
    section();
    type("Environment", "staging");
    type("Variable 1 name", "A");
    type("Variable 1 value", "one");
    type("Repository", "acme/api");
    expect(document.body.textContent).toContain(
      "These are acme/web's environments. Press Show to load acme/api's",
    );
    const save = within(form()).getByRole("button", { name: "Save environment" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Remove staging" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.submit(form());
    expect(confirm).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    // Back to the shown repository, in another case: the form works again, as typed.
    type("Repository", "Acme/Web");
    expect((save as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).value).toBe("one");
  });

  it("shows another repository's environments, dropping what was typed for the first", async () => {
    stubApi({
      "GET /api/verify/environments?repo=acme%2Fapi": {
        body: { repo: "acme/api", environments: [] },
      },
    });
    section();
    type("Variable 1 value", "typed");
    type("Repository", "acme/api");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() =>
      expect(screen.getByText("acme/api has no verify environments yet.")).toBeTruthy(),
    );
    expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).value).toBe("");
  });

  describe("settings and secret variables", () => {
    const VARIABLES = `${ITEM}/variables`;
    const SECRET = "hunter2-not-for-the-page";
    const WITH_VARIABLES: VerifyEnvironmentsView = {
      repo: "acme/web",
      environments: [
        {
          environment: "preview",
          legacy: false,
          names: [],
          settings: [{ name: "FLAG", value: "on", lastChanged: "2026-12-02T10:00:00Z" }],
          secrets: [],
        },
        {
          environment: "staging",
          legacy: true,
          names: ["API_URL"],
          lastChanged: "2026-12-01T10:00:00Z",
          settings: [{ name: "BASE_URL", value: "https://staging.example.test" }],
          secrets: [{ name: "VERIFY_LOGIN_PASSWORD", lastChanged: "2026-12-03T10:00:00Z" }],
        },
      ],
    };

    function variableForm(): HTMLElement {
      return screen.getByRole("form", { name: "Save a verify variable" });
    }

    function tables(): HTMLElement[] {
      return screen.getAllByRole("table");
    }

    /** The variables table's rows as text, cell by cell. */
    function variableRows(): string[][] {
      const table = tables()[1];
      if (table === undefined) return [];
      return within(table)
        .getAllByRole("row")
        .slice(1)
        .map((row) =>
          within(row)
            .getAllByRole("cell")
            .slice(0, 4)
            .map((cell) => cell.textContent ?? ""),
        );
    }

    function fill(
      environment: string,
      name: string,
      kind: "Setting" | "Secret variable",
      value: string,
    ): void {
      type("In environment", environment);
      type("Name", name);
      fireEvent.click(within(variableForm()).getByLabelText(kind));
      type("Value", value);
    }

    it("lists settings with their values and secret variables by name only", () => {
      section(WITH_VARIABLES);
      const [environments] = tables();
      const rows = within(environments as HTMLElement).getAllByRole("row");
      // One with no secret of its own says so, and has no whole-environment Remove.
      expect(rows[1]?.textContent).toContain("No secret of its own");
      expect(screen.queryByRole("button", { name: "Remove preview" })).toBeNull();
      expect(screen.getByRole("button", { name: "Remove staging" })).toBeTruthy();
      expect(variableRows()).toEqual([
        ["preview", "FLAG", "Setting", "on"],
        ["staging", "BASE_URL", "Setting", "https://staging.example.test"],
        ["staging", "VERIFY_LOGIN_PASSWORD", "Secret variable", "Not shown"],
      ]);
      expect(
        screen.getByRole("button", {
          name: "Remove secret variable VERIFY_LOGIN_PASSWORD in staging",
        }),
      ).toBeTruthy();
    });

    it("adds a secret variable to a new environment, and never shows its value", async () => {
      const sent = stubApi({
        "PUT /api/verify/environments/acme/web/qa/variables/TOKEN": {
          body: { name: "TOKEN", kind: "secret", outcome: "created" },
        },
      });
      section({ repo: "acme/web", environments: [] });
      fireEvent.click(within(variableForm()).getByLabelText("Secret variable"));
      const value = screen.getByLabelText("Value") as HTMLInputElement;
      expect(value.type).toBe("password");
      expect(value.getAttribute("autocomplete")).toBe("new-password");
      expect(value.getAttribute("data-1p-ignore")).toBe("true");
      expect(value.getAttribute("data-lpignore")).toBe("true");
      fill("qa", "TOKEN", "Secret variable", SECRET);
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));

      expect((await screen.findByRole("status")).textContent).toBe(
        "Saved the secret variable TOKEN in qa: created.",
      );
      expect(sent).toEqual([
        {
          method: "PUT",
          path: "/api/verify/environments/acme/web/qa/variables/TOKEN",
          body: { kind: "secret", value: SECRET },
        },
      ]);
      expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("");
      expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
      expect(document.body.innerHTML).not.toContain(SECRET);
      expect(tables()[0]?.textContent).toContain("No secret of its own");
      expect(variableRows()).toEqual([["qa", "TOKEN", "Secret variable", "Not shown"]]);
    });

    it("empties a secret value when the API refuses it, and shows the refusal", async () => {
      const error = "staging's environment secret already has API_URL: remove it there first.";
      stubApi({ [`PUT ${VARIABLES}/API_URL`]: { status: 400, body: { error } } });
      section(WITH_VARIABLES);
      fill("staging", "API_URL", "Secret variable", SECRET);
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      expect((await screen.findByRole("alert")).textContent).toBe(error);
      expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("");
      expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("API_URL");
      expect(document.body.innerHTML).not.toContain(SECRET);
    });

    it("warns that a setting is public, and keeps it when refused", async () => {
      const error = "A setting can't hold {{ followed by }}. Nothing stored.";
      stubApi({ [`PUT ${VARIABLES}/TEMPLATE`]: { status: 400, body: { error } } });
      section(WITH_VARIABLES);
      expect(within(variableForm()).getByRole("note").textContent).toContain(
        "A setting's value is public: anyone who can manage acme/web's verify environments sees it here.",
      );
      expect((screen.getByLabelText("Value") as HTMLInputElement).type).toBe("text");
      fill("staging", "TEMPLATE", "Setting", "{{x}}");
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      expect((await screen.findByRole("alert")).textContent).toBe(error);
      expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("{{x}}");
    });

    it("refuses a VERIFY_LOGIN_ setting before sending it", () => {
      const sent = stubApi({});
      section(WITH_VARIABLES);
      fill("staging", "VERIFY_LOGIN_EMAIL", "Setting", "qa@example.test");
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      expect(screen.getByRole("alert").textContent).toBe(
        "VERIFY_LOGIN_ variables are sign-in details, which are never settings: add VERIFY_LOGIN_EMAIL as a secret variable.",
      );
      expect(sent).toEqual([]);
    });

    it("empties the value when the kind changes, so a secret is never shown as a setting", () => {
      section(WITH_VARIABLES);
      fill("staging", "TOKEN", "Secret variable", SECRET);
      fireEvent.click(within(variableForm()).getByLabelText("Setting"));
      const value = screen.getByLabelText("Value") as HTMLInputElement;
      expect(value.type).toBe("text");
      expect(value.value).toBe("");
      expect(document.body.innerHTML).not.toContain(SECRET);
    });

    it("replaces a setting from its row, asking first, and lists the new value", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const sent = stubApi({
        [`PUT ${VARIABLES}/BASE_URL`]: {
          body: { name: "BASE_URL", kind: "setting", outcome: "updated" },
        },
      });
      section(WITH_VARIABLES);
      fireEvent.click(screen.getByRole("button", { name: "Replace setting BASE_URL in staging" }));
      expect((screen.getByLabelText("In environment") as HTMLInputElement).value).toBe("staging");
      expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("BASE_URL");
      expect(document.activeElement).toBe(screen.getByLabelText("Value"));
      type("Value", "https://next.example.test");
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      expect(confirm).toHaveBeenCalledWith("Replace the setting BASE_URL in staging in acme/web?");
      expect((await screen.findByRole("status")).textContent).toBe(
        "Saved the setting BASE_URL in staging: replaced.",
      );
      expect(sent[0]?.body).toEqual({ kind: "setting", value: "https://next.example.test" });
      expect(variableRows()[1]).toEqual([
        "staging",
        "BASE_URL",
        "Setting",
        "https://next.example.test",
      ]);
    });

    it("replaces a secret variable from its row, with a password field", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const sent = stubApi({
        [`PUT ${VARIABLES}/VERIFY_LOGIN_PASSWORD`]: {
          body: { name: "VERIFY_LOGIN_PASSWORD", kind: "secret", outcome: "updated" },
        },
      });
      section(WITH_VARIABLES);
      fireEvent.click(
        screen.getByRole("button", {
          name: "Replace secret variable VERIFY_LOGIN_PASSWORD in staging",
        }),
      );
      expect((screen.getByLabelText("Value") as HTMLInputElement).type).toBe("password");
      type("Value", SECRET);
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      await screen.findByRole("status");
      expect(sent[0]?.body).toEqual({ kind: "secret", value: SECRET });
      expect(document.body.innerHTML).not.toContain(SECRET);
    });

    it("removes a setting at once, and drops an environment left with nothing", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const sent = stubApi({
        "DELETE /api/verify/environments/acme/web/preview/variables/FLAG?kind=setting": {
          body: { name: "FLAG", kind: "setting", status: "removed" },
        },
      });
      section(WITH_VARIABLES);
      fireEvent.click(screen.getByRole("button", { name: "Remove setting FLAG in preview" }));
      expect(confirm).toHaveBeenCalledWith(
        "Remove the setting FLAG from preview in acme/web? It's deleted at once.",
      );
      expect((await screen.findByRole("status")).textContent).toBe(
        "Removed the setting FLAG from preview.",
      );
      expect(sent).toEqual([
        {
          method: "DELETE",
          path: "/api/verify/environments/acme/web/preview/variables/FLAG?kind=setting",
          body: undefined,
        },
      ]);
      expect(tables()[0]?.textContent).not.toContain("preview");
    });

    it("schedules a secret variable's removal, and says how to restore it", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      stubApi({
        [`DELETE ${VARIABLES}/VERIFY_LOGIN_PASSWORD?kind=secret`]: {
          body: {
            name: "VERIFY_LOGIN_PASSWORD",
            kind: "secret",
            status: "scheduled",
            recoveryDays: 7,
          },
        },
      });
      section(WITH_VARIABLES);
      fireEvent.click(
        screen.getByRole("button", {
          name: "Remove secret variable VERIFY_LOGIN_PASSWORD in staging",
        }),
      );
      expect(confirm).toHaveBeenCalledWith(
        "Remove the secret variable VERIFY_LOGIN_PASSWORD from staging in acme/web? It's deleted after 7 days; adding VERIFY_LOGIN_PASSWORD again as a secret variable before then restores it, with the value you enter.",
      );
      expect((await screen.findByRole("status")).textContent).toBe(
        "Removed the secret variable VERIFY_LOGIN_PASSWORD from staging. It's deleted after 7 days; adding it again before then restores it, with the value you enter.",
      );
      expect(variableRows().map((row) => row[1])).toEqual(["FLAG", "BASE_URL"]);
    });

    it("shows the API's answer when a variable to remove is missing", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const error = "acme/web's preview has no setting FLAG";
      stubApi({
        "DELETE /api/verify/environments/acme/web/preview/variables/FLAG?kind=setting": {
          status: 404,
          body: { error },
        },
      });
      section(WITH_VARIABLES);
      fireEvent.click(screen.getByRole("button", { name: "Remove setting FLAG in preview" }));
      expect((await screen.findByRole("alert")).textContent).toBe(error);
      expect(variableRows()[0]?.[1]).toBe("FLAG");
    });

    /** Whether `a` comes before `b` in the page. */
    function before(a: Node, b: Node): boolean {
      return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    }

    it("shows each form's answer by that form", async () => {
      const error = "A setting is at most 4 KB. Nothing stored.";
      stubApi({
        [`PUT ${VARIABLES}/BIG`]: { status: 400, body: { error } },
        "PUT /api/verify/environments/acme/web/qa": {
          status: 400,
          body: { error: "Line 1 isn't NAME=value." },
        },
      });
      section(WITH_VARIABLES);
      fill("staging", "BIG", "Setting", "x");
      fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
      const variableAlert = await screen.findByRole("alert");
      expect(variableAlert.textContent).toBe(error);
      expect(variableAlert.previousElementSibling).toBe(variableForm());
      expect(before(variableAlert, form())).toBe(true);

      type("Environment", "qa");
      fireEvent.click(screen.getByLabelText("Paste a .env file"));
      type(".env file", "bad");
      fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toBe("Line 1 isn't NAME=value."),
      );
      const environmentAlert = screen.getByRole("alert");
      // Where it was before NIC-1910: after everything above the whole-environment form.
      expect(before(variableForm(), environmentAlert)).toBe(true);
      expect(environmentAlert.nextElementSibling).toBe(form());
    });

    it("says the whole-environment form adds a secret beside an environment's variables", () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      const sent = stubApi({});
      section(WITH_VARIABLES);
      type("Environment", "preview");
      type("Variable 1 name", "A");
      type("Variable 1 value", "one");
      fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
      expect(confirm).toHaveBeenCalledWith(
        'preview in acme/web has only settings and secret variables. Saving here adds a secret of its own beside them, holding the variables entered here; its settings and secret variables stay as they are. To add or replace one variable, use "Add or replace a variable" instead. Save anyway?',
      );
      type("Environment", "staging");
      fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
      expect(confirm).toHaveBeenLastCalledWith(
        "Replace staging's own secret in acme/web? It will hold only the variables entered here: any others in it now are removed. Its settings and secret variables stay as they are.",
      );
      expect(sent).toEqual([]);
    });

    it("keeps an environment's variables when its own secret is saved or removed", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      stubApi({
        "PUT /api/verify/environments/acme/web/preview": {
          body: { outcome: "created", names: ["A"] },
        },
        [`DELETE ${ITEM}`]: { body: { status: "scheduled", recoveryDays: 7 } },
      });
      section(WITH_VARIABLES);
      type("Environment", "preview");
      type("Variable 1 name", "A");
      type("Variable 1 value", "one");
      fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
      await screen.findByRole("status");
      expect(screen.getByRole("button", { name: "Remove preview" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Remove staging" }));
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toBe(
          "Removed staging's own secret from acme/web; its settings and secret variables stay. It's deleted after 7 days; saving staging again before then restores it, with the values you enter.",
        ),
      );
      expect(screen.queryByRole("button", { name: "Remove staging" })).toBeNull();
      expect(variableRows()).toEqual([
        ["preview", "FLAG", "Setting", "on"],
        ["staging", "BASE_URL", "Setting", "https://staging.example.test"],
        ["staging", "VERIFY_LOGIN_PASSWORD", "Secret variable", "Not shown"],
      ]);
    });

    describe("a change made but not recorded", () => {
      const UNRECORDED = {
        status: 500,
        body: {
          error: "acme/web's staging was changed, but the change couldn't be recorded",
          changed: true,
        },
      };
      /** The list as the API gives it after the change. */
      const AFTER = {
        body: {
          repo: "acme/web",
          environments: [
            {
              environment: "staging",
              legacy: true,
              names: ["API_URL"],
              settings: [],
              secrets: [{ name: "TOKEN" }],
            },
          ],
        },
      };

      it("says a secret variable was saved, empties the form and loads the list again", async () => {
        const sent = stubApi({ [`PUT ${VARIABLES}/TOKEN`]: UNRECORDED, [LIST]: AFTER });
        section(WITH_VARIABLES);
        fill("staging", "TOKEN", "Secret variable", SECRET);
        fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
        expect((await screen.findByRole("status")).textContent).toBe(
          "Saved the secret variable TOKEN in staging, but the change couldn't be recorded.",
        );
        expect(screen.queryByRole("alert")).toBeNull();
        expect(sent.map((request) => `${request.method} ${request.path}`)).toEqual([
          `PUT ${VARIABLES}/TOKEN`,
          LIST,
        ]);
        expect(variableRows()).toEqual([["staging", "TOKEN", "Secret variable", "Not shown"]]);
        expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
        expect((screen.getByLabelText("In environment") as HTMLInputElement).value).toBe("");
        expect(document.body.innerHTML).not.toContain(SECRET);
      });

      it("says a variable was removed and loads the list again", async () => {
        vi.spyOn(window, "confirm").mockReturnValue(true);
        stubApi({ [`DELETE ${VARIABLES}/BASE_URL?kind=setting`]: UNRECORDED, [LIST]: AFTER });
        section(WITH_VARIABLES);
        fireEvent.click(screen.getByRole("button", { name: "Remove setting BASE_URL in staging" }));
        expect((await screen.findByRole("status")).textContent).toBe(
          "Removed the setting BASE_URL from staging, but the change couldn't be recorded.",
        );
        expect(variableRows()).toEqual([["staging", "TOKEN", "Secret variable", "Not shown"]]);
      });

      it("says an environment was saved, empties the form and loads the list again", async () => {
        stubApi({ [`PUT ${ITEM}`]: UNRECORDED, [LIST]: AFTER });
        section({ repo: "acme/web", environments: [] });
        type("Environment", "staging");
        type("Variable 1 name", "API_URL");
        type("Variable 1 value", SECRET);
        fireEvent.click(within(form()).getByRole("button", { name: "Save environment" }));
        expect((await screen.findByRole("status")).textContent).toBe(
          "Saved staging in acme/web, but the change couldn't be recorded.",
        );
        expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).value).toBe("");
        expect((screen.getByLabelText("Environment") as HTMLInputElement).value).toBe("");
        expect(tables()[0]?.textContent).toContain("API_URL");
      });

      it("says an environment was removed, and to press Show when the list can't be loaded", async () => {
        vi.spyOn(window, "confirm").mockReturnValue(true);
        stubApi({ [`DELETE ${ITEM}`]: UNRECORDED, [LIST]: { status: 502, body: {} } });
        section(WITH_VARIABLES);
        fireEvent.click(screen.getByRole("button", { name: "Remove staging" }));
        expect((await screen.findByRole("status")).textContent).toBe(
          "Removed staging's own secret from acme/web, but the change couldn't be recorded. Press Show to see the environments as they are now.",
        );
        // The list stays as it was: it isn't known what the removal left.
        expect(screen.getByRole("button", { name: "Remove staging" })).toBeTruthy();
      });

      it("shows any other server error as a failure, without loading the list", async () => {
        const sent = stubApi({
          [`PUT ${VARIABLES}/TOKEN`]: { status: 500, body: { error: "Something broke." } },
        });
        section(WITH_VARIABLES);
        fill("staging", "TOKEN", "Setting", "1");
        fireEvent.click(within(variableForm()).getByRole("button", { name: "Save variable" }));
        expect((await screen.findByRole("alert")).textContent).toBe("Something broke.");
        expect(sent).toHaveLength(1);
        expect((screen.getByLabelText("Value") as HTMLInputElement).value).toBe("1");
      });
    });
  });

  it("is in Settings for an owner, with a jump link", () => {
    renderPage(
      <SettingsPage
        settings={[]}
        verify={{ repos: ["acme/web"], view: LISTED }}
        owner={true}
        login="ada"
      />,
    );
    const toc = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(toc).getByRole("button", { name: "Verify environments" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Verify environments" })).toBeTruthy();
  });
});
