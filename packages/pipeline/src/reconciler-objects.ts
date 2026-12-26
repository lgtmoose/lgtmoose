import { BOOTSTRAP_REQUEST_PREFIX, FEEDBACK_REPORT_KEY } from "@lgtmoose/config";
import { RUN_PREFIX } from "./workflow.js";

/**
 * Every call the reconciler makes on the artifact bucket (NIC-2472): the IAM action it needs, and
 * the key, or for a listing the prefix, under the tenant's own `tenants/<id>/` with several
 * tenants. `*` is anything. Its role allows no more than it was granted, and a refused read can
 * pass for a missing object, so both sides are tested against this list: apps/control's
 * tenant-monthly-cap.test runs the reconciler and refuses any other call, and infra/cdk's
 * security.test checks that the synthesized role allows each one.
 */
export const RECONCILER_OBJECTS: readonly {
  action: "s3:GetObject" | "s3:PutObject" | "s3:DeleteObject" | "s3:ListBucket";
  key: string;
  /** Only with several tenants: the retention sweep and tenant deletion. */
  severalTenants?: true;
}[] = [
  { action: "s3:GetObject", key: `${RUN_PREFIX}*/batches/*/output.json` },
  { action: "s3:GetObject", key: `${RUN_PREFIX}*/batches/*/attempts/*.json` },
  { action: "s3:PutObject", key: FEEDBACK_REPORT_KEY },
  { action: "s3:ListBucket", key: BOOTSTRAP_REQUEST_PREFIX },
  { action: "s3:GetObject", key: `${BOOTSTRAP_REQUEST_PREFIX}*` },
  { action: "s3:DeleteObject", key: `${BOOTSTRAP_REQUEST_PREFIX}*` },
  { action: "s3:ListBucket", key: "", severalTenants: true },
  { action: "s3:DeleteObject", key: "*", severalTenants: true },
];
