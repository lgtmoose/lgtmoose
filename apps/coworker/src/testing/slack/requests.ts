import { createHmac } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";

/** One request as Slack sends it; see `README.md` in this folder. */
export interface RecordedRequest {
  readonly path: string;
  readonly json?: unknown;
  readonly form?: Readonly<Record<string, unknown>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * The request signed with `signingSecret` at `at`, as Slack signs it, and as API Gateway hands it
 * to the chat endpoint. A `form` field whose value isn't a string is sent as JSON text, as Slack
 * sends an interaction's `payload`.
 */
export function signedRequest(
  request: RecordedRequest,
  options: { readonly signingSecret: string; readonly at: Date },
): APIGatewayProxyEventV2 {
  const rawBody =
    request.form === undefined
      ? JSON.stringify(request.json)
      : new URLSearchParams(
          Object.entries(request.form).map(([field, value]): [string, string] => [
            field,
            typeof value === "string" ? value : JSON.stringify(value),
          ]),
        ).toString();
  const timestamp = String(Math.floor(options.at.getTime() / 1000));
  const digest = createHmac("sha256", options.signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex");
  return {
    rawPath: request.path,
    requestContext: { http: { method: "POST" }, domainName: "abc123.execute-api.test" },
    headers: {
      "content-type":
        request.form === undefined ? "application/json" : "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${digest}`,
      ...request.headers,
    },
    body: rawBody,
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}
