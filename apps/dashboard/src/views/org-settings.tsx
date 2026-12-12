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
import { Badge, Button, Card, Select, Switch, TextField } from "../ui/kit.js";

/**
 * Owner-only Cloud Organization Settings sections (`NIC-1566`), mounted inside Settings in
 * multi-tenant Cloud mode:
 * - Repositories in scope (`tenant_repositories.enabled`)
 * - Organization rule packs (`onboarding.rulepacks`, shared with `#/welcome`)
 * - Linear ticket integration (`lin_api_...` + team keys, masked non-secret display only)
 * - Spend & overage caps (`tenants.limits`)
 * - Plan & billing link
 * - Organization members & roles (sole-owner demotion guarded server-side)
 */

export const ORG_SETTINGS_TOC = [
  { id: "settings-org-repos", label: "Repositories" },
  { id: "settings-org-rulepacks", label: "Rule packs" },
  { id: "settings-org-linear", label: "Linear tickets" },
  { id: "settings-org-spend", label: "Spend & overage" },
  { id: "settings-org-billing", label: "Plan & billing" },
  { id: "settings-org-members", label: "Members & roles" },
] as const;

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

export function OrgSettingsSections({
  initial,
  loadError,
  onTicketsChanged,
}: {
  initial?: OrgSettingsState | undefined;
  loadError?: string | undefined;
  onTicketsChanged?: () => Promise<void> | void;
}): ReactNode {
  const [state, setState] = useState<OrgSettingsState | undefined>(initial);
  const [repoEnabled, setRepoEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(initial?.repositories.map((item) => [item.repo, item.enabled]) ?? []),
  );
  const [selectedPacks, setSelectedPacks] = useState<Set<string>>(
    () => new Set(initial?.selectedRulePacks ?? []),
  );
  const [linearApiKey, setLinearApiKey] = useState("");
  const [linearTeamKeys, setLinearTeamKeys] = useState(
    () => initial?.tickets.linear.teamKeys.join(", ") ?? "",
  );
  const [monthlyUsd, setMonthlyUsd] = useState(() =>
    initial?.spend.monthlyUsd === undefined ? "" : String(initial.spend.monthlyUsd),
  );
  const [perRepoMonthlyUsd, setPerRepoMonthlyUsd] = useState(() =>
    initial?.spend.perRepoMonthlyUsd === undefined ? "" : String(initial.spend.perRepoMonthlyUsd),
  );
  const [overageCapUsd, setOverageCapUsd] = useState(() =>
    initial?.spend.overageCapUsd === undefined ? "" : String(initial.spend.overageCapUsd),
  );
  const [overageEnabled, setOverageEnabled] = useState(
    () => initial?.spend.overageEnabled === true,
  );
  const [busyKey, setBusyKey] = useState<string | undefined>();
  const [repoMsg, setRepoMsg] = useState("");
  const [packMsg, setPackMsg] = useState("");
  const [linearMsg, setLinearMsg] = useState("");
  const [spendMsg, setSpendMsg] = useState("");
  const [memberMsg, setMemberMsg] = useState("");

  function syncState(next: OrgSettingsState): void {
    setState(next);
    setRepoEnabled(Object.fromEntries(next.repositories.map((item) => [item.repo, item.enabled])));
    setSelectedPacks(new Set(next.selectedRulePacks));
    setLinearTeamKeys(next.tickets.linear.teamKeys.join(", "));
    setMonthlyUsd(next.spend.monthlyUsd === undefined ? "" : String(next.spend.monthlyUsd));
    setPerRepoMonthlyUsd(
      next.spend.perRepoMonthlyUsd === undefined ? "" : String(next.spend.perRepoMonthlyUsd),
    );
    setOverageCapUsd(
      next.spend.overageCapUsd === undefined ? "" : String(next.spend.overageCapUsd),
    );
    setOverageEnabled(next.spend.overageEnabled === true);
  }

  if (loadError !== undefined) {
    return (
      <Card id="settings-org-repos" title="Organization settings">
        <p role="alert" className="byo-item__error">
          {loadError}
        </p>
      </Card>
    );
  }
  if (state === undefined) return undefined;

  async function saveRepositories(): Promise<void> {
    if (state === undefined || state.repositories.length === 0) return;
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
        setRepoMsg(responseError(res.status, res.body, "Could not save repositories"));
        return;
      }
      syncState(res.body as unknown as OrgSettingsState);
      setRepoMsg("Saved repositories in scope.");
    } catch (error) {
      setRepoMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveRulePacks(): Promise<void> {
    setBusyKey("rulepacks");
    setPackMsg("");
    try {
      const res = await post("/api/org/settings/rule-packs", {
        rulepacks: [...selectedPacks],
      });
      if (res.status >= 400) {
        setPackMsg(responseError(res.status, res.body, "Could not save rule packs"));
        return;
      }
      const next = res.body.state as OrgSettingsState | undefined;
      if (next !== undefined) syncState(next);
      setPackMsg("Saved default rule packs.");
    } catch (error) {
      setPackMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveLinear(): Promise<void> {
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
        setLinearMsg(responseError(res.status, res.body, "Could not save Linear credentials"));
        return;
      }
      setLinearApiKey("");
      syncState(res.body as unknown as OrgSettingsState);
      setLinearMsg("Saved encrypted Linear credentials.");
      await onTicketsChanged?.();
    } catch (error) {
      setLinearMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function removeLinear(): Promise<void> {
    setBusyKey("linear-remove");
    setLinearMsg("");
    try {
      const res = await post("/api/org/settings/tickets/linear/remove", {});
      if (res.status >= 400) {
        setLinearMsg(responseError(res.status, res.body, "Could not remove Linear credentials"));
        return;
      }
      setLinearApiKey("");
      syncState(res.body as unknown as OrgSettingsState);
      setLinearMsg("Removed Linear credentials.");
      await onTicketsChanged?.();
    } catch (error) {
      setLinearMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function saveSpendCaps(): Promise<void> {
    const monthly = parseCapDraft(monthlyUsd);
    const perRepo = parseCapDraft(perRepoMonthlyUsd);
    const overage = parseCapDraft(overageCapUsd);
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
        setSpendMsg(responseError(res.status, res.body, "Could not update spend caps"));
        return;
      }
      syncState(res.body as unknown as OrgSettingsState);
      setSpendMsg("Saved organization spend caps.");
    } catch (error) {
      setSpendMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  async function changeMemberRole(
    member: OrgSettingsMemberView,
    role: "owner" | "member",
  ): Promise<void> {
    setBusyKey(`member:${member.id}`);
    setMemberMsg("");
    try {
      const res = await post("/api/org/settings/members", {
        memberId: member.id,
        role,
      });
      if (res.status >= 400) {
        setMemberMsg(responseError(res.status, res.body, "Could not update member role"));
        return;
      }
      syncState(res.body as unknown as OrgSettingsState);
      setMemberMsg(`Updated ${member.login} to ${role}.`);
    } catch (error) {
      setMemberMsg(errorText(error));
    } finally {
      setBusyKey(undefined);
    }
  }

  const linear: OrgSettingsLinearTicketView = state.tickets.linear;

  return (
    <>
      <Card
        id="settings-org-repos"
        title="Repositories in scope"
        description="Choose which installed repositories LGTMoose monitors and reviews automatically."
      >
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
      </Card>

      <Card
        id="settings-org-rulepacks"
        title="Rule packs"
        description="Organization-wide review rule packs applied whenever a repository's .lgtmoose.yaml leaves rulepacks unset."
      >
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
      </Card>

      <Card
        id="settings-org-linear"
        title="Ticket provider (Linear)"
        description="Connect a KMS-sealed Linear API key so LGTMoose verifies PR changes against linked issues."
      >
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
              onChange={(event) => setLinearTeamKeys(event.target.value)}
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
      </Card>

      <Card
        id="settings-org-spend"
        title="Spend & overage caps"
        description={`Set monthly, per-repository, and opt-in pay-as-you-go overage USD guardrails ($${state.spend.overageUnitPriceUsd.toFixed(2)}/unit).`}
      >
        <div className="org-stack">
          <div className="byo-form__row">
            <Switch
              label="Allow pay-as-you-go overage"
              checked={overageEnabled}
              disabled={busyKey !== undefined}
              onChange={(checked) => setOverageEnabled(checked)}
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
                value={monthlyUsd}
                placeholder="150"
                disabled={busyKey !== undefined}
                onChange={(event) => setMonthlyUsd(event.target.value)}
              />
            </div>
            <div className="byo-form__row">
              <label htmlFor="org-repo-cap" className="byo-form__label">
                Per-repo monthly cap (USD)
              </label>
              <TextField
                id="org-repo-cap"
                value={perRepoMonthlyUsd}
                placeholder="50"
                disabled={busyKey !== undefined}
                onChange={(event) => setPerRepoMonthlyUsd(event.target.value)}
              />
            </div>
            <div className="byo-form__row">
              <label htmlFor="org-overage-cap" className="byo-form__label">
                Overage cap (USD)
              </label>
              <TextField
                id="org-overage-cap"
                value={overageCapUsd}
                placeholder="100"
                disabled={busyKey !== undefined}
                onChange={(event) => setOverageCapUsd(event.target.value)}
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
      </Card>

      <Card
        id="settings-org-billing"
        title="Plan & billing"
        description="Active subscription tier and billing portal for this organization."
      >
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
      </Card>

      <Card
        id="settings-org-members"
        title="Members & roles"
        description="Dashboard access roles for verified organization members. The last remaining owner cannot be demoted."
      >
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
      </Card>
    </>
  );
}
