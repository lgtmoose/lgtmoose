import {
  ListAWSDefaultServiceQuotasCommand,
  ListServiceQuotasCommand,
  ServiceQuotasClient,
} from "@aws-sdk/client-service-quotas";
import type { Quota, QuotaLister } from "./coworker-quotas.js";

type ListCommand = ListServiceQuotasCommand | ListAWSDefaultServiceQuotasCommand;

/** The subset of ServiceQuotasClient the lister uses, so tests can fake `send`. */
export interface ServiceQuotasSender {
  send(command: ListCommand): Promise<{
    Quotas?: { QuotaName?: string | undefined; Value?: number | undefined }[] | undefined;
    NextToken?: string | undefined;
  }>;
}

/** Bedrock has thousands of quotas; this many pages of 100 covers them with room to spare. */
const MAX_PAGES = 100;

/**
 * Lists every quota of a service in the client's region: its applied value where the account has
 * one, else AWS's default. `ListServiceQuotas` leaves out a quota whose applied value isn't
 * available, which can be one still at its default, so the defaults are read too.
 */
export function serviceQuotaLister(client: ServiceQuotasSender): QuotaLister {
  return async (serviceCode) => {
    const found = new Map<string, Quota>();
    const read = async (isDefault: boolean, make: (token: string | undefined) => ListCommand) => {
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await client.send(make(token));
        for (const quota of result.Quotas ?? []) {
          if (quota.QuotaName !== undefined && quota.Value !== undefined) {
            found.set(quota.QuotaName, { name: quota.QuotaName, value: quota.Value, isDefault });
          }
        }
        token = result.NextToken;
        if (token === undefined) break;
      }
    };
    const input = (token: string | undefined) => ({
      ServiceCode: serviceCode,
      MaxResults: 100,
      NextToken: token,
    });
    // Defaults first, so an applied value replaces its default.
    await read(true, (token) => new ListAWSDefaultServiceQuotasCommand(input(token)));
    await read(false, (token) => new ListServiceQuotasCommand(input(token)));
    return [...found.values()];
  };
}

export function createQuotaLister(region: string): QuotaLister {
  return serviceQuotaLister(new ServiceQuotasClient({ region }));
}
