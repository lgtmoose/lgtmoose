// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderPage, stubApi, stubRadixDom } from "../testing.js";
import type { ByoAlert, ByoCredentialsState } from "../types.js";
import { ByoKeysSection } from "./byo-keys.js";
import { SettingsPage } from "./settings.js";

const CREDS_STATE: ByoCredentialsState = {
  plan: "business",
  eligibility: {
    anthropic_api_key: true,
    openai_api_key: true,
    bedrock_assume_role: true,
  },
  bedrockExternalId: "lgtmoose-11111111-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  awsAccountId: "123456789012",
  credentials: [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "anthropic_api_key",
      fingerprint: "sk-ant-...wxyz",
      roleArn: null,
      externalId: null,
      region: null,
      fallbackToPool: false,
      status: "error",
      lastError: "Anthropic rejected the API key (HTTP 401).",
      lastVerifiedAt: "2026-12-12T10:00:00Z",
      createdAt: "2026-12-12T09:00:00Z",
      updatedAt: "2026-12-12T10:05:00Z",
    },
  ],
  alerts: [
    {
      credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "anthropic_api_key",
      reason: "Anthropic rejected the API key (HTTP 401).",
      fallbackToPool: false,
      paused: true,
      updatedAt: "2026-12-12T10:05:00Z",
    },
  ],
};

beforeAll(stubRadixDom);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ANTHROPIC_ID = CREDS_STATE.credentials[0]!.id;

/** Stubs the API with `replies`, renders the section for CREDS_STATE, and returns what it sent. */
function renderCreds(replies: Parameters<typeof stubApi>[0]) {
  const sent = stubApi(replies);
  const alertSnapshots: ByoAlert[][] = [];
  renderPage(
    <ByoKeysSection
      initial={CREDS_STATE}
      onAlertsChanged={(alerts) => alertSnapshots.push(alerts)}
    />,
  );
  const anthropicRow = document.querySelector('[data-byo-kind="anthropic_api_key"]') as HTMLElement;
  return { sent, alertSnapshots, anthropicRow };
}

describe("BYO Model Keys settings UI (NIC-1564)", () => {
  it("shows the masked fingerprint, the redacted error and the ExternalId trust policy", () => {
    renderCreds({});
    expect(screen.getByText("sk-ant-...wxyz")).toBeTruthy();
    expect(screen.getByText("Anthropic rejected the API key (HTTP 401).")).toBeTruthy();
    expect((screen.getByLabelText("Bedrock ExternalId") as HTMLInputElement).value).toBe(
      CREDS_STATE.bedrockExternalId,
    );
    expect(screen.getByText(/arn:aws:iam::123456789012:root/)).toBeTruthy();
  });

  it("marks the key active and clears its alert after Test connection", async () => {
    const { alertSnapshots, anthropicRow } = renderCreds({
      [`POST /api/byo-credentials/${ANTHROPIC_ID}/verify`]: {
        body: {
          ok: true,
          credential: {
            ...CREDS_STATE.credentials[0]!,
            status: "active",
            lastError: null,
            lastVerifiedAt: "2026-12-12T12:00:00Z",
          },
          message: "Anthropic API key verified.",
        },
      },
    });
    fireEvent.click(within(anthropicRow).getByRole("button", { name: "Test connection" }));
    await waitFor(() =>
      expect(within(anthropicRow).getByText("Anthropic API key verified.")).toBeTruthy(),
    );
    expect(alertSnapshots.at(-1)).toEqual([]);
  });

  it("turns on pool fallback with POST .../fallback, never PATCH", async () => {
    const { sent, anthropicRow } = renderCreds({
      [`POST /api/byo-credentials/${ANTHROPIC_ID}/fallback`]: {
        body: { credential: { ...CREDS_STATE.credentials[0]!, fallbackToPool: true } },
      },
    });
    fireEvent.click(
      within(anthropicRow).getByRole("switch", { name: /Fall back to LGTMoose Cloud pool/ }),
    );
    await waitFor(() =>
      expect(within(anthropicRow).getByText("Fallback to Cloud pool enabled.")).toBeTruthy(),
    );
    expect(sent.find((r) => r.method === "POST" && r.path.endsWith("/fallback"))?.body).toEqual({
      fallbackToPool: true,
    });
    expect(sent.every((r) => r.method !== "PATCH")).toBe(true);
  });

  it("saves a Bedrock IAM role with the displayed ExternalId", async () => {
    const { sent } = renderCreds({
      "POST /api/byo-credentials": {
        status: 201,
        body: {
          credential: {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            kind: "bedrock_assume_role",
            fingerprint: "role/MyBedrockRole",
            roleArn: "arn:aws:iam::999988887777:role/MyBedrockRole",
            externalId: CREDS_STATE.bedrockExternalId,
            region: "us-west-2",
            fallbackToPool: false,
            status: "active",
            lastError: null,
            lastVerifiedAt: "2026-12-12T12:05:00Z",
            createdAt: "2026-12-12T12:05:00Z",
            updatedAt: "2026-12-12T12:05:00Z",
          },
        },
      },
    });
    const bedrockForm = document.querySelector(
      '[data-byo-form="bedrock_assume_role"]',
    ) as HTMLElement;
    fireEvent.change(within(bedrockForm).getByLabelText("Bedrock IAM Role ARN"), {
      target: { value: "arn:aws:iam::999988887777:role/MyBedrockRole" },
    });
    fireEvent.click(within(bedrockForm).getByRole("button", { name: "Save Bedrock role" }));
    await waitFor(() => expect(screen.getByText("role/MyBedrockRole")).toBeTruthy());
    // Saving one kind keeps the credentials of other kinds listed.
    expect(document.querySelector('[data-byo-kind="anthropic_api_key"]')).not.toBeNull();
    expect(sent.find((r) => r.path === "/api/byo-credentials")?.body).toMatchObject({
      kind: "bedrock_assume_role",
      roleArn: "arn:aws:iam::999988887777:role/MyBedrockRole",
      externalId: CREDS_STATE.bedrockExternalId,
    });
  });

  it("removes the Anthropic key", async () => {
    const { anthropicRow } = renderCreds({
      [`DELETE /api/byo-credentials/${ANTHROPIC_ID}`]: {
        body: { deleted: true, id: ANTHROPIC_ID },
      },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(anthropicRow).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(document.querySelector('[data-byo-kind="anthropic_api_key"]')).toBeNull(),
    );
  });

  it("clears entered API key immediately on save and disables Bedrock on Pro plan", async () => {
    const secret = "sk-ant-api03-plaintextneverretained9999";
    stubApi({
      "POST /api/byo-credentials": {
        status: 201,
        body: {
          credential: {
            id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            kind: "anthropic_api_key",
            fingerprint: "sk-ant-...9999",
            roleArn: null,
            externalId: null,
            region: null,
            fallbackToPool: false,
            status: "active",
            lastError: null,
            lastVerifiedAt: "2026-12-12T12:00:00Z",
            createdAt: "2026-12-12T12:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
          },
        },
      },
    });
    renderPage(
      <ByoKeysSection
        initial={{
          plan: "pro",
          eligibility: {
            anthropic_api_key: true,
            openai_api_key: true,
            bedrock_assume_role: false,
          },
          bedrockExternalId: "lgtmoose-11111111-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          credentials: [],
          alerts: [],
        }}
      />,
    );

    const input = screen.getByLabelText("Anthropic API key") as HTMLInputElement;
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getByRole("button", { name: "Save Anthropic API key" }));
    await waitFor(() => expect(screen.getByText("sk-ant-...9999")).toBeTruthy());
    expect(input.value).toBe("");
    expect(document.body.textContent).not.toContain(secret);

    // Bedrock save button disabled with Business+ plan guidance.
    expect(screen.getByText(/requires a Business or Enterprise plan/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save Bedrock role" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("hides BYO Model Keys section from non-owners in SettingsPage", () => {
    renderPage(<SettingsPage settings={[]} byo={CREDS_STATE} owner={false} login="member" />);
    expect(screen.queryByText("Model keys (BYO)")).toBeNull();
    expect(screen.queryByText("sk-ant-...wxyz")).toBeNull();
  });

  it("preserves fallbackToPool=true when rotating an API key or updating a Bedrock role after toggling fallback on", async () => {
    const bedrockId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const anthropicId = CREDS_STATE.credentials[0]!.id;
    const sent = stubApi({
      [`POST /api/byo-credentials/${anthropicId}/fallback`]: {
        body: { credential: { ...CREDS_STATE.credentials[0]!, fallbackToPool: true } },
      },
      [`POST /api/byo-credentials/${bedrockId}/fallback`]: {
        body: {
          credential: {
            id: bedrockId,
            kind: "bedrock_assume_role",
            fingerprint: "role/MyBedrockRole",
            roleArn: "arn:aws:iam::999988887777:role/MyBedrockRole",
            externalId: CREDS_STATE.bedrockExternalId,
            region: "us-east-1",
            fallbackToPool: true,
            status: "active",
            lastError: null,
            lastVerifiedAt: null,
            createdAt: "2026-12-12T10:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
          },
        },
      },
      "POST /api/byo-credentials": {
        status: 200,
        body: {
          credential: {
            ...CREDS_STATE.credentials[0]!,
            fingerprint: "sk-ant-...next",
            fallbackToPool: true,
            status: "active",
            lastError: null,
          },
        },
      },
    });

    renderPage(
      <ByoKeysSection
        initial={{
          ...CREDS_STATE,
          credentials: [
            ...CREDS_STATE.credentials,
            {
              id: bedrockId,
              kind: "bedrock_assume_role",
              fingerprint: "role/MyBedrockRole",
              roleArn: "arn:aws:iam::999988887777:role/MyBedrockRole",
              externalId: CREDS_STATE.bedrockExternalId,
              region: "us-east-1",
              fallbackToPool: false,
              status: "active",
              lastError: null,
              lastVerifiedAt: null,
              createdAt: "2026-12-12T10:00:00Z",
              updatedAt: "2026-12-12T10:00:00Z",
            },
          ],
        }}
      />,
    );

    const anthropicRow = document.querySelector(
      '[data-byo-kind="anthropic_api_key"]',
    ) as HTMLElement;
    fireEvent.click(
      within(anthropicRow).getByRole("switch", { name: /Fall back to LGTMoose Cloud pool/ }),
    );
    await waitFor(() =>
      expect(within(anthropicRow).getByText("Fallback to Cloud pool enabled.")).toBeTruthy(),
    );

    // Rotate Anthropic key -> sends fallbackToPool: true.
    fireEvent.change(screen.getByLabelText("Anthropic API key"), {
      target: { value: "sk-ant-api03-rotatedsecret1234next" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rotate Anthropic API key" }));
    await waitFor(() => expect(screen.getByText("sk-ant-...next")).toBeTruthy());
    expect(sent.at(-1)?.body).toMatchObject({
      kind: "anthropic_api_key",
      fallbackToPool: true,
    });

    // Toggle Bedrock fallback ON -> update Bedrock role -> sends fallbackToPool: true.
    const bedrockRow = document.querySelector(
      '[data-byo-kind="bedrock_assume_role"]',
    ) as HTMLElement;
    fireEvent.click(
      within(bedrockRow).getByRole("switch", { name: /Fall back to LGTMoose Cloud pool/ }),
    );
    await waitFor(() =>
      expect(within(bedrockRow).getByText("Fallback to Cloud pool enabled.")).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Update Bedrock role" }));
    await waitFor(() =>
      expect(sent.filter((r) => r.path === "/api/byo-credentials")).toHaveLength(2),
    );
    expect(sent.at(-1)?.body).toMatchObject({
      kind: "bedrock_assume_role",
      fallbackToPool: true,
    });
  });
});
