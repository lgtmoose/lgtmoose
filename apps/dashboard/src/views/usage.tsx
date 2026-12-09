import type { ReactNode } from "react";
import { api } from "../api.js";
import { Table } from "../components.js";
import { count, money, percent, when } from "../format.js";
import type { Cooldown, ProviderUse, Spend } from "../types.js";

export interface UsageData {
  days: number;
  providers: ProviderUse[];
  cooldowns: Cooldown[];
  spend: Spend;
}

export function loadUsage(): Promise<UsageData> {
  return api<UsageData>("/api/usage");
}

/** Provider use over the last days, this month's spend, and providers sitting out. */
export function Usage({ days, providers, cooldowns, spend }: UsageData): ReactNode {
  return (
    <>
      <h1>Provider usage</h1>
      <p className="muted">{`Review batches in your repositories over the last ${days} days.`}</p>
      {providers.length === 0 ? (
        <p className="muted">No provider use yet.</p>
      ) : (
        <Table
          headings={[
            "Provider",
            "Batches",
            "Input tokens",
            "Output tokens",
            "Cost",
            "Limit hits",
            "Fell back",
          ]}
          rows={providers.map((use) => [
            use.providerId,
            count(use.batches),
            count(use.inputTokens),
            count(use.outputTokens),
            money(use.costUsd),
            <span className={use.limitHits > 0 ? "sev-should_fix" : ""}>
              {count(use.limitHits)}
            </span>,
            count(use.fallbacks),
          ])}
        />
      )}
      <SpendSection spend={spend} />
      <h2>Sitting out now</h2>
      <p className="muted">
        Providers skipped by every review after a rate limit, a used-up plan or a rejected
        credential.
      </p>
      {cooldowns.length === 0 ? (
        <p className="muted">None: every provider is available.</p>
      ) : (
        <Table
          headings={["Provider", "Until", "Why"]}
          rows={cooldowns.map((cooldown) => [
            cooldown.providerId,
            when(cooldown.until),
            cooldown.reason,
          ])}
        />
      )}
    </>
  );
}

/** Spend this month against the caps: a share of a cap, or just the amount without one. */
function SpendSection({ spend }: { spend: Spend }): ReactNode {
  const { caps } = spend;
  const against = (usd: number, cap: number | undefined) =>
    cap === undefined
      ? money(usd)
      : `${money(usd)} of ${money(cap)} (${percent(cap > 0 ? usd / cap : 1)})`;
  const perPr = [
    ...(caps.prCostPerDayUsd === undefined ? [] : [`${money(caps.prCostPerDayUsd)} a day`]),
    ...(caps.prRunsPerDay === undefined ? [] : [`${count(caps.prRunsPerDay)} runs a day`]),
  ];
  return (
    <>
      <h2>{`Spend in ${spend.month}`}</h2>
      <p className="muted">
        {`Estimated model cost, from each batch's tokens at its tier's price (UTC month). ${
          perPr.length === 0 ? "No per-PR cap." : `Per PR: ${perPr.join(", ")}.`
        } A repository's .lgtmoose.yaml can lower its own caps; those aren't shown.`}
      </p>
      {spend.deploymentUsd === undefined ? undefined : (
        <p>{`The whole deployment: ${against(spend.deploymentUsd, caps.monthlyUsd)}.`}</p>
      )}
      {spend.repos.length === 0 ? (
        <p className="muted">No spend in your repositories this month.</p>
      ) : (
        <Table
          headings={["Repository", "This month"]}
          rows={spend.repos.map((entry) => [
            entry.repo,
            against(entry.usd, caps.perRepoMonthlyUsd),
          ])}
        />
      )}
    </>
  );
}
