/** One JSON line on stdout, for CloudWatch. Fields must never hold a credential. */
export function log(message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ message, ...fields })}\n`);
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
    installationId: fields.installationId,
    ...(fields.repo === undefined ? {} : { repo: fields.repo }),
    ...(fields.deliveryId === undefined ? {} : { deliveryId: fields.deliveryId }),
    ...(fields.tenantId === undefined ? {} : { tenantId: fields.tenantId }),
    ...(fields.status === undefined ? {} : { tenantStatus: fields.status }),
  });
}
