import { ListServiceQuotasCommand, ServiceQuotasClient } from "@aws-sdk/client-service-quotas";
import type { Quota, QuotaLister } from "./coworker-quotas.js";

/** The subset of ServiceQuotasClient the lister uses, so tests can fake `send`. */
export interface ServiceQuotasSender {
  send(command: ListServiceQuotasCommand): Promise<{
    Quotas?: { QuotaName?: string | undefined; Value?: number | undefined }[] | undefined;
    NextToken?: string | undefined;
  }>;
}

/** Bedrock has thousands of quotas; this many pages of 100 covers them with room to spare. */
const MAX_PAGES = 100;

/** Lists every quota of a service in the client's region, page by page. */
export function serviceQuotaLister(client: ServiceQuotasSender): QuotaLister {
  return async (serviceCode) => {
    const quotas: Quota[] = [];
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await client.send(
        new ListServiceQuotasCommand({
          ServiceCode: serviceCode,
          MaxResults: 100,
          NextToken: token,
        }),
      );
      for (const quota of result.Quotas ?? []) {
        if (quota.QuotaName !== undefined)
          quotas.push({ name: quota.QuotaName, value: quota.Value });
      }
      token = result.NextToken;
      if (token === undefined) break;
    }
    return quotas;
  };
}

export function createQuotaLister(region: string): QuotaLister {
  return serviceQuotaLister(new ServiceQuotasClient({ region }));
}
