import {
  Effect,
  PolicyStatement,
  PrincipalWithConditions,
  type IPrincipal,
} from "aws-cdk-lib/aws-iam";
import type { IKey } from "aws-cdk-lib/aws-kms";
import type { IBucket } from "aws-cdk-lib/aws-s3";

/** STS session tag and KMS encryption-context key binding tenant boundaries (NIC-1549). */
export const TENANT_PRINCIPAL_TAG = "tenant_id";

/** Dynamic S3 object key prefix evaluated against the active STS `tenant_id` session tag. */
export const TENANT_S3_PREFIX = `tenants/\${aws:PrincipalTag/${TENANT_PRINCIPAL_TAG}}/`;

/**
 * Conditions required when assuming a tenant-scoped IAM role: `tenant_id` must be present,
 * UUID-shaped (36 chars with 8-4-4-4-12 hyphen positions), and no extra session tags may be set.
 */
export function tenantAssumeRoleConditions(): Record<string, Record<string, unknown>> {
  return {
    Null: { [`aws:RequestTag/${TENANT_PRINCIPAL_TAG}`]: "false" },
    "ForAllValues:StringEquals": { "aws:TagKeys": [TENANT_PRINCIPAL_TAG] },
    StringLike: {
      [`aws:RequestTag/${TENANT_PRINCIPAL_TAG}`]: "????????-????-????-????-????????????",
    },
  };
}

/** Trust principal requiring `sts:AssumeRole` + `sts:TagSession` with a valid `tenant_id` tag. */
export function tenantAssumedPrincipal(grantee: IPrincipal): IPrincipal {
  return new PrincipalWithConditions(grantee, tenantAssumeRoleConditions()).withSessionTags();
}

/** Allows `sts:AssumeRole` and `sts:TagSession` onto a tenant-scoped role only when tagged. */
export function tenantAssumeRoleStatement(roleArn: string): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["sts:AssumeRole", "sts:TagSession"],
    resources: [roleArn],
    conditions: tenantAssumeRoleConditions(),
  });
}

/**
 * S3 object policy scoped strictly to `tenants/${aws:PrincipalTag/tenant_id}/<suffix>` when the
 * `tenant_id` session tag is present.
 */
export function tenantS3ObjectStatement(options: {
  bucket: IBucket;
  actions: string[];
  suffixPatterns: string[];
  effect?: Effect;
}): PolicyStatement {
  return new PolicyStatement({
    effect: options.effect ?? Effect.ALLOW,
    actions: options.actions,
    resources: options.suffixPatterns.map((suffix) =>
      options.bucket.arnForObjects(`${TENANT_S3_PREFIX}${suffix}`),
    ),
    conditions: {
      Null: { [`aws:PrincipalTag/${TENANT_PRINCIPAL_TAG}`]: "false" },
    },
  });
}

/**
 * S3 `ListBucket` statement scoped to `tenants/${aws:PrincipalTag/tenant_id}/...` prefixes.
 * Uses `StringLikeIfExists` on `s3:prefix` because S3 evaluates `s3:ListBucket` during `GetObject`
 * existence checks without `s3:prefix`, so missing keys answer `404 NoSuchKey` instead of
 * `403 AccessDenied`, while any explicit listing prefix must match the tenant namespace.
 */
export function tenantS3ListStatement(bucket: IBucket, suffixPrefixes: string[]): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:ListBucket"],
    resources: [bucket.bucketArn],
    conditions: {
      StringLikeIfExists: {
        "s3:prefix": suffixPrefixes.map((prefix) => `${TENANT_S3_PREFIX}${prefix}`),
      },
      Null: { [`aws:PrincipalTag/${TENANT_PRINCIPAL_TAG}`]: "false" },
    },
  });
}

/**
 * KMS policy binding `kms:EncryptionContext:tenant_id` to `${aws:PrincipalTag/tenant_id}` so a
 * session tagged for Tenant A can never encrypt/decrypt Tenant B's S3 objects or secrets.
 */
export function tenantKmsStatement(options: { key: IKey; actions: string[] }): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: options.actions,
    resources: [options.key.keyArn],
    conditions: {
      StringEquals: {
        [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: `\${aws:PrincipalTag/${TENANT_PRINCIPAL_TAG}}`,
      },
      Null: {
        [`aws:PrincipalTag/${TENANT_PRINCIPAL_TAG}`]: "false",
        [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false",
      },
    },
  });
}
