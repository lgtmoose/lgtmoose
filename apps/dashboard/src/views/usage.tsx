import type { ReactNode } from "react";
import { api } from "../api.js";
import { PriceWarnings, Table } from "../components.js";
import { count, money, payerLabel, percent, when } from "../format.js";
import type { Cooldown, ProviderUse, Spend } from "../types.js";
import { Badge, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { Meter } from "../ui/meter.js";
import { Section } from "../ui/section.js";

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
      <PageHeader
        title="Provider usage"
        description={`Review batches in your repositories over the last ${days} days.`}
      />
      <SpendSection spend={spend} />
      <Section
        title="Providers"
        description="Each cost is an estimate at the configured tier prices (Claude's list prices by default), whoever pays. A person's plan use counts against that plan's limits, and any usage the plan itself bills."
      >
        {providers.length === 0 ? (
          <EmptyState title="No provider use yet" />
        ) : (
          <Table
            headings={[
              "Provider",
              "Paid by",
              "Batches",
              "Input tokens",
              "Output tokens",
              "Est. cost",
              "Limit hits",
              "Fell back",
            ]}
            rows={providers.map((use) => [
              <strong>{use.providerId}</strong>,
              <Badge>{payerLabel(use.payer)}</Badge>,
              count(use.batches),
              count(use.inputTokens),
              count(use.outputTokens),
              money(use.costUsd),
              use.limitHits > 0 ? (
                <Badge tone="warning">{count(use.limitHits)}</Badge>
              ) : (
                count(use.limitHits)
              ),
              count(use.fallbacks),
            ])}
          />
        )}
      </Section>
      <Section
        title="Sitting out now"
        description="Providers skipped by every review after a rate limit, a used-up plan or a rejected credential."
      >
        {cooldowns.length === 0 ? (
          <EmptyState title="None">Every provider is available.</EmptyState>
        ) : (
          <Table
            headings={["Provider", "Until", "Why"]}
            rows={cooldowns.map((cooldown) => [
              <strong>{cooldown.providerId}</strong>,
              when(cooldown.until),
              <Badge tone="warning">{cooldown.reason}</Badge>,
            ])}
          />
        )}
      </Section>
    </>
  );
}

/** A share of a cap, as the meter shows it: a cap of 0 is used up. */
function shareOf(usd: number, cap: number): number {
  return cap > 0 ? usd / cap : 1;
}

/** An amount against its cap, with a meter; just the amount without one. */
function Against({ usd, cap }: { usd: number; cap: number | undefined }): ReactNode {
  if (cap === undefined) return money(usd);
  const share = shareOf(usd, cap);
  return (
    <span className="against">
      <Meter share={share} label={`${percent(share)} of the cap`} />
      <span>{`${money(usd)} of ${money(cap)} (${percent(share)})`}</span>
    </span>
  );
}

/** The whole deployment's spend this month, for an owner: a card with a meter against its cap. */
function DeploymentSpend({ usd, cap }: { usd: number; cap: number | undefined }): ReactNode {
  const share = cap === undefined ? undefined : shareOf(usd, cap);
  return (
    <Card>
      <p className="stat__label">The whole deployment</p>
      <p className="stat__value">{money(usd)}</p>
      {share === undefined ? (
        <p className="stat__caption">No monthly cap.</p>
      ) : (
        <>
          <Meter share={share} label={`${percent(share)} of the monthly cap`} />
          <p className="stat__caption">{`${percent(share)} of ${money(cap)}`}</p>
        </>
      )}
    </Card>
  );
}

/** Spend this month against the caps: a share of a cap, or just the amount without one. */
function SpendSection({ spend }: { spend: Spend }): ReactNode {
  const { caps } = spend;
  const perPr = [
    ...(caps.prCostPerDayUsd === undefined ? [] : [`${money(caps.prCostPerDayUsd)} a day`]),
    ...(caps.prRunsPerDay === undefined ? [] : [`${count(caps.prRunsPerDay)} runs a day`]),
  ];
  return (
    <Section
      title={`Spend in ${spend.month}`}
      description={`Estimated model cost, from each batch's tokens at its tier's price (UTC month). ${
        perPr.length === 0 ? "No per-PR cap." : `Per PR: ${perPr.join(", ")}.`
      } A repository's .lgtmoose.yaml can lower its own caps; those aren't shown.`}
    >
      <PriceWarnings warnings={spend.priceWarnings ?? []} />
      {spend.deploymentUsd === undefined ? undefined : (
        <div className="stats">
          <DeploymentSpend usd={spend.deploymentUsd} cap={caps.monthlyUsd} />
        </div>
      )}
      {spend.repos.length === 0 ? (
        <EmptyState title="No spend yet">No spend in your repositories this month.</EmptyState>
      ) : (
        <Table
          headings={["Repository", "This month"]}
          rows={spend.repos.map((entry) => [
            <strong>{entry.repo}</strong>,
            <Against usd={entry.usd} cap={caps.perRepoMonthlyUsd} />,
          ])}
        />
      )}
    </Section>
  );
}
