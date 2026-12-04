import { DecryptCommand } from "@aws-sdk/client-kms";
import { openHandoff, parseKmsHandoff } from "@lgtmoose/pipeline";

/** Which batch a handoff is opened for, and which personal provider this task runs. */
export interface HandoffBatch {
  runId: string;
  index: number;
  /** This task's provider (`LGTMOOSE_PROVIDER`): a handoff sealed for another isn't opened. */
  providerId?: string;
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
export function kmsHandoffOpener(client: KmsDecrypter) {
  return {
    async open(body: string, batch: HandoffBatch): Promise<string> {
      const { ciphertext, context, sealed } = parseKmsHandoff(body, batch);
      if (batch.providerId !== undefined && context.provider !== batch.providerId) {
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
      return openHandoff(sealed, Buffer.from(reply.Plaintext).toString("utf8"), batch);
    },
  };
}

/** Opens an AES-sealed handoff with the key the docker compose runner gave the container. */
export function keyHandoffOpener(key: string) {
  return {
    open: async (sealed: string, batch: HandoffBatch) => openHandoff(sealed, key, batch),
  };
}
