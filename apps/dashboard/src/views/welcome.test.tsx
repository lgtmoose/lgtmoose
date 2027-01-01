// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PageProvider } from "../page.js";
import { fakeControls, renderPage, stubApi } from "../testing.js";
import type { OnboardingState } from "../types.js";
import { WelcomePage } from "./welcome.js";

afterEach(cleanup);

function makeState(overrides: Partial<OnboardingState> = {}): OnboardingState {
  return {
    organization: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      login: "acme",
      status: "trial",
      installationId: 1001,
      activeRole: "owner",
    },
    defaults: {
      shadow: false,
      incrementalReviews: true,
      statusLabels: true,
      commercialPool: true,
      rulepacks: ["generic", "security"],
    },
    repositories: [
      { repo: "acme/api", private: true, enabled: true },
      { repo: "acme/web", private: false, enabled: true },
    ],
    availableRulePacks: [
      { id: "generic", title: "Generic", description: "Always on.", mandatory: true },
      { id: "security", title: "Security", description: "Always on.", mandatory: true },
      { id: "typescript", title: "TypeScript", description: "TS rules.", mandatory: false },
    ],
    selectedRulePacks: ["generic", "security"],
    bootstrapAvailable: true,
    bootstraps: [],
    candidateOpenPulls: [
      {
        repo: "acme/api",
        prNumber: 42,
        headSha: "a".repeat(40),
        author: "alice",
        updatedAt: "2026-12-12T10:00:00Z",
        prUrl: "https://github.com/acme/api/pull/42",
      },
    ],
    checklist: {
      orgConfirmed: true,
      reposConfigured: true,
      rulePacksConfigured: false,
      bootstrapTriggered: false,
      sampleReviewTriggered: false,
    },
    ...overrides,
  };
}

function renderWizard(state: OnboardingState) {
  return render(
    <PageProvider
      value={{
        navigate: () => undefined,
        replace: () => undefined,
        reload: async () => undefined,
        renders: () => 1,
        notify: () => undefined,
      }}
    >
      <WelcomePage state={state} />
    </PageProvider>,
  );
}

describe("WelcomePage onboarding wizard (NIC-1557)", () => {
  it("completes repository selection, rule packs, bootstrap, and one-click sample review", async () => {
    const initial = makeState();
    const afterRepos = makeState({
      repositories: [
        { repo: "acme/api", private: true, enabled: true },
        { repo: "acme/web", private: false, enabled: false },
      ],
    });
    const afterPacks = makeState({
      selectedRulePacks: ["generic", "security", "typescript"],
      checklist: { ...initial.checklist, rulePacksConfigured: true },
    });
    const afterBoot = makeState({
      selectedRulePacks: ["generic", "security", "typescript"],
      bootstraps: [
        {
          id: "boot-1",
          repo: "acme/api",
          status: "requested",
          requestedBy: "alice",
          prsRead: 0,
          commentsRead: 0,
          proposed: 0,
          createdAt: "2026-12-12T12:00:00Z",
        },
      ],
      checklist: { ...initial.checklist, rulePacksConfigured: true, bootstrapTriggered: true },
    });
    const afterSample = makeState({
      ...afterBoot,
      lastSampleReview: {
        repo: "acme/api",
        prNumber: 42,
        headSha: "a".repeat(40),
        prUrl: "https://github.com/acme/api/pull/42",
        triggeredAt: "2026-12-12T12:01:00Z",
      },
      checklist: { ...afterBoot.checklist, sampleReviewTriggered: true },
    });

    const sent = stubApi({
      "POST /api/onboarding/repositories": { body: afterRepos },
      "POST /api/onboarding/rule-packs": {
        body: { rulepacks: ["generic", "security", "typescript"], state: afterPacks },
      },
      "POST /api/onboarding/bootstrap": {
        status: 202,
        body: { started: afterBoot.bootstraps, alreadyRunning: [], state: afterBoot },
      },
      "POST /api/onboarding/sample-review": {
        status: 202,
        body: { queued: true, prUrl: "https://github.com/acme/api/pull/42", state: afterSample },
      },
    });

    renderWizard(initial);
    expect(screen.getByRole("heading", { name: "Welcome to LGTMoose Cloud" })).toBeTruthy();
    expect(screen.getByText(/posts comments, approvals, and review checks directly/)).toBeTruthy();

    // Uncheck acme/web and save.
    fireEvent.click(screen.getByRole("checkbox", { name: /acme\/web/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save repositories" }));
    expect(await screen.findByText("Saved repositories in scope.")).toBeTruthy();

    // Enable TypeScript rule pack (Generic & Security remain locked).
    expect((screen.getByRole("checkbox", { name: /Generic/ }) as HTMLInputElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /TypeScript/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save rule packs" }));
    expect(await screen.findByText("Saved default rule packs.")).toBeTruthy();

    // Trigger review-history learning.
    fireEvent.click(screen.getByRole("button", { name: "Start review-history learning" }));
    expect(await screen.findByText(/Started background review-history learning/)).toBeTruthy();

    // Trigger sample review and verify GitHub PR link renders.
    fireEvent.click(screen.getByRole("button", { name: "Trigger sample review" }));
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "acme/api #42" }).getAttribute("href")).toBe(
        "https://github.com/acme/api/pull/42",
      ),
    );
    expect(sent.map((req) => req.path)).toEqual([
      "/api/onboarding/repositories",
      "/api/onboarding/rule-packs",
      "/api/onboarding/bootstrap",
      "/api/onboarding/sample-review",
    ]);
  });

  const box = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
  const save = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  it("sends only the repositories changed, and the rule packs with the list they came from (NIC-2723)", async () => {
    const state = makeState({
      availableRulePacks: ["generic", "security", "typescript", "react"].map((id) => ({
        id,
        title: `${id} pack`,
        description: "",
        mandatory: false,
      })),
    });
    // Another owner has ticked react since this page loaded.
    const theirs = ["generic", "security", "react"];
    const sent = stubApi({
      "POST /api/onboarding/repositories": { body: { ...state, selectedRulePacks: theirs } },
      "POST /api/onboarding/rule-packs": { status: 409, body: { rulepacks: theirs } },
    });
    renderWizard(state);

    fireEvent.click(box(/typescript/));
    fireEvent.click(box(/acme\/web/));
    save("Save repositories");
    await screen.findByText("Saved repositories in scope.");
    expect(sent.at(-1)?.body).toEqual({ repositories: [{ repo: "acme/web", enabled: false }] });

    // The repositories' answer brought the new list; what's ticked here is kept, from the old one.
    expect(box(/typescript/).checked).toBe(true);
    save("Save rule packs");
    await screen.findByText(/Save again to keep them/);
    expect(sent.at(-1)?.body).toEqual({
      rulepacks: ["generic", "security", "typescript"],
      was: ["generic", "security"],
    });
    expect([box(/typescript/).checked, box(/react/).checked]).toEqual([true, true]);
  });

  it("confirms the repositories step with nothing changed, and sends a lost save's again (NIC-2723)", async () => {
    let status = 200;
    const sent = stubApi({
      "POST /api/onboarding/repositories": () => ({ status, body: { ...makeState() } }),
    });
    renderWizard(makeState());
    save("Save repositories");
    await screen.findByText("Saved repositories in scope.");
    expect(sent.at(-1)?.body).toEqual({ repositories: [] });

    // It may have been stored: ticked again, it's sent though it's what the page loaded.
    status = 502;
    fireEvent.click(box(/acme\/web/));
    save("Save repositories");
    await screen.findByText(/HTTP 502/);
    fireEvent.click(box(/acme\/web/));
    status = 200;
    save("Save repositories");
    await screen.findByText("Saved repositories in scope.");
    expect(sent.at(-1)?.body).toEqual({ repositories: [{ repo: "acme/web", enabled: true }] });
  });

  it("shows the sign-in when a step is saved after the session has ended (NIC-2722)", async () => {
    stubApi({
      "POST /api/onboarding/repositories": { status: 401 },
      "POST /api/onboarding/rule-packs": { status: 401 },
      "POST /api/onboarding/bootstrap": { status: 401 },
      "POST /api/onboarding/sample-review": { status: 401 },
    });
    const controls = fakeControls();
    renderPage(<WelcomePage state={makeState()} />, controls);
    const steps = [
      "Save repositories",
      "Save rule packs",
      "Start review-history learning",
      "Trigger sample review",
    ];
    for (const [index, name] of steps.entries()) {
      fireEvent.click(screen.getByRole("button", { name }));
      // The router's reload is what shows the sign-in.
      await waitFor(() => expect(controls.reloads).toBe(index + 1));
    }
  });

  it("shows instructions when no open PRs exist and disables org edits for members", () => {
    renderWizard(
      makeState({
        organization: {
          tenantId: "11111111-1111-4111-8111-111111111111",
          login: "acme",
          status: "trial",
          activeRole: "member",
        },
        candidateOpenPulls: [],
      }),
    );
    expect(screen.getByText("No open pull requests synced yet")).toBeTruthy();
    expect(
      screen.getByText(
        "Only an organization owner may change repository scope or rule pack defaults.",
      ),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save repositories" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save rule packs" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
