import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  TagResourceCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { getActiveTenantTicketCredential } from "@lgtmoose/db";
import { normalizeTenantId } from "@lgtmoose/pipeline";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  kmsTenantDecrypt,
  kmsTenantEncrypt,
  type KmsDecrypter,
  type KmsEncrypter,
} from "./credentials-aws.js";
import type { TicketSettings } from "./env.js";
import { runtimeWithOverrides, ticketsWith } from "./runtime-settings.js";
import { errorName } from "./sfn.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export interface TicketSecretStore {
  store(input: {
    tenantId: string;
    secretName: string;
    apiKey: string;
  }): Promise<{ secretArn: string }>;
  read(input: { tenantId: string; secretArn: string }): Promise<string>;
  remove(secretName: string): Promise<void>;
}

/**
 * Stores and unseals tenant-scoped Linear API keys in AWS Secrets Manager, sealed with the
 * tenant KMS key context (`{ tenant_id }`) and tagged `tenant_id` for DSAR cleanup (`NIC-1566`).
 */
export function awsTicketSecretStore(input: {
  secrets: Pick<SecretsManagerClient, "send">;
  kms?: (KmsEncrypter & KmsDecrypter) | undefined;
  kmsKeyId?: string | undefined;
}): TicketSecretStore {
  return {
    async store({ tenantId, secretName, apiKey }) {
      const normalized = normalizeTenantId(tenantId);
      const serialized = JSON.stringify({ provider: "linear", apiKey: apiKey.trim() });
      let secretString = serialized;
      if (input.kms !== undefined && input.kmsKeyId !== undefined) {
        const cipher = await kmsTenantEncrypt(input.kms, input.kmsKeyId, normalized, serialized);
        secretString = JSON.stringify({
          encoding: "kms-tenant-v1",
          provider: "linear",
          tenantId: normalized,
          ciphertext: Buffer.from(cipher).toString("base64"),
        });
      }

      const tags = [
        { Key: "tenant_id", Value: normalized },
        { Key: "lgtmoose:tickets", Value: "linear" },
      ];
      try {
        const created = await input.secrets.send(
          new CreateSecretCommand({
            Name: secretName,
            SecretString: secretString,
            Tags: tags,
          }),
        );
        return { secretArn: created.ARN ?? secretName };
      } catch (error) {
        if (errorName(error) !== "ResourceExistsException") throw error;
        const put = await input.secrets.send(
          new PutSecretValueCommand({
            SecretId: secretName,
            SecretString: secretString,
          }),
        );
        await input.secrets.send(new TagResourceCommand({ SecretId: secretName, Tags: tags }));
        return { secretArn: put.ARN ?? secretName };
      }
    },

    async read({ tenantId, secretArn }) {
      return readTenantTicketSecret({
        secrets: input.secrets,
        kms: input.kms,
        tenantId,
        secretArn,
      });
    },

    async remove(secretName) {
      try {
        await input.secrets.send(
          new DeleteSecretCommand({
            SecretId: secretName,
            ForceDeleteWithoutRecovery: true,
          }),
        );
      } catch (error) {
        if (errorName(error) !== "ResourceNotFoundException") throw error;
      }
    },
  };
}

/**
 * Unseals a tenant's Linear API key from Secrets Manager (`kms-tenant-v1` envelope or JSON/raw).
 * Verifies tenant_id binding when KMS envelope metadata is present.
 */
export async function readTenantTicketSecret(input: {
  secrets: Pick<SecretsManagerClient, "send">;
  kms?: KmsDecrypter | undefined;
  tenantId: string;
  secretArn: string;
}): Promise<string> {
  const normalized = normalizeTenantId(input.tenantId);
  const reply = await input.secrets.send(new GetSecretValueCommand({ SecretId: input.secretArn }));
  if (!reply.SecretString) {
    throw new Error(`Ticket secret ${input.secretArn} has no string value.`);
  }
  const raw = reply.SecretString;
  let parsed: Record<string, unknown>;
  try {
    const jsonVal: unknown = JSON.parse(raw);
    if (typeof jsonVal !== "object" || jsonVal === null || Array.isArray(jsonVal)) {
      return raw;
    }
    parsed = jsonVal as Record<string, unknown>;
  } catch {
    return raw;
  }
  if (parsed.encoding === "kms-tenant-v1" && typeof parsed.ciphertext === "string") {
    if (parsed.tenantId !== undefined && parsed.tenantId !== normalized) {
      throw new Error("Ticket secret tenant mismatch.");
    }
    if (input.kms === undefined) {
      throw new Error("KMS client is required to decrypt tenant ticket secret.");
    }
    const plaintextBytes = await kmsTenantDecrypt(
      input.kms,
      normalized,
      Buffer.from(parsed.ciphertext, "base64"),
    );
    const decoded = JSON.parse(Buffer.from(plaintextBytes).toString("utf8")) as {
      apiKey?: unknown;
    };
    if (typeof decoded.apiKey !== "string" || decoded.apiKey.trim() === "") {
      throw new Error("Decrypted ticket secret is missing apiKey.");
    }
    return decoded.apiKey;
  }
  if (typeof parsed.apiKey === "string" && parsed.apiKey.trim() !== "") {
    return parsed.apiKey;
  }
  return raw;
}

/**
 * Resolves effective ticket settings for a control task run (`NIC-1566`).
 * Self-hosted deploy-configured `tickets` runs unchanged; in Cloud / multi-tenant mode, an
 * active row in `tenant_ticket_credentials` enables tenant-scoped Linear integration cleanly.
 */
export async function resolveRunTicketSettings(input: {
  db: AnyPgDb;
  tenantId: string;
  cloud: boolean;
  deployTickets?: TicketSettings | undefined;
  runtimeFile: Readonly<Record<string, unknown>>;
  overrides: Readonly<Record<string, unknown>>;
}): Promise<{
  ticketSettings: TicketSettings;
  runtime: ReturnType<typeof runtimeWithOverrides>;
  tenantSecretUsed: boolean;
}> {
  if (input.deployTickets !== undefined && input.deployTickets.provider !== "none") {
    const runtime = runtimeWithOverrides(input.runtimeFile, input.overrides, {
      cloud: input.cloud,
    });
    return {
      ticketSettings: ticketsWith(input.deployTickets, runtime),
      runtime,
      tenantSecretUsed: false,
    };
  }
  if (input.cloud) {
    const active = await getActiveTenantTicketCredential(input.db, input.tenantId, "linear");
    if (active !== undefined) {
      const runtimeFile = {
        ...input.runtimeFile,
        tickets: { provider: "linear", teamKeys: active.teamKeys },
      };
      const runtime = runtimeWithOverrides(runtimeFile, input.overrides, { cloud: true });
      const base: TicketSettings = {
        provider: "linear",
        secretArn: active.secretArn,
        teamKeys: active.teamKeys,
        maxPerPullRequest: runtime.tickets?.maxPerPullRequest ?? 3,
        detailsOnPublicRepos: runtime.tickets?.detailsOnPublicRepos ?? false,
      };
      return {
        ticketSettings: ticketsWith(base, runtime),
        runtime,
        tenantSecretUsed: true,
      };
    }
    // Without active Linear creds, drop stale `tickets.*` overrides so removing Linear never fails runs.
    const withoutTicketOverrides = Object.fromEntries(
      Object.entries(input.overrides).filter(([key]) => !key.startsWith("tickets.")),
    );
    const runtime = runtimeWithOverrides(input.runtimeFile, withoutTicketOverrides, {
      cloud: true,
    });
    return {
      ticketSettings: { provider: "none" },
      runtime,
      tenantSecretUsed: false,
    };
  }
  const runtime = runtimeWithOverrides(input.runtimeFile, input.overrides, { cloud: false });
  return {
    ticketSettings: ticketsWith(input.deployTickets, runtime),
    runtime,
    tenantSecretUsed: false,
  };
}
