import { DecryptCommand } from "@aws-sdk/client-kms";
import { openHandoff, parseByoKmsHandoff, parseKmsHandoff } from "@lgtmoose/pipeline";

/** Which batch a handoff is opened for. */
export interface HandoffBatch {
  runId: string;
  index: number;
}

/**
 * This task's provider (`LGTMOOSE_PROVIDER`), which every handoff must be sealed for:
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
      const { ciphertext, context, sealed } = parseKmsHandoff(body, batch);
      if (context.provider !== providerId) {
        throw new Error("The credential handoff is for another provider.");
      }
      const encryptionContext: Record<string, string> = {
        run: context.run,
        batch: context.batch,
        person: context.person,
        provider: context.provider,
        ...(context.tenant_id === undefined ? {} : { tenant_id: context.tenant_id }),
      };
      let reply;
      try {
        reply = await client.send(
          new DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: encryptionContext }),
        );
      } catch (error) {
        throw new Error(
          `KMS wouldn't open the credential handoff (${error instanceof Error ? error.name : "error"}).`,
        );
      }
      if (reply.Plaintext === undefined) throw new Error("KMS returned no plaintext.");
      return openHandoff(sealed, Buffer.from(reply.Plaintext).toString("utf8"), {
        ...batch,
        providerId,
      });
    },
  };
}

/**
 * Opens a KMS-sealed BYO handoff (`NIC-1554`) with this task's role: `Decrypt` of its key under
 * `{ run, batch, tenant, provider }`, verified for this batch and provider, then the payload with
 * that key. Errors never quote the object or the credential.
 */
export function kmsByoHandoffOpener(client: KmsDecrypter, provider: string | undefined) {
  const providerId = taskProvider(provider);
  return {
    async open(body: string, batch: HandoffBatch): Promise<string> {
      const { ciphertext, context, sealed } = parseByoKmsHandoff(body, batch);
      if (context.provider !== providerId) {
        throw new Error("The BYO credential handoff is for another provider.");
      }
      const encryptionContext: Record<string, string> = {
        run: context.run,
        batch: context.batch,
        tenant: context.tenant,
        provider: context.provider,
      };
      let reply;
      try {
        reply = await client.send(
          new DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: encryptionContext }),
        );
      } catch (error) {
        throw new Error(
          `KMS wouldn't open the BYO credential handoff (${error instanceof Error ? error.name : "error"}).`,
        );
      }
      if (reply.Plaintext === undefined) throw new Error("KMS returned no plaintext.");
      return openHandoff(sealed, Buffer.from(reply.Plaintext).toString("utf8"), {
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
