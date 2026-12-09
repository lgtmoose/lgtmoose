import { GetProductsCommand, type PricingClient } from "@aws-sdk/client-pricing";
import { VERIFY_RUNNER_TASK_SIZE } from "@lgtmoose/config";
import { z } from "zod";
import type { TaskTimes } from "./ecs.js";

/**
 * A verify run's runner compute in the spend ledger (NIC-1381). Prepare reserves the run task's
 * longest time at its Fargate price; finish settles it at the time ECS reports for the task,
 * never at the runner's own timing, which the pull request's code could change.
 */

/** USD per vCPU-hour and per GB-hour of an ARM Fargate task. */
export interface FargatePrices {
  vcpuHourUsd: number;
  gbHourUsd: number;
}

/**
 * The price used when the Pricing API can't be read: above Fargate's list price for ARM, and for
 * x86, in every commercial region, so a reservation errs high.
 */
export const FALLBACK_FARGATE_PRICES: FargatePrices = { vcpuHourUsd: 0.1, gbHourUsd: 0.011 };

/** What the verify workflow's steps need to price a run's runner compute. */
export interface VerifyCompute {
  /** USD per hour of the run task: its list price, or `FALLBACK_FARGATE_PRICES`'. */
  hourlyUsd(): Promise<number>;
  /** What ECS reports of the run task's times; undefined when ECS doesn't know the task. */
  taskTimes(taskArn: string): Promise<TaskTimes | undefined>;
}

/** USD per hour of a task of `size` (Fargate's CPU units and MiB) at `prices`. */
export function taskHourlyUsd(
  prices: FargatePrices,
  size: { cpu: number; memoryMiB: number } = VERIFY_RUNNER_TASK_SIZE,
): number {
  return (size.cpu / 1024) * prices.vcpuHourUsd + (size.memoryMiB / 1024) * prices.gbHourUsd;
}

/** What `ms` of the run task costs at `hourlyUsd`. */
export function computeCostUsd(ms: number, hourlyUsd: number): number {
  return (Math.max(0, ms) / 3_600_000) * hourlyUsd;
}

/**
 * What a stopped run task cost: from its image pull (or its start) to its stop, as ECS reports
 * them. Undefined while ECS reports no stop yet, so the reservation stands. 0 for a task that
 * stopped before it pulled anything.
 */
export function taskCostUsd(times: TaskTimes, hourlyUsd: number): number | undefined {
  if (times.stoppedAt === undefined) return undefined;
  const start = times.pullStartedAt ?? times.startedAt;
  if (start === undefined) return 0;
  return computeCostUsd(times.stoppedAt.getTime() - start.getTime(), hourlyUsd);
}

const productSchema = z.object({
  product: z.object({ attributes: z.object({ usagetype: z.string() }) }),
  terms: z.object({
    OnDemand: z.record(
      z.string(),
      z.object({
        priceDimensions: z.record(
          z.string(),
          z.object({ pricePerUnit: z.object({ USD: z.string() }) }),
        ),
      }),
    ),
  }),
});

/** Usage types carry a region prefix (`USE1-`) in most regions. */
const VCPU_USAGE = /(?:^|-)Fargate-ARM-vCPU-Hours:perCPU$/;
const GB_USAGE = /(?:^|-)Fargate-ARM-GB-Hours$/;
/** Fargate's ARM products in one region fit in one page; a few more are allowed. */
const MAX_PAGES = 5;

/** A product's on-demand USD price, or undefined when it has none that's a positive number. */
function onDemandUsd(product: z.infer<typeof productSchema>): number | undefined {
  for (const term of Object.values(product.terms.OnDemand)) {
    for (const dimension of Object.values(term.priceDimensions)) {
      const price = Number(dimension.pricePerUnit.USD);
      if (Number.isFinite(price) && price > 0) return price;
    }
  }
  return undefined;
}

/**
 * Fargate's ARM list prices in `region`, from the AWS Pricing API (`pricing:GetProducts`, whose
 * endpoint is in us-east-1). Throws when either price isn't in the answer.
 */
export async function fargatePrices(
  client: Pick<PricingClient, "send">,
  region: string,
): Promise<FargatePrices> {
  let vcpuHourUsd: number | undefined;
  let gbHourUsd: number | undefined;
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await client.send(
      new GetProductsCommand({
        ServiceCode: "AmazonECS",
        FormatVersion: "aws_v1",
        Filters: [
          { Type: "TERM_MATCH", Field: "regionCode", Value: region },
          { Type: "TERM_MATCH", Field: "cpuArchitecture", Value: "ARM" },
          { Type: "TERM_MATCH", Field: "tenancy", Value: "Shared" },
        ],
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }),
    );
    for (const entry of reply.PriceList ?? []) {
      let parsed;
      try {
        parsed = productSchema.safeParse(JSON.parse(String(entry)));
      } catch {
        continue;
      }
      if (!parsed.success) continue;
      const usage = parsed.data.product.attributes.usagetype;
      if (VCPU_USAGE.test(usage)) vcpuHourUsd ??= onDemandUsd(parsed.data);
      else if (GB_USAGE.test(usage)) gbHourUsd ??= onDemandUsd(parsed.data);
    }
    nextToken = reply.NextToken;
    if (nextToken === undefined || (vcpuHourUsd !== undefined && gbHourUsd !== undefined)) break;
  }
  if (vcpuHourUsd === undefined || gbHourUsd === undefined) {
    throw new Error(`The Pricing API has no Fargate ARM price for ${region}.`);
  }
  return { vcpuHourUsd, gbHourUsd };
}

/**
 * The run task's hourly price, looked up once per control task and kept: `FALLBACK_FARGATE_PRICES`
 * when there's no region or the lookup fails.
 */
export function cachedHourlyUsd(
  lookup: () => Promise<FargatePrices>,
  log: (message: string, fields?: Record<string, unknown>) => void,
): () => Promise<number> {
  let price: Promise<number> | undefined;
  return () => {
    price ??= lookup().then(
      (prices) => taskHourlyUsd(prices),
      (error: unknown) => {
        log("fargate price lookup failed; using the fallback price", {
          error: error instanceof Error ? error.message : String(error),
        });
        return taskHourlyUsd(FALLBACK_FARGATE_PRICES);
      },
    );
    return price;
  };
}
