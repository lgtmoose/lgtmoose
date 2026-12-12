import { describe, expect, it } from "vitest";

import { secretReader, type SecretsClient } from "./deployed.js";

describe("secretReader", () => {
  it("reads the secret's value by its ARN", async () => {
    const asked: unknown[] = [];
    const client: SecretsClient = {
      send: async (command) => {
        asked.push(command.input.SecretId);
        return { SecretString: "value" };
      },
    };
    expect(await secretReader(client)("arn:chat")).toBe("value");
    expect(asked).toEqual(["arn:chat"]);
  });

  it("gives up on a read that hangs once its time is up (NIC-1631)", async () => {
    const client: SecretsClient = {
      send: (_command, { abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener("abort", () => reject(new Error("Request aborted")));
        }),
    };
    await expect(secretReader(client, 20)("arn:chat")).rejects.toThrow("Request aborted");
  });
});
