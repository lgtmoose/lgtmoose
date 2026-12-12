import { DEFAULT_OVERAGE_UNIT_PRICE_USD, overageUsdFromUnits } from "@lgtmoose/config";

/**
 * Idempotent billing meter payload emitted once per settled execution that consumed opt-in
 * overage units (`NIC-1571`). Designed to be consumed directly by `lgtmoose/cloud` Stripe
 * metering or CloudWatch log-metric filters without carrying secrets or PII.
 */
export interface OverageMeterEvent {
  tenantId: string;
  billingPeriod: string;
  executionArn: string;
  runId?: string | undefined;
  overageUnits: number;
  unitPriceUsd: number;
  estimatedUsd: number;
  occurredAt: string;
}

export interface OverageMeterReporter {
  recordOverage(event: OverageMeterEvent): Promise<void> | void;
}

export function buildOverageMeterEvent(input: {
  tenantId: string;
  billingPeriod: string;
  executionArn: string;
  runId?: string | undefined;
  overageUnits: number;
  unitPriceUsd?: number | undefined;
  occurredAt?: Date | undefined;
}): OverageMeterEvent {
  const unitPriceUsd = input.unitPriceUsd ?? DEFAULT_OVERAGE_UNIT_PRICE_USD;
  return {
    tenantId: input.tenantId,
    billingPeriod: input.billingPeriod,
    executionArn: input.executionArn,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    overageUnits: Math.round(input.overageUnits * 10_000) / 10_000,
    unitPriceUsd,
    estimatedUsd: overageUsdFromUnits(input.overageUnits, unitPriceUsd),
    occurredAt: (input.occurredAt ?? new Date()).toISOString(),
  };
}

/**
 * Default structured JSON / CloudWatch EMF meter reporter (`LGTMoose/Billing`).
 * Emits zero secrets and uses `executionArn` as an idempotency reference for downstream Stripe sync.
 */
export function emfOverageMeterReporter(
  emit: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): OverageMeterReporter {
  return {
    recordOverage(event) {
      if (event.overageUnits <= 0) return;
      emit(
        JSON.stringify({
          message: "cloud overage settled",
          _aws: {
            Timestamp: Date.parse(event.occurredAt) || Date.now(),
            CloudWatchMetrics: [
              {
                Namespace: "LGTMoose/Billing",
                Dimensions: [["TenantId"]],
                Metrics: [
                  { Name: "OverageUnits", Unit: "Count" },
                  { Name: "OverageEstimatedUsd", Unit: "None" },
                ],
              },
            ],
          },
          TenantId: event.tenantId,
          billingPeriod: event.billingPeriod,
          executionArn: event.executionArn,
          ...(event.runId === undefined ? {} : { runId: event.runId }),
          OverageUnits: event.overageUnits,
          OverageEstimatedUsd: event.estimatedUsd,
          unitPriceUsd: event.unitPriceUsd,
          occurredAt: event.occurredAt,
        }),
      );
    },
  };
}
