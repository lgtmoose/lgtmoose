import type { ListServiceQuotasCommand } from "@aws-sdk/client-service-quotas";
import { describe, expect, it } from "vitest";

import { serviceQuotaLister } from "./aws-service-quotas.js";

describe("serviceQuotaLister", () => {
  it("reads every page of the service's quotas", async () => {
    const asked: unknown[] = [];
    const pages = [
      { Quotas: [{ QuotaName: "a", Value: 1 }, { Value: 2 }], NextToken: "t1" },
      { Quotas: [{ QuotaName: "b" }] },
    ];
    const list = serviceQuotaLister({
      send: (command: ListServiceQuotasCommand) => {
        asked.push(command.input);
        return Promise.resolve(pages[asked.length - 1]!);
      },
    });
    expect(await list("bedrock")).toEqual([
      { name: "a", value: 1 },
      { name: "b", value: undefined },
    ]);
    expect(asked).toEqual([
      { ServiceCode: "bedrock", MaxResults: 100, NextToken: undefined },
      { ServiceCode: "bedrock", MaxResults: 100, NextToken: "t1" },
    ]);
  });
});
