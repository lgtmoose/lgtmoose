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

  it("loads the repositories in orgs the person owns, and the first one's environments", async () => {
    const sent = stubApi({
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
      "/api/repos",
      "/api/verify/environments?repo=acme%2Fapi",
    ]);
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
