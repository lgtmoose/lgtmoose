import { describe, expect, it } from "vitest";
import {
  PERSON_SECRETS_ATTEMPT_MS,
  PERSON_SECRETS_CALL_MS,
  PERSON_SECRETS_CONNECT_MS,
  personSecretsClient,
} from "./dashboard-lambda.js";

/** The dashboard Lambda's client for people's tokens (NIC-1231). */

/** The dashboard Lambda's timeout (`DashboardStack`), in ms. */
const LAMBDA_TIMEOUT_MS = 20_000;

describe("the person-token client", () => {
  it("bounds a whole store, restore and undo included, well inside the Lambda's timeout", () => {
    // Create, restore, update, three checks whether a failed update landed (1.3 s of waits),
    // and putting a restored secret back up for deletion: 7 calls on the slowest path.
    const slowest = 7 * PERSON_SECRETS_CALL_MS + 1300;
    expect(slowest).toBeLessThan(LAMBDA_TIMEOUT_MS - 3000);
  });

  it("leaves time for the one retry inside a call's bound", () => {
    // Two attempts, each connecting and waiting at most their limits, and the SDK's first
    // backoff (up to 200 ms): all before the call's own bound cuts it off.
    const twoAttempts = 2 * (PERSON_SECRETS_CONNECT_MS + PERSON_SECRETS_ATTEMPT_MS) + 200;
    expect(twoAttempts).toBeLessThan(PERSON_SECRETS_CALL_MS);
  });

  it("gives up on a call quickly, and retries once at most", async () => {
    const client = personSecretsClient();
    expect(await client.config.maxAttempts()).toBe(2);
    client.destroy();
  });
});
