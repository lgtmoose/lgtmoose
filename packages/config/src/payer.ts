import { isPlanCredential, type AuthMethod, type Harness } from "./deploy.js";

/**
 * Who pays for a provider's model usage (NIC-1499): `plan` counts against a person's plan (its
 * limits, and any usage the plan itself bills), `vendor` is billed to the vendor account the key
 * or service account belongs to, `aws` to the AWS account (Bedrock), and `gcp` to the Google
 * Cloud project (Vertex AI).
 */
export type PayerKey = "plan" | "vendor" | "aws" | "gcp";

/** A payer's key, and how the dashboard says it. */
export interface Payer {
  key: PayerKey;
  label: string;
}

export const PAYERS: Readonly<Record<PayerKey, Payer>> = {
  plan: { key: "plan", label: "person's plan" },
  vendor: { key: "vendor", label: "billed by the vendor" },
  aws: { key: "aws", label: "billed to AWS" },
  gcp: { key: "gcp", label: "billed to Google Cloud" },
};

/** Who pays for usage on a provider with this harness and auth method. */
export function payerOf(provider: { harness: Harness; auth: AuthMethod }): Payer {
  if (isPlanCredential(provider)) return PAYERS.plan;
  if (provider.auth === "bedrock") return PAYERS.aws;
  if (provider.auth === "vertex") return PAYERS.gcp;
  return PAYERS.vendor;
}
