import type { ReactNode } from "react";
import { api } from "../api.js";
import { PrLink, PriceWarnings, SpendWarnings, Table } from "../components.js";
import { count, duration, money, payerLabel, percent, when } from "../format.js";
import type { CloudUsageHeadroom, Cooldown, ProviderUse, Spend } from "../types.js";
import { Badge, Card, EmptyState, PageHeader } from "../ui/kit.js";
import { Meter } from "../ui/meter.js";
import { Section } from "../ui/section.js";

export interface UsageData {
  days: number;
  providers: ProviderUse[];
  cooldowns: Cooldown[];
  spend: Spend;
  cloud?: CloudUsageHeadroom;
  multiTenant?: boolean;
}

export function loadUsage(): Promise<UsageData> {
  return api<UsageData>("/api/usage");
}

function laneTone(lane: number): "accent" | "neutral" | "warning" {
  if (lane === 1) return "accent";
  if (lane === 4) return "warning";
  return "neutral";
}

function CloudHeadroomSection({ cloud }: { cloud: CloudUsageHeadroom }): ReactNode {
  const usedAndReserved = cloud.allowance.monthlyUnitsUsed + cloud.allowance.monthlyUnitsReserved;
  const allowanceShare =
    cloud.allowance.monthlyUnitsLimit > 0 ? usedAndReserved / cloud.allowance.monthlyUnitsLimit : 1;
  const burstUsed = Math.max(0, cloud.burst.capacity - cloud.burst.remaining);
  const burstShare = cloud.burst.capacity > 0 ? burstUsed / cloud.burst.capacity : 1;

  return (
    <Section
      title="Allowance & headroom"
      description={`Plan: ${cloud.plan}. Monthly allowance resets ${when(cloud.allowance.resetsAt)}; working-day burst refills ${when(cloud.burst.resetsAt)}.`}
    >
      <div className="stats">
        <Card>
          <p className="stat__label">Monthly review units</p>
          <p className="stat__value">{`${count(cloud.allowance.monthlyUnitsRemaining)} left`}</p>
          <Meter share={allowanceShare} label={`${percent(allowanceShare)} of monthly units`} />
          <p className="stat__caption">
            {`${count(Math.round(cloud.allowance.monthlyUnitsUsed * 10) / 10)} used · ${count(Math.round(cloud.allowance.monthlyUnitsReserved * 10) / 10)} reserved of ${count(cloud.allowance.monthlyUnitsLimit)}`}
          </p>
        </Card>
        <Card>
          <p className="stat__label">Working-day burst headroom</p>
          <p className="stat__value">{`${count(cloud.burst.remaining)} left`}</p>
          <Meter share={burstShare} label={`${percent(burstShare)} of burst capacity`} />
          <p className="stat__caption">
            {`${count(burstUsed)} used of ${count(cloud.burst.capacity)} (${cloud.burst.isWorkingDay ? "working day" : "weekend"})`}
          </p>
        </Card>
        <Card>
          <p className="stat__label">Concurrent runs</p>
          <p className="stat__value">
            {`${count(cloud.concurrency.active)} / ${count(cloud.concurrency.limit)}`}
          </p>
          <p className="stat__caption">Active review executions running for this organization.</p>
        </Card>
        <Card>
          <p className="stat__label">Active contributors</p>
          <p className="stat__value">{count(cloud.activeContributors.count)}</p>
          <p className="stat__caption">
            {`Distinct PR & commit authors in ${cloud.activeContributors.billingPeriod}.`}
          </p>
        </Card>
        {cloud.overage === undefined ? undefined : (
          <Card>
            <p className="stat__label">Pay-as-you-go overage</p>
            <p className="stat__value">
              {cloud.overage.enabled ? money(cloud.overage.usdUsed) : "Off"}
            </p>
            {cloud.overage.enabled &&
            cloud.overage.capUsd !== undefined &&
            cloud.overage.capUsd > 0 ? (
              <>
                <Meter
                  share={cloud.overage.usdUsed / cloud.overage.capUsd}
                  label={`${percent(cloud.overage.usdUsed / cloud.overage.capUsd)} of overage cap`}
                />
                <p className="stat__caption">
                  {`${count(Math.round(cloud.overage.unitsUsed * 10) / 10)} of ${count(cloud.overage.unitsCap ?? 0)} units (${money(cloud.overage.capUsd)} cap at ${money(cloud.overage.unitPriceUsd)}/unit)`}
                </p>
              </>
            ) : (
              <p className="stat__caption">
                Hard stop at included monthly/burst allowance (opt-in disabled).
              </p>
            )}
          </Card>
        )}
      </div>
    </Section>
  );
}

function LiveQueueSection({ cloud }: { cloud: CloudUsageHeadroom }): ReactNode {
  return (
    <Section
      title="Live review queue"
      description="Queued pull request reviews waiting on concurrency slots or allowance/burst headroom, ordered by 4-lane priority."
    >
      {cloud.queue.length === 0 ? (
        <EmptyState title="Queue is clear">No reviews are waiting in the queue.</EmptyState>
      ) : (
        <Table
          headings={["Pull request", "Lane", "Position", "Est. wait", "Requested by", "Queued"]}
          rows={cloud.queue.map((entry) => [
            <PrLink repo={entry.repo} number={entry.prNumber} />,
            <Badge tone={laneTone(entry.lane)}>{entry.laneLabel}</Badge>,
            <span className="num">{`#${entry.position}`}</span>,
            entry.estimatedWaitSeconds === 0
              ? "Next up"
              : duration(
                  "1970-01-01T00:00:00.000Z",
                  new Date(entry.estimatedWaitSeconds * 1000).toISOString(),
                ),
            entry.actor,
            when(entry.enqueuedAt),
          ])}
        />
      )}
    </Section>
  );
}

/** Provider use over the last days, this month's spend, and recorded provider cooldowns. */
export function Usage({
  days,
  providers,
  cooldowns,
  spend,
  cloud,
  multiTenant,
}: UsageData): ReactNode {
  const isCloud = multiTenant === true || cloud !== undefined;
  return (
    <>
      <PageHeader
        title="Provider usage"
        description={`Review batches in your repositories over the last ${days} days.`}
      />
      {cloud === undefined ? undefined : (
        <>
          <CloudHeadroomSection cloud={cloud} />
          <LiveQueueSection cloud={cloud} />
        </>
      )}
      <SpendSection spend={spend} isCloud={isCloud} />
      <Section
        title="Providers"
        description="Each cost is an estimate at the configured prices, or else Claude's list prices, whoever pays. A person's plan use counts against that plan's limits, and any usage the plan itself bills. Input tokens count cache reads and writes."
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
        title="Recorded cooldowns"
        description="A shared provider that hits a limit isn't listed here: its limits count under Limit hits above."
      >
        {cooldowns.length === 0 ? (
          <EmptyState title="None">No cooldown is recorded.</EmptyState>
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
export function Against({ usd, cap }: { usd: number; cap: number | undefined }): ReactNode {
  if (cap === undefined) return money(usd);
  const share = shareOf(usd, cap);
  return (
    <span className="against">
      <Meter share={share} label={`${percent(share)} of the cap`} />
      <span>{`${money(usd)} of ${money(cap)} (${percent(share)})`}</span>
    </span>
  );
}

/** The whole deployment's (or Cloud organization's) spend this month, for an owner: a card with a meter against its cap. */
function DeploymentSpend({
  usd,
  cap,
  overageCapUsd,
  isCloud,
}: {
  usd: number;
  cap: number | undefined;
  overageCapUsd?: number | undefined;
  isCloud: boolean;
}): ReactNode {
  const share = cap === undefined ? undefined : shareOf(usd, cap);
  return (
    <Card>
      <p className="stat__label">{isCloud ? "Your organization" : "The whole deployment"}</p>
      <p className="stat__value">{money(usd)}</p>
      {share === undefined ? (
        <p className="stat__caption">No monthly cap.</p>
      ) : (
        <>
          <Meter share={share} label={`${percent(share)} of the monthly cap`} />
          <p className="stat__caption">
            {`${percent(share)} of ${money(cap)}${overageCapUsd === undefined ? "" : ` · overage cap ${money(overageCapUsd)}`}`}
          </p>
        </>
      )}
    </Card>
  );
}

/** Spend this month against the caps: a share of a cap, or just the amount without one. */
function SpendSection({ spend, isCloud }: { spend: Spend; isCloud: boolean }): ReactNode {
  const { caps } = spend;
  const perPr = [
    ...(caps.prCostPerDayUsd === undefined ? [] : [`${money(caps.prCostPerDayUsd)} a day`]),
    ...(caps.prRunsPerDay === undefined ? [] : [`${count(caps.prRunsPerDay)} runs a day`]),
  ];
  return (
    <Section
      title={`Spend in ${spend.month}`}
      description={`Estimated model cost, from each batch's tokens at its model's price, or its tier's (UTC month). ${
        perPr.length === 0 ? "No per-PR cap." : `Per PR: ${perPr.join(", ")}.`
      } A repository's .lgtmoose.yaml can lower its own caps; those aren't shown.`}
    >
      <SpendWarnings warnings={spend.spendWarnings ?? []} />
      <PriceWarnings warnings={spend.priceWarnings ?? []} />
      {spend.deploymentUsd === undefined ? undefined : (
        <div className="stats">
          <DeploymentSpend
            usd={spend.deploymentUsd}
            cap={caps.monthlyUsd}
            overageCapUsd={caps.overageCapUsd}
            isCloud={isCloud}
          />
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
