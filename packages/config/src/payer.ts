import { isPlanCredential, type AuthMethod, type Harness } from "./deploy.js";

/**
 * Who pays for a provider's model usage (NIC-1499): `plan` draws on a person's plan limits and
 * nothing is billed, `vendor` is billed to the vendor account the key or service account belongs
 * to (Google Cloud's, for Vertex AI), and `aws` is billed to the AWS account (Bedrock).
 */
export type PayerKey = "plan" | "vendor" | "aws";

/** A payer's key, and how the summary and the dashboard say it. */
export interface Payer {
  key: PayerKey;
  label: string;
}

export const PAYERS: Readonly<Record<PayerKey, Payer>> = {
  plan: { key: "plan", label: "plan, not billed" },
  vendor: { key: "vendor", label: "billed by the vendor" },
  aws: { key: "aws", label: "billed to AWS" },
};

/** Who pays for usage on a provider with this harness and auth method. */
export function payerOf(provider: { harness: Harness; auth: AuthMethod }): Payer {
  if (isPlanCredential(provider)) return PAYERS.plan;
  if (provider.auth === "bedrock") return PAYERS.aws;
  return PAYERS.vendor;
}
