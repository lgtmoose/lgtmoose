import { useState, type ReactNode } from "react";
import { errorText, post } from "../api.js";
import { A, Table } from "../components.js";
import { when } from "../format.js";
import type {
  OrgSettingsLinearTicketView,
  OrgSettingsMemberView,
  OrgSettingsRepositoryItem,
  OrgSettingsState,
} from "../types.js";
import { Badge, Button, Select, Switch, TextField } from "../ui/kit.js";
import { cardText, FormState, FoundCard, type Cards, type CardText } from "./settings-sections.js";

/**
 * Owner-only Cloud Organization Settings (`NIC-1566`), cards in several of Settings' sections in
 * multi-tenant Cloud mode:
 * - Repositories in scope (`tenant_repositories.enabled`)
 * - Organization rule packs (`onboarding.rulepacks`, shared with `/welcome`)
 * - Linear ticket integration (`lin_api_...` + team keys, masked non-secret display only)
 * - Spend & overage caps (`tenants.limits`)
 * - Plan & billing link
 * - Organization members & roles (sole-owner demotion guarded server-side)
 */

function responseError(status: number, body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === "string" ? body.error : `${fallback} (HTTP ${status}).`;
}

function parseCapDraft(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return "invalid";
  return num;
}

/** The spend card's fields, as they're typed. */
interface SpendFields {
  monthlyUsd: string;
  perRepoMonthlyUsd: string;
  overageCapUsd: string;
  overageEnabled: boolean;
}

function spendFields({ spend }: OrgSettingsState): SpendFields {
  return {
    monthlyUsd: String(spend.monthlyUsd ?? ""),
    perRepoMonthlyUsd: String(spend.perRepoMonthlyUsd ?? ""),
    overageCapUsd: String(spend.overageCapUsd ?? ""),
    overageEnabled: spend.overageEnabled === true,
  };
}

/** The sections of Settings that have some of the organization's cards. */
type OrgSection = "repositories" | "spend" | "tickets" | "access";

type CardId = "repos" | "packs" | "linear" | "spend" | "billing" | "members";

/** What each card says it's for. */
const CARDS = {
  repos: {
    title: "Repositories in scope",
    description: "Choose which installed repositories LGTMoose monitors and reviews automatically.",
  },
  packs: {
    title: "Rule packs",
    description:
      "Organization-wide review rule packs applied whenever a repository's .lgtmoose.yaml leaves rulepacks unset.",
  },
  linear: {
    title: "Ticket provider (Linear)",
    description:
      "Connect a KMS-sealed Linear API key so LGTMoose verifies PR changes against linked issues.",
    fields: "Linear API key. Team keys (comma-separated, optional).",
  },
  spend: {
    title: "Spend & overage caps",
    description: "Set monthly, per-repository, and opt-in pay-as-you-go overage USD guardrails.",
    fields:
      "Allow pay-as-you-go overage. Monthly spend cap (USD). Per-repo monthly cap (USD). Overage cap (USD).",
  },
  billing: {
    title: "Plan & billing",
    description: "Active subscription tier and billing portal for this organization.",
  },
  members: {
    title: "Members & roles",
    description:
      "Dashboard access roles for verified organization members. The last remaining owner cannot be demoted.",
  },
} satisfies Record<CardId, CardText>;

/**
 * The organization's cards, by the section of Settings each is in; none without `initial`. They
 * share one state, since every save answers with all of it, and one is saved at a time.
 */
export function useOrgSettings({
  initial,
  onTicketsChanged,
}: {
  initial?: OrgSettingsState | undefined;
  onTicketsChanged?: () => Promise<void> | void;
}): Readonly<Record<OrgSection, Cards>> | undefined {
  const [state, setState] = useState<OrgSettingsState | undefined>(initial);
  // What's been edited and not saved, apart from `state`: a card's save empties only its own.
  const [repoEnabled, setRepoEnabled] = useState<Record<string, boolean>>({});
  const [packsDraft, setPacksDraft] = useState<ReadonlySet<string>>();
  const [linearApiKey, setLinearApiKey] = useState("");
  const [teamKeysDraft, setTeamKeysDraft] = useState<string>();
  const [spendDraft, setSpendDraft] = useState<Partial<SpendFields>>({});
  const [busyKey, setBusyKey] = useState<string | undefined>();
  const [repoMsg, setRepoMsg] = useState("");
  const [packMsg, setPackMsg] = useState("");
  const [linearMsg, setLinearMsg] = useState("");
  const [spendMsg, setSpendMsg] = useState("");
  const [memberMsg, setMemberMsg] = useState("");
  /** Why each card's last change wasn't made. */
  const [refused, setRefused] = useState<Partial<Record<CardId, { text: string }>>>({});

  if (state === undefined) return undefined;
  const selectedPacks = packsDraft ?? new Set(state.selectedRulePacks);
  const linearTeamKeys = teamKeysDraft ?? state.tickets.linear.teamKeys.join(", ");
  const spend: SpendFields = { ...spendFields(state), ...spendDraft };
  const { overageEnabled } = spend;
  const setSpend = (edited: Partial<SpendFields>) =>
    setSpendDraft((now) => ({ ...now, ...edited }));

  const refuse = (card: CardId, say: (text: string) => void, text: string): void => {
    say(text);
    setRefused((now) => ({ ...now, [card]: { text } }));
  };
  /** As a card asks again. */
  const forget = (card: CardId): void => setRefused((now) => ({ ...now, [card]: undefined }));
  /** Tells the section around a card about it. */
  const formState = (card: CardId, unsaved: boolean): ReactNode => (
    <FormState unsaved={unsaved} problem={refused[card]} />
  );

  async function saveRepositories(): Promise<void> {
    if (state === undefined || state.repositories.length === 0) return;
    forget("repos");
    setBusyKey("repos");
    setRepoMsg("");
    try {
      const payload: { repo: string; enabled: boolean }[] = state.repositories.map(
        (item: OrgSettingsRepositoryItem) => ({
          repo: item.repo,
          enabled: repoEnabled[item.repo] ?? item.enabled,
        }),
      );
      const res = await post("/api/org/settings/repositories", { repositories: payload });
      if (res.status >= 400) {
        refuse(
          "repos",
          setRepoMsg,
          responseError(res.status, res.body, "Could not save repositories"),
        );
        return;
      }
      setState(res.body as unknown as OrgSettingsState);
      setRepoEnabled({});
      setRepoMsg("Saved repositories in scope.");
    } catch (error) {
      refuse("repos", setRepoMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveRulePacks(): Promise<void> {
    forget("packs");
    setBusyKey("rulepacks");
    setPackMsg("");
    try {
      const res = await post("/api/org/settings/rule-packs", {
        rulepacks: [...selectedPacks],
      });
      if (res.status >= 400) {
        refuse(
          "packs",
          setPackMsg,
          responseError(res.status, res.body, "Could not save rule packs"),
        );
        return;
      }
      const next = res.body.state as OrgSettingsState | undefined;
      if (next !== undefined) setState(next);
      setPacksDraft(undefined);
      setPackMsg("Saved default rule packs.");
    } catch (error) {
      refuse("packs", setPackMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveLinear(): Promise<void> {
    forget("linear");
    if (linearApiKey.trim() === "") {
      setLinearMsg("Enter a Linear API key starting with lin_api_.");
      return;
    }
    setBusyKey("linear");
    setLinearMsg("");
    try {
      const teamKeys = linearTeamKeys
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      const res = await post("/api/org/settings/tickets/linear", {
        apiKey: linearApiKey.trim(),
        teamKeys,
      });
      if (res.status >= 400) {
        refuse(
          "linear",
          setLinearMsg,
          responseError(res.status, res.body, "Could not save Linear credentials"),
        );
        return;
      }
      setLinearApiKey("");
      setTeamKeysDraft(undefined);
      setState(res.body as unknown as OrgSettingsState);
      setLinearMsg("Saved encrypted Linear credentials.");
      await onTicketsChanged?.();
    } catch (error) {
      refuse("linear", setLinearMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function removeLinear(): Promise<void> {
    forget("linear");
    setBusyKey("linear-remove");
    setLinearMsg("");
    try {
      const res = await post("/api/org/settings/tickets/linear/remove", {});
      if (res.status >= 400) {
        refuse(
          "linear",
          setLinearMsg,
          responseError(res.status, res.body, "Could not remove Linear credentials"),
        );
        return;
      }
      setLinearApiKey("");
      setTeamKeysDraft(undefined);
      setState(res.body as unknown as OrgSettingsState);
      setLinearMsg("Removed Linear credentials.");
      await onTicketsChanged?.();
    } catch (error) {
      refuse("linear", setLinearMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveSpendCaps(): Promise<void> {
    forget("spend");
    const monthly = parseCapDraft(spend.monthlyUsd);
    const perRepo = parseCapDraft(spend.perRepoMonthlyUsd);
    const overage = parseCapDraft(spend.overageCapUsd);
    if (monthly === "invalid" || perRepo === "invalid" || overage === "invalid") {
      setSpendMsg("Spend and overage caps must be non-negative numbers (or blank to unset).");
      return;
    }
    setBusyKey("spend");
    setSpendMsg("");
    try {
      const res = await post("/api/org/settings/spend", {
        monthlyUsd: monthly,
        perRepoMonthlyUsd: perRepo,
        overageCapUsd: overage,
        overageEnabled,
      });
      if (res.status >= 400) {
        refuse(
          "spend",
          setSpendMsg,
          responseError(res.status, res.body, "Could not update spend caps"),
        );
        return;
      }
      setState(res.body as unknown as OrgSettingsState);
      setSpendDraft({});
      setSpendMsg("Saved organization spend caps.");
    } catch (error) {
      refuse("spend", setSpendMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function changeMemberRole(
    member: OrgSettingsMemberView,
    role: "owner" | "member",
  ): Promise<void> {
    forget("members");
    setBusyKey(`member:${member.id}`);
    setMemberMsg("");
    try {
      const res = await post("/api/org/settings/members", {
        memberId: member.id,
        role,
      });
      if (res.status >= 400) {
        refuse(
          "members",
          setMemberMsg,
          responseError(res.status, res.body, "Could not update member role"),
        );
        return;
      }
      setState(res.body as unknown as OrgSettingsState);
      setMemberMsg(`Updated ${member.login} to ${role}.`);
    } catch (error) {
      refuse("members", setMemberMsg, errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  const linear: OrgSettingsLinearTicketView = state.tickets.linear;

  const packsEdited =
    packsDraft !== undefined &&
    (packsDraft.size !== state.selectedRulePacks.length ||
      state.selectedRulePacks.some((id) => !packsDraft.has(id)));
  const stored = spendFields(state);
  const spendCard = {
    ...CARDS.spend,
    description: `${CARDS.spend.description.slice(0, -1)} ($${state.spend.overageUnitPriceUsd.toFixed(2)}/unit).`,
  };
  const content: Record<OrgSection, ReactNode> = {
    repositories: (
      <>
        <FoundCard {...CARDS.repos}>
          {formState(
            "repos",
            state.repositories.some(
              ({ repo, enabled }) => (repoEnabled[repo] ?? enabled) !== enabled,
            ),
          )}
          {state.repositories.length === 0 ? (
            <p className="muted">No repositories synced from the GitHub App installation yet.</p>
          ) : (
            <div className="org-stack">
              <div className="welcome-list">
                {state.repositories.map((item) => {
                  const checked = repoEnabled[item.repo] ?? item.enabled;
                  return (
                    <label key={item.repo} className="welcome-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busyKey !== undefined}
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
                  disabled={busyKey !== undefined}
                  onClick={() => void saveRepositories()}
                >
                  {busyKey === "repos" ? "Saving…" : "Save repositories"}
                </Button>
                <span role="status" className="muted">
                  {repoMsg}
                </span>
              </div>
            </div>
          )}
        </FoundCard>

        <FoundCard {...CARDS.packs}>
          {formState("packs", packsEdited)}
          <div className="org-stack">
            <div className="welcome-list">
              {state.availableRulePacks.map((pack) => {
                const checked = pack.mandatory || selectedPacks.has(pack.id);
                return (
                  <label key={pack.id} className="welcome-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={pack.mandatory || busyKey !== undefined}
                      onChange={(event) => {
                        if (pack.mandatory) return;
                        const isChecked = event.target.checked;
                        const next = new Set(selectedPacks);
                        if (isChecked) next.add(pack.id);
                        else next.delete(pack.id);
                        setPacksDraft(next);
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
                disabled={busyKey !== undefined}
                onClick={() => void saveRulePacks()}
              >
                {busyKey === "rulepacks" ? "Saving…" : "Save rule packs"}
              </Button>
              <span role="status" className="muted">
                {packMsg}
              </span>
            </div>
          </div>
        </FoundCard>
      </>
    ),
    tickets: (
      <>
        <FoundCard {...CARDS.linear}>
          {formState(
            "linear",
            linearApiKey !== "" || linearTeamKeys !== linear.teamKeys.join(", "),
          )}
          <div className="org-stack">
            <div className="byo-item__title-row">
              <Badge tone={linear.configured ? "accent" : "neutral"}>
                {linear.configured ? "active" : linear.status}
              </Badge>
              {linear.keyLast4 === undefined ? (
                <span className="muted">No Linear API key stored.</span>
              ) : (
                <code className="byo-fingerprint">{`lin_api_...${linear.keyLast4}`}</code>
              )}
              {linear.teamKeys.length === 0 ? undefined : (
                <span className="muted">{`Teams: ${linear.teamKeys.join(", ")}`}</span>
              )}
            </div>
            <div className="byo-form__row">
              <label htmlFor="linear-api-key" className="byo-form__label">
                Linear API key
              </label>
              <input
                id="linear-api-key"
                type="password"
                className="field"
                value={linearApiKey}
                autoComplete="off"
                placeholder="lin_api_..."
                disabled={busyKey !== undefined}
                onChange={(event) => setLinearApiKey(event.target.value)}
              />
            </div>
            <div className="byo-form__row">
              <label htmlFor="linear-team-keys" className="byo-form__label">
                Team keys (comma-separated, optional)
              </label>
              <TextField
                id="linear-team-keys"
                value={linearTeamKeys}
                placeholder="ENG, PLATFORM"
                disabled={busyKey !== undefined}
                onChange={(event) => setTeamKeysDraft(event.target.value)}
              />
            </div>
            <div className="welcome-step__actions">
              <Button
                variant="primary"
                disabled={busyKey !== undefined}
                onClick={() => void saveLinear()}
              >
                {busyKey === "linear" ? "Saving…" : "Save Linear credentials"}
              </Button>
              {linear.configured ? (
                <Button
                  variant="danger"
                  disabled={busyKey !== undefined}
                  onClick={() => void removeLinear()}
                >
                  {busyKey === "linear-remove" ? "Removing…" : "Remove Linear credentials"}
                </Button>
              ) : undefined}
              <span role="status" className="muted">
                {linearMsg}
              </span>
            </div>
          </div>
        </FoundCard>
      </>
    ),
    spend: (
      <>
        <FoundCard {...spendCard}>
          {formState(
            "spend",
            spend.monthlyUsd !== stored.monthlyUsd ||
              spend.perRepoMonthlyUsd !== stored.perRepoMonthlyUsd ||
              spend.overageCapUsd !== stored.overageCapUsd ||
              overageEnabled !== stored.overageEnabled,
          )}
          <div className="org-stack">
            <div className="byo-form__row">
              <Switch
                label="Allow pay-as-you-go overage"
                checked={overageEnabled}
                disabled={busyKey !== undefined}
                onChange={(checked) => setSpend({ overageEnabled: checked })}
              />
              <span className="muted">
                {overageEnabled
                  ? "Reviews past your included monthly/burst allowance continue up to your hard monthly overage cap."
                  : "Off by default: reviews pause in the priority queue when included monthly or working-day burst allowance runs out."}
              </span>
            </div>
            <div className="org-caps-grid">
              <div className="byo-form__row">
                <label htmlFor="org-monthly-cap" className="byo-form__label">
                  Monthly spend cap (USD)
                </label>
                <TextField
                  id="org-monthly-cap"
                  value={spend.monthlyUsd}
                  placeholder="150"
                  disabled={busyKey !== undefined}
                  onChange={(event) => setSpend({ monthlyUsd: event.target.value })}
                />
              </div>
              <div className="byo-form__row">
                <label htmlFor="org-repo-cap" className="byo-form__label">
                  Per-repo monthly cap (USD)
                </label>
                <TextField
                  id="org-repo-cap"
                  value={spend.perRepoMonthlyUsd}
                  placeholder="50"
                  disabled={busyKey !== undefined}
                  onChange={(event) => setSpend({ perRepoMonthlyUsd: event.target.value })}
                />
              </div>
              <div className="byo-form__row">
                <label htmlFor="org-overage-cap" className="byo-form__label">
                  Overage cap (USD)
                </label>
                <TextField
                  id="org-overage-cap"
                  value={spend.overageCapUsd}
                  placeholder="100"
                  disabled={busyKey !== undefined}
                  onChange={(event) => setSpend({ overageCapUsd: event.target.value })}
                />
              </div>
            </div>
            <div className="welcome-step__actions">
              <Button
                variant="primary"
                disabled={busyKey !== undefined}
                onClick={() => void saveSpendCaps()}
              >
                {busyKey === "spend" ? "Saving…" : "Save spend caps"}
              </Button>
              <span role="status" className="muted">
                {spendMsg}
              </span>
            </div>
          </div>
        </FoundCard>

        <FoundCard {...CARDS.billing}>
          <div className="org-plan-row">
            <div className="byo-item__title-row">
              <strong>{state.organization.login}</strong>
              <Badge tone="accent">{state.organization.plan}</Badge>
              <Badge tone="neutral">{state.organization.status}</Badge>
            </div>
            {state.organization.billingUrl === undefined ? (
              <span className="muted">
                Billing portal link managed via your organization invoice.
              </span>
            ) : (
              <A href={state.organization.billingUrl} rel="noopener noreferrer">
                Manage plan &amp; billing
              </A>
            )}
          </div>
        </FoundCard>
      </>
    ),
    access: (
      <>
        <FoundCard {...CARDS.members}>
          {formState("members", false)}
          {state.members.length === 0 ? (
            <p className="muted">No organization members recorded yet.</p>
          ) : (
            <div className="org-stack">
              <Table
                headings={["Member", "GitHub role", "Dashboard role", "Last active"]}
                rows={state.members.map((member) => [
                  <strong>{member.login}</strong>,
                  <Badge tone="neutral">{member.githubRole}</Badge>,
                  <Select
                    label={`Dashboard role for ${member.login}`}
                    value={member.dashboardRole}
                    disabled={busyKey !== undefined}
                    options={[
                      { value: "owner", label: "Owner" },
                      { value: "member", label: "Member" },
                    ]}
                    onChange={(nextRole) => {
                      if (nextRole === "owner" || nextRole === "member") {
                        void changeMemberRole(member, nextRole);
                      }
                    }}
                  />,
                  when(member.lastSeenAt),
                ])}
              />
              <span role="status" className="muted">
                {memberMsg}
              </span>
            </div>
          )}
        </FoundCard>
      </>
    ),
  };
  const section = (id: OrgSection, ...cards: CardText[]): Cards => ({
    texts: cards.map(cardText),
    content: content[id],
  });
  return {
    repositories: section("repositories", CARDS.repos, CARDS.packs),
    spend: section("spend", spendCard, CARDS.billing),
    tickets: section("tickets", CARDS.linear),
    access: section("access", CARDS.members),
  };
}
