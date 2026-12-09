import type { GetProductsCommand } from "@aws-sdk/client-pricing";
import { describe, expect, it, vi } from "vitest";
import {
  FALLBACK_FARGATE_PRICES,
  cachedHourlyUsd,
  fargatePrices,
  taskCostUsd,
  taskHourlyUsd,
} from "./verify-compute.js";

/** A product as the Pricing API lists it (the AmazonECS offer's shape), as a JSON string. */
const product = (usagetype: string, usd: string) =>
  JSON.stringify({
    product: { productFamily: "Compute", attributes: { usagetype, regionCode: "us-east-1" } },
    terms: {
      OnDemand: {
        "SKU.TERM": {
          priceDimensions: { "SKU.TERM.DIM": { unit: "hours", pricePerUnit: { USD: usd } } },
        },
      },
    },
  });

describe("taskHourlyUsd", () => {
  it("prices the run task's 2 vCPU and 4 GB", () => {
    expect(taskHourlyUsd({ vcpuHourUsd: 0.03238, gbHourUsd: 0.00356 })).toBeCloseTo(
      2 * 0.03238 + 4 * 0.00356,
      8,
    );
  });

  it("falls back above Fargate's list prices", () => {
    // us-east-1's x86 list prices, above its ARM ones.
    expect(taskHourlyUsd(FALLBACK_FARGATE_PRICES)).toBeGreaterThan(
      taskHourlyUsd({ vcpuHourUsd: 0.04048, gbHourUsd: 0.004445 }) * 2,
    );
  });
});

describe("taskCostUsd", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

  it("counts from the image pull, or the start, to the stop", () => {
    expect(taskCostUsd({ pullStartedAt: at(0), startedAt: at(5), stoppedAt: at(30) }, 2)).toBe(1);
    expect(taskCostUsd({ startedAt: at(0), stoppedAt: at(15) }, 2)).toBe(0.5);
  });

  it("is 0 for a task that never pulled, and undefined until it stops", () => {
    expect(taskCostUsd({ stoppedAt: at(1) }, 2)).toBe(0);
    expect(taskCostUsd({ pullStartedAt: at(0) }, 2)).toBeUndefined();
  });
});

describe("fargatePrices", () => {
  it("asks for the region's ARM products and takes the vCPU and GB on-demand prices", async () => {
    const send = vi.fn(async (_command: GetProductsCommand) => ({
      PriceList: [
        product("EUC1-Fargate-ARM-GB-Hours", "0.0040500000"),
        product("EUC1-Fargate-ARM-vCPU-Hours:perCPU", "0.0370000000"),
        "not json",
      ],
    }));
    expect(await fargatePrices({ send } as never, "eu-central-1")).toEqual({
      vcpuHourUsd: 0.037,
      gbHourUsd: 0.00405,
    });
    expect(send.mock.calls[0]?.[0].input).toMatchObject({
      ServiceCode: "AmazonECS",
      Filters: expect.arrayContaining([
        { Type: "TERM_MATCH", Field: "regionCode", Value: "eu-central-1" },
        { Type: "TERM_MATCH", Field: "cpuArchitecture", Value: "ARM" },
      ]),
    });
  });

  it("reads the next page until it has both", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        PriceList: [product("Fargate-ARM-vCPU-Hours:perCPU", "0.03")],
        NextToken: "page-2",
      })
      .mockResolvedValueOnce({ PriceList: [product("Fargate-ARM-GB-Hours", "0.003")] });
    expect(await fargatePrices({ send } as never, "us-east-1")).toEqual({
      vcpuHourUsd: 0.03,
      gbHourUsd: 0.003,
    });
    expect(send.mock.calls[1]?.[0].input).toMatchObject({ NextToken: "page-2" });
  });

  it("throws when either price is missing or isn't a positive number", async () => {
    const answer = (PriceList: string[]) => ({ send: async () => ({ PriceList }) }) as never;
    await expect(
      fargatePrices(answer([product("USE1-Fargate-ARM-GB-Hours", "0.003")]), "us-east-1"),
    ).rejects.toThrow("no Fargate ARM price");
    await expect(
      fargatePrices(
        answer([
          product("USE1-Fargate-ARM-GB-Hours", "0.003"),
          product("USE1-Fargate-ARM-vCPU-Hours:perCPU", "0"),
          product("USE1-Fargate-Windows-vCPU-Hours:perCPU", "0.05"),
        ]),
        "us-east-1",
      ),
    ).rejects.toThrow("no Fargate ARM price");
  });
});

describe("cachedHourlyUsd", () => {
  it("looks the price up once and keeps it", async () => {
    const lookup = vi.fn(async () => ({ vcpuHourUsd: 0.03, gbHourUsd: 0.003 }));
    const hourly = cachedHourlyUsd(lookup, () => undefined);
    expect(await hourly()).toBeCloseTo(0.072, 8);
    expect(await hourly()).toBeCloseTo(0.072, 8);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("uses the fallback price when the lookup fails, and says so", async () => {
    const logged: string[] = [];
    const hourly = cachedHourlyUsd(
      async () => {
        throw new Error("no route");
      },
      (message) => logged.push(message),
    );
    expect(await hourly()).toBe(taskHourlyUsd(FALLBACK_FARGATE_PRICES));
    expect(logged).toEqual(["fargate price lookup failed; using the fallback price"]);
  });
});
