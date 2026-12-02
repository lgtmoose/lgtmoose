import { describe, expect, it } from "vitest";
import {
  PERSON_SECRETS_CALL_MS,
  PERSON_SECRETS_CONNECT_MS,
  personSecretsClient,
} from "./dashboard-lambda.js";

/** The dashboard Lambda's client for people's tokens (NIC-1231). */

describe("the person-token client", () => {
  it("sets only the connection timeout the SDK enforces, and no request timeout it would only warn about", async () => {
    const client = personSecretsClient();
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{
        connectionTimeout?: number;
        requestTimeout?: number;
        throwOnRequestTimeout?: boolean;
      }>;
    };
    const config = await handler.configProvider;
    expect(config.connectionTimeout).toBe(PERSON_SECRETS_CONNECT_MS);
    // A requestTimeout here would only log a WARN line on a slow call: the store's own bound
    // (`PERSON_SECRETS_CALL_MS`) is what cuts a slow call off.
    expect(config.requestTimeout).toBeUndefined();
    expect(PERSON_SECRETS_CONNECT_MS).toBeLessThan(PERSON_SECRETS_CALL_MS);
    client.destroy();
  });
});
