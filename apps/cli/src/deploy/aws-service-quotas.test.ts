import {
  ListAWSDefaultServiceQuotasCommand,
  ListServiceQuotasCommand,
} from "@aws-sdk/client-service-quotas";
import { describe, expect, it } from "vitest";

import { serviceQuotaLister, type ServiceQuotasSender } from "./aws-service-quotas.js";

type Page = Awaited<ReturnType<ServiceQuotasSender["send"]>>;

function sender(defaults: Page[], applied: Page[]) {
  const asked: { kind: string; input: unknown }[] = [];
  const counts = { defaults: 0, applied: 0 };
  const client: ServiceQuotasSender = {
    send: (command) => {
      if (command instanceof ListAWSDefaultServiceQuotasCommand) {
        asked.push({ kind: "defaults", input: command.input });
        return Promise.resolve(defaults[counts.defaults++] ?? {});
      }
      expect(command).toBeInstanceOf(ListServiceQuotasCommand);
      asked.push({ kind: "applied", input: command.input });
      return Promise.resolve(applied[counts.applied++] ?? {});
    },
  };
  return { client, asked };
}

describe("serviceQuotaLister", () => {
  it("reads every page of the applied values and the defaults", async () => {
    const { client, asked } = sender(
      [{ Quotas: [{ QuotaName: "a", Value: 1 }] }],
      [
        { Quotas: [{ QuotaName: "b", Value: 2 }, { Value: 3 }], NextToken: "t1" },
        { Quotas: [{ QuotaName: "c", Value: 4 }] },
      ],
    );
    expect(await serviceQuotaLister(client)("bedrock")).toEqual([
      { name: "a", value: 1, isDefault: true },
      { name: "b", value: 2, isDefault: false },
      { name: "c", value: 4, isDefault: false },
    ]);
    expect(asked).toEqual([
      {
        kind: "defaults",
        input: { ServiceCode: "bedrock", MaxResults: 100, NextToken: undefined },
      },
      { kind: "applied", input: { ServiceCode: "bedrock", MaxResults: 100, NextToken: undefined } },
      { kind: "applied", input: { ServiceCode: "bedrock", MaxResults: 100, NextToken: "t1" } },
    ]);
  });

  it("uses the applied value over the default, and the default for a quota left at it", async () => {
    const { client } = sender(
      [
        {
          Quotas: [
            { QuotaName: "raised", Value: 10 },
            { QuotaName: "untouched", Value: 5 },
          ],
        },
      ],
      [{ Quotas: [{ QuotaName: "raised", Value: 50 }] }],
    );
    expect(await serviceQuotaLister(client)("bedrock")).toEqual([
      { name: "raised", value: 50, isDefault: false },
      { name: "untouched", value: 5, isDefault: true },
    ]);
  });
});
