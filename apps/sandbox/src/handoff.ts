import { DecryptCommand } from "@aws-sdk/client-kms";
import { openHandoff, parseKmsHandoff } from "@lgtmoose/pipeline";

/** Which batch a handoff is opened for. */
export interface HandoffBatch {
  runId: string;
  index: number;
}

/**
 * This task's personal provider (`LGTMOOSE_PROVIDER`), which every handoff must be sealed for:
 * a task that takes a handoff without naming one doesn't start.
 */
function taskProvider(providerId: string | undefined): string {
  const id = providerId?.trim();
  if (id === undefined || id === "") {
    throw new Error("LGTMOOSE_PROVIDER must name this task's personal provider to take a handoff.");
  }
  return id;
}

/** The part of KMSClient the sandbox uses, so tests can fake `send`. */
export interface KmsDecrypter {
  send(command: DecryptCommand): Promise<{ Plaintext?: Uint8Array | undefined }>;
}

/**
 * Opens a KMS-sealed handoff (NIC-1230) with this task's role: `Decrypt` of its key under the
 * handoff's context, which must name this batch and this task's provider, then the payload with
 * that key. Only the personal sandbox task roles may decrypt with the handoff key, and only with
 * that context, so the object and its URL are useless anywhere else. Errors never quote the
 * object or the credential.
 */
export function kmsHandoffOpener(client: KmsDecrypter, provider: string | undefined) {
  const providerId = taskProvider(provider);
  return {
    async open(body: string, batch: HandoffBatch): Promise<string> {
      const handoff = parseKmsHandoff(body, batch, providerId);
      const { ciphertext, context } = handoff;
      if (handoff.version === 3 && handoff.context.provider !== providerId) {
        throw new Error("The credential handoff is for another provider.");
      }
      let reply;
      try {
        reply = await client.send(
          new DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: { ...context } }),
        );
      } catch (error) {
        throw new Error(
          `KMS wouldn't open the credential handoff (${error instanceof Error ? error.name : "error"}).`,
        );
      }
      if (reply.Plaintext === undefined) throw new Error("KMS returned no plaintext.");
      // Version 2 (a broker from before personal providers): the token itself, which reads as
      // the personal Claude provider's `oauth-token` (`parseHandoffPayload`).
      if (handoff.version === 2) return Buffer.from(reply.Plaintext).toString("utf8");
      return openHandoff(handoff.sealed, Buffer.from(reply.Plaintext).toString("utf8"), {
        ...batch,
        providerId,
      });
    },
  };
}

/**
 * Opens an AES-sealed handoff with the key the docker compose runner gave the container. The
 * provider is in the sealed data's associated data, so one sealed for another doesn't open.
 */
export function keyHandoffOpener(key: string, provider: string | undefined) {
  const providerId = taskProvider(provider);
  return {
    open: async (sealed: string, batch: HandoffBatch) =>
      openHandoff(sealed, key, { ...batch, providerId }),
  };
}
