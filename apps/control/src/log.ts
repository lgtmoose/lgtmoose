import { logLineOf } from "@lgtmoose/db/errors";

/** One JSON line on stdout, for CloudWatch. Fields must never hold a credential. */
export function log(message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(logLineOf(message, fields));
}

export const TENANT_GATE_DROPPED_METRIC = "TenantGateDropped";

/**
 * Emits a structured log + CloudWatch EMF metric when a Cloud delivery is dropped by active-tenant
 * gating (`NIC-1561`). Never logs secrets or PII.
 */
export function logTenantGateDrop(
  emit: (message: string, fields?: Record<string, unknown>) => void,
  fields: {
    component: string;
    reason: string;
    installationId: number;
    repo?: string;
    deliveryId?: string;
    tenantId?: string;
    status?: string;
    timestamp?: number;
  },
): void {
  emit("tenant gate dropped delivery", {
    _aws: {
      Timestamp: fields.timestamp ?? Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: "LGTMoose",
          Dimensions: [["Component", "Reason"]],
          Metrics: [{ Name: TENANT_GATE_DROPPED_METRIC, Unit: "Count" }],
        },
      ],
    },
    Component: fields.component,
    Reason: fields.reason,
    [TENANT_GATE_DROPPED_METRIC]: 1,
    installationId: fields.installationId,
    ...(fields.repo === undefined ? {} : { repo: fields.repo }),
    ...(fields.deliveryId === undefined ? {} : { deliveryId: fields.deliveryId }),
    ...(fields.tenantId === undefined ? {} : { tenantId: fields.tenantId }),
    ...(fields.status === undefined ? {} : { tenantStatus: fields.status }),
  });
}

export const UNLINKED_FINDING_THREAD_METRIC = "UnlinkedFindingThread";

/**
 * Warns, with a CloudWatch embedded metric, that a person replied on a review thread the App
 * started and no finding could be linked to it, even after the re-link (NIC-1816). Findings
 * saved without their comment's ID once went unnoticed for weeks; the metric's alarm catches
 * that within hours. The comment's text is never logged.
 */
export function logUnlinkedFindingThread(
  emit: (message: string, fields?: Record<string, unknown>) => void,
  fields: {
    repo: string;
    prNumber: number;
    commentId: number;
    threadRootId: number;
    timestamp?: number;
  },
): void {
  emit("warning: reply on our thread with no finding linked", {
    _aws: {
      Timestamp: fields.timestamp ?? Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: "LGTMoose",
          Dimensions: [["Component"]],
          Metrics: [{ Name: UNLINKED_FINDING_THREAD_METRIC, Unit: "Count" }],
        },
      ],
    },
    Component: "conversation",
    [UNLINKED_FINDING_THREAD_METRIC]: 1,
    repo: fields.repo,
    prNumber: fields.prNumber,
    commentId: fields.commentId,
    threadRootId: fields.threadRootId,
  });
}
