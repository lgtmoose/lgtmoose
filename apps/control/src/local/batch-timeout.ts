/**
 * The model's limit on one batch under docker compose (`BATCH_TIMEOUT` on AWS). Keep it below the
 * egress proxy's cap on a tunnel (`DEFAULT_MAX_CONNECTION_MS`): infra/cdk's proxy-stack test
 * checks both. It has its own file because main.ts starts the runner when it's imported.
 */
export const BATCH_TIMEOUT_MS = 20 * 60_000;
