import { DecryptCommand } from "@aws-sdk/client-kms";
import { openHandoff, parseKmsHandoff } from "@lgtmoose/pipeline";

/** The part of KMSClient the sandbox uses, so tests can fake `send`. */
export interface KmsDecrypter {
  send(command: DecryptCommand): Promise<{ Plaintext?: Uint8Array | undefined }>;
}

/**
 * Opens a KMS-sealed handoff (NIC-1230) with this task's role: `Decrypt` under the handoff's
 * context, which must name this batch. Only the personal sandbox task role may decrypt with the
 * handoff key, and only with that context, so the object and its URL are useless anywhere else.
 * Errors never quote the object or the token.
 */
export function kmsHandoffOpener(client: KmsDecrypter) {
  return {
    async open(sealed: string, batch: { runId: string; index: number }): Promise<string> {
      const { ciphertext, context } = parseKmsHandoff(sealed, batch);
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
      return Buffer.from(reply.Plaintext).toString("utf8");
    },
  };
}

/** Opens an AES-sealed handoff with the key the docker compose runner gave the container. */
export function keyHandoffOpener(key: string) {
  return {
    open: async (sealed: string, batch: { runId: string; index: number }) =>
      openHandoff(sealed, key, batch),
  };
}
