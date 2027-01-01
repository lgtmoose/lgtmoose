import { useState, type ReactNode } from "react";
import { api, post } from "../api.js";
import { A, RouteLink } from "../components.js";
import { when } from "../format.js";
import { useChangeFailed } from "../page.js";
import type { OnboardingState } from "../types.js";
import { Badge, Button, EmptyState, PageHeader } from "../ui/kit.js";
import { Section } from "../ui/section.js";

export function loadWelcome(): Promise<OnboardingState> {
  return api<OnboardingState>("/api/onboarding");
}

function responseError(status: number, body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === "string" ? body.error : `${fallback} (HTTP ${status}).`;
}

function bootstrapTone(status: string): "neutral" | "accent" | "warning" {
  if (status === "done") return "accent";
  if (status === "failed") return "warning";
  return "neutral";
}

/**
 * Self-serve Cloud onboarding wizard (`/welcome`, NIC-1557):
 * 1. Active organization & Cloud working defaults (`shadow: false`, pool, incremental, status labels)
 * 2. Repository scope checkboxes + save
 * 3. Default rule packs & review-history learning bootstrap
 * 4. One-click sample PR review trigger (or clear instructions when no PR is open)
 */
export function WelcomePage({ state: initialState }: { state: OnboardingState }): ReactNode {
  const changeFailed = useChangeFailed();
  const [state, setState] = useState<OnboardingState>(initialState);
  const [repoEnabled, setRepoEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(initialState.repositories.map((item) => [item.repo, item.enabled])),
  );
  const [selectedPacks, setSelectedPacks] = useState<Set<string>>(
    () => new Set(initialState.selectedRulePacks),
  );
  const [selectedPull, setSelectedPull] = useState<string>(() => {
    const first = initialState.candidateOpenPulls[0];
    return first === undefined ? "" : `${first.repo}#${first.prNumber}`;
  });
  const [savingRepos, setSavingRepos] = useState(false);
  const [repoMessage, setRepoMessage] = useState("");
  const [savingPacks, setSavingPacks] = useState(false);
  const [packMessage, setPackMessage] = useState("");
  const [startingBootstrap, setStartingBootstrap] = useState(false);
  const [bootstrapMessage, setBootstrapMessage] = useState("");
  const [triggeringSample, setTriggeringSample] = useState(false);
  const [sampleMessage, setSampleMessage] = useState("");

  const isOwner = state.organization.activeRole === "owner";
  const enabledRepos = state.repositories
    .filter((item) => repoEnabled[item.repo] === true)
    .map((item) => item.repo);
  const mandatoryIds = new Set(
    state.availableRulePacks.filter((pack) => pack.mandatory).map((pack) => pack.id),
  );

  function syncFromState(next: OnboardingState): void {
    setState(next);
    setRepoEnabled(Object.fromEntries(next.repositories.map((item) => [item.repo, item.enabled])));
    setSelectedPacks(new Set(next.selectedRulePacks));
    if (next.candidateOpenPulls.length > 0) {
      const currentExists = next.candidateOpenPulls.some(
        (pr) => `${pr.repo}#${pr.prNumber}` === selectedPull,
      );
      if (!currentExists && next.candidateOpenPulls[0] !== undefined) {
        setSelectedPull(
          `${next.candidateOpenPulls[0].repo}#${next.candidateOpenPulls[0].prNumber}`,
        );
      }
    } else {
      setSelectedPull("");
    }
  }

  async function saveRepositories(): Promise<void> {
    if (state.repositories.length === 0) return;
    setSavingRepos(true);
    setRepoMessage("");
    try {
      const res = await post("/api/onboarding/repositories", {
        repositories: state.repositories.map((item) => ({
          repo: item.repo,
          enabled: repoEnabled[item.repo] ?? item.enabled,
        })),
      });
      if (res.status >= 400) {
        setRepoMessage(responseError(res.status, res.body, "Could not save repositories"));
        return;
      }
      syncFromState(res.body as unknown as OnboardingState);
      setRepoMessage("Saved repositories in scope.");
    } catch (error) {
      await changeFailed(error, setRepoMessage);
    } finally {
      setSavingRepos(false);
    }
  }

  async function saveRulePacks(): Promise<void> {
    setSavingPacks(true);
    setPackMessage("");
    try {
      const res = await post("/api/onboarding/rule-packs", {
        rulepacks: [...selectedPacks],
      });
      if (res.status >= 400) {
        setPackMessage(responseError(res.status, res.body, "Could not save rule packs"));
        return;
      }
      const nextState = res.body.state as OnboardingState | undefined;
      if (nextState !== undefined) syncFromState(nextState);
      setPackMessage("Saved default rule packs.");
    } catch (error) {
      await changeFailed(error, setPackMessage);
    } finally {
      setSavingPacks(false);
    }
  }

  async function startBootstrap(): Promise<void> {
    setStartingBootstrap(true);
    setBootstrapMessage("");
    try {
      const res = await post("/api/onboarding/bootstrap", {});
      if (res.status >= 400) {
        setBootstrapMessage(
          responseError(res.status, res.body, "Could not start review-history learning"),
        );
        return;
      }
      const nextState = res.body.state as OnboardingState | undefined;
      if (nextState !== undefined) syncFromState(nextState);
      const started = Array.isArray(res.body.started) ? res.body.started.length : 0;
      const running = Array.isArray(res.body.alreadyRunning) ? res.body.alreadyRunning.length : 0;
      if (started > 0) {
        setBootstrapMessage(
          `Started background review-history learning for ${started} repositor${started === 1 ? "y" : "ies"}.`,
        );
      } else {
        setBootstrapMessage(
          `Review-history learning is already queued or running (${running} active).`,
        );
      }
    } catch (error) {
      await changeFailed(error, setBootstrapMessage);
    } finally {
      setStartingBootstrap(false);
    }
  }

  async function triggerSampleReview(): Promise<void> {
    const pull = state.candidateOpenPulls.find(
      (item) => `${item.repo}#${item.prNumber}` === selectedPull,
    );
    if (pull === undefined) return;
    setTriggeringSample(true);
    setSampleMessage("");
    try {
      const res = await post("/api/onboarding/sample-review", {
        repo: pull.repo,
        prNumber: pull.prNumber,
      });
      if (res.status >= 400) {
        setSampleMessage(responseError(res.status, res.body, "Could not trigger sample review"));
        return;
      }
      const nextState = res.body.state as OnboardingState | undefined;
      if (nextState !== undefined) syncFromState(nextState);
      setSampleMessage(`Queued full review for ${pull.repo} #${pull.prNumber}.`);
    } catch (error) {
      await changeFailed(error, setSampleMessage);
    } finally {
      setTriggeringSample(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Welcome to LGTMoose Cloud"
        description="Finish these four quick steps to start live PR reviews, learn from your team's history, and run your first sample review."
      >
        <RouteLink route={{ page: "overview" }}>Go to Overview</RouteLink>
      </PageHeader>

      <section className="card welcome-checklist" aria-label="Onboarding checklist">
        <div className="welcome-checklist__header">
          <strong>Setup progress</strong>
          <div className="welcome-checklist__items">
            <Badge tone={state.checklist.orgConfirmed ? "accent" : "neutral"}>
              1. Org confirmed
            </Badge>
            <Badge tone={state.checklist.reposConfigured ? "accent" : "neutral"}>
              {`2. Repositories (${enabledRepos.length})`}
            </Badge>
            <Badge tone={state.checklist.rulePacksConfigured ? "accent" : "neutral"}>
              3. Rule packs
            </Badge>
            <Badge tone={state.checklist.bootstrapTriggered ? "accent" : "neutral"}>
              3b. History learning
            </Badge>
            <Badge tone={state.checklist.sampleReviewTriggered ? "accent" : "neutral"}>
              4. Sample review
            </Badge>
          </div>
        </div>
      </section>

      <Section
        title="1. Active organization & Cloud defaults"
        description="Cloud installations launch with production-ready defaults so your team receives real reviews immediately."
      >
        <div className="card welcome-step">
          <div className="welcome-org">
            <div>
              <strong className="welcome-org__login">{state.organization.login}</strong>
              <div className="cell-badges">
                <Badge tone="accent">{state.organization.status}</Badge>
                <Badge tone={isOwner ? "accent" : "neutral"}>{state.organization.activeRole}</Badge>
              </div>
            </div>
            {state.organization.installationId === undefined ? undefined : (
              <span className="muted">
                {`GitHub App installation #${state.organization.installationId}`}
              </span>
            )}
          </div>
          <ul className="welcome-defaults">
            <li>
              <strong>Live PR comments:</strong>{" "}
              {state.defaults.shadow
                ? "Shadow mode is currently on (reviews log without posting)"
                : "Active (posts comments, approvals, and review checks directly to GitHub PRs)"}
            </li>
            <li>
              <strong>Incremental reviews:</strong> Enabled (subsequent pushes only review changed
              commits)
            </li>
            <li>
              <strong>Status labels:</strong> Enabled (Ready for Review / Requires Changes /
              Approved)
            </li>
            <li>
              <strong>Model pool:</strong>{" "}
              {state.defaults.commercialPool
                ? "Commercial LGTMoose Cloud model pool active"
                : "Deployment provider chain active"}
            </li>
          </ul>
        </div>
      </Section>

      <Section
        title="2. Choose repositories in scope"
        description="Select which installed repositories LGTMoose should monitor and review automatically."
      >
        <div className="card welcome-step">
          {state.repositories.length === 0 ? (
            <EmptyState title="No repositories synced yet">
              Grant LGTMoose access to one or more repositories in your GitHub App installation
              settings, then refresh this page.
            </EmptyState>
          ) : (
            <>
              {isOwner ? undefined : (
                <p className="callout">
                  Only an organization owner may change repository scope or rule pack defaults.
                </p>
              )}
              <div className="welcome-list">
                {state.repositories.map((item) => {
                  const checked = repoEnabled[item.repo] ?? item.enabled;
                  return (
                    <label key={item.repo} className="welcome-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!isOwner || savingRepos}
                        onChange={(event) => {
                          const next = event.target.checked;
                          setRepoEnabled((prev) => ({ ...prev, [item.repo]: next }));
                        }}
                      />
                      <span className="welcome-option__label">{item.repo}</span>
                      <Badge tone="neutral">{item.private ? "private" : "public"}</Badge>
                    </label>
                  );
                })}
              </div>
              <div className="welcome-step__actions">
                <Button
                  variant="primary"
                  disabled={!isOwner || savingRepos}
                  onClick={() => void saveRepositories()}
                >
                  {savingRepos ? "Saving…" : "Save repositories"}
                </Button>
                <span role="status" className="muted">
                  {repoMessage}
                </span>
              </div>
            </>
          )}
        </div>
      </Section>

      <Section
        title="3. Rule packs & review-history learning"
        description="Pick organization-wide rule packs (overridable per repo in .lgtmoose.yaml) and mine past PR comments for team conventions."
      >
        <div className="card welcome-step">
          <div className="welcome-list">
            {state.availableRulePacks.map((pack) => {
              const checked = pack.mandatory || selectedPacks.has(pack.id);
              return (
                <label key={pack.id} className="welcome-option">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!isOwner || pack.mandatory || savingPacks}
                    onChange={(event) => {
                      if (mandatoryIds.has(pack.id)) return;
                      const isChecked = event.target.checked;
                      setSelectedPacks((prev) => {
                        const next = new Set(prev);
                        if (isChecked) next.add(pack.id);
                        else next.delete(pack.id);
                        return next;
                      });
                    }}
                  />
                  <span>
                    <strong>{pack.title}</strong>{" "}
                    {pack.mandatory ? <Badge tone="accent">always on</Badge> : undefined}
                    <span className="welcome-option__desc">{pack.description}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <div className="welcome-step__actions">
            <Button
              variant="primary"
              disabled={!isOwner || savingPacks}
              onClick={() => void saveRulePacks()}
            >
              {savingPacks ? "Saving…" : "Save rule packs"}
            </Button>
            <Button
              variant="secondary"
              disabled={startingBootstrap || !state.bootstrapAvailable || enabledRepos.length === 0}
              onClick={() => void startBootstrap()}
            >
              {startingBootstrap ? "Starting…" : "Start review-history learning"}
            </Button>
            <span role="status" className="muted">
              {[packMessage, bootstrapMessage].filter(Boolean).join(" · ")}
            </span>
          </div>
          {state.bootstrapRefusal === undefined ? undefined : (
            <p className="callout">{state.bootstrapRefusal}</p>
          )}
          {state.bootstraps.length === 0 ? undefined : (
            <ul className="welcome-bootstraps">
              {state.bootstraps.map((bootstrap) => (
                <li key={bootstrap.id} className="welcome-bootstraps__item">
                  <strong>{bootstrap.repo}</strong>
                  <Badge tone={bootstrapTone(bootstrap.status)}>{bootstrap.status}</Badge>
                  <span className="muted">
                    {`${bootstrap.prsRead} PRs read · ${bootstrap.proposed} proposed · ${when(bootstrap.createdAt)}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>

      <Section
        title="4. Trigger a sample review"
        description="Kick off an immediate review on an open pull request in your enabled repositories."
      >
        <div className="card welcome-step">
          {state.candidateOpenPulls.length === 0 ? (
            <EmptyState title="No open pull requests synced yet">
              Open a pull request (or push a commit to an existing PR) in one of your enabled
              repositories and LGTMoose will review it automatically—or return here to trigger a
              sample run.
            </EmptyState>
          ) : (
            <>
              <div className="welcome-list">
                {state.candidateOpenPulls.map((pr) => {
                  const key = `${pr.repo}#${pr.prNumber}`;
                  return (
                    <label key={key} className="welcome-option">
                      <input
                        type="radio"
                        name="sample-pr"
                        value={key}
                        checked={selectedPull === key}
                        disabled={triggeringSample}
                        onChange={() => setSelectedPull(key)}
                      />
                      <span>
                        <strong>{`${pr.repo} #${pr.prNumber}`}</strong>
                        <span className="muted">{` · opened by ${pr.author} · ${when(pr.updatedAt)}`}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className="welcome-step__actions">
                <Button
                  variant="primary"
                  disabled={triggeringSample || selectedPull === ""}
                  onClick={() => void triggerSampleReview()}
                >
                  {triggeringSample ? "Triggering…" : "Trigger sample review"}
                </Button>
                <span role="status" className="muted">
                  {sampleMessage}
                </span>
              </div>
            </>
          )}
          {state.lastSampleReview === undefined ? undefined : (
            <p className="welcome-sample-link">
              Latest sample review:{" "}
              <A href={state.lastSampleReview.prUrl} rel="noopener noreferrer">
                {`${state.lastSampleReview.repo} #${state.lastSampleReview.prNumber}`}
              </A>
            </p>
          )}
          <div className="welcome-step__actions">
            <RouteLink route={{ page: "overview" }}>Go to Overview</RouteLink>
          </div>
        </div>
      </Section>
    </>
  );
}
