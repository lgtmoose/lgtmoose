import { CLOUD_BEDROCK_REGIONS } from "@lgtmoose/config/browser";
import { useState, type ReactNode } from "react";
import { SignedOut, errorText, post, send } from "../api.js";
import { usePage } from "../page.js";
import type {
  ByoAlert,
  ByoCredential,
  ByoCredentialStatus,
  ByoCredentialsState,
  ByoProviderKind,
} from "../types.js";
import { Badge, Button, Select, Switch, TextField, type BadgeTone } from "../ui/kit.js";
import { FormState, FoundCard, useFormState, type CardText } from "./settings-sections.js";

/**
 * Owner-only BYO Model Keys management section (`NIC-1564`), rendered inside Settings in Cloud
 * mode. Never holds or displays plaintext secrets after submission; displays masked fingerprints,
 * redacted error status, connection test triggers, per-credential pool fallback switches, and
 * tenant-bound cross-account Bedrock AssumeRole trust configuration.
 */

const KIND_LABELS: Readonly<Record<ByoProviderKind, string>> = {
  anthropic_api_key: "Anthropic API key",
  openai_api_key: "OpenAI API key",
  bedrock_assume_role: "Amazon Bedrock IAM role",
};

export function byoKindLabel(kind: ByoProviderKind): string {
  return KIND_LABELS[kind];
}

function statusTone(status: ByoCredentialStatus): BadgeTone {
  switch (status) {
    case "active":
      return "accent";
    case "error":
      return "danger";
    case "disabled":
      return "neutral";
  }
}

function deriveAlerts(credentials: readonly ByoCredential[]): ByoAlert[] {
  return credentials
    .filter((cred) => cred.status === "error")
    .map((cred) => ({
      credentialId: cred.id,
      kind: cred.kind,
      reason: cred.lastError ?? "Credential authentication failed.",
      fallbackToPool: cred.fallbackToPool,
      paused: !cred.fallbackToPool,
      updatedAt: cred.updatedAt,
    }));
}

function upsertInList(
  credentials: readonly ByoCredential[],
  updated: ByoCredential,
): ByoCredential[] {
  const rest = credentials.filter((item) => item.id !== updated.id && item.kind !== updated.kind);
  return [updated, ...rest];
}

function formatVerifiedAt(iso: string | null): string {
  if (iso === null) return "Not verified yet";
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

function responseError(status: number, body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : `The dashboard API answered ${status}.`;
}

function trustPolicyJson(awsAccountId: string | undefined, externalId: string): string {
  const account = awsAccountId ?? "<LGTMOOSE_AWS_ACCOUNT_ID>";
  return JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: `arn:aws:iam::${account}:root` },
          Action: "sts:AssumeRole",
          Condition: {
            StringEquals: { "sts:ExternalId": externalId },
          },
        },
      ],
    },
    null,
    2,
  );
}

const BEDROCK_REGION_OPTIONS = [...CLOUD_BEDROCK_REGIONS]
  .sort()
  .map((region) => ({ value: region, label: region }));

function ConfiguredCredentialRow({
  credential,
  busy,
  feedback,
  onVerify,
  onToggleFallback,
  onRemove,
}: {
  credential: ByoCredential;
  busy: boolean;
  feedback?: { ok: boolean; text: string } | undefined;
  onVerify: (id: string) => void;
  onToggleFallback: (id: string, next: boolean) => void;
  onRemove: (credential: ByoCredential) => void;
}): ReactNode {
  const label = byoKindLabel(credential.kind);
  useFormState(false, feedback?.ok === false ? feedback : undefined);
  return (
    <div className="byo-item" data-byo-kind={credential.kind}>
      <div className="byo-item__header">
        <div className="byo-item__title-row">
          <strong className="byo-item__title">{label}</strong>
          <Badge tone={statusTone(credential.status)}>{credential.status}</Badge>
          <code className="byo-fingerprint">{credential.fingerprint}</code>
        </div>
        <div className="byo-item__actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => onVerify(credential.id)}
          >
            Test connection
          </Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => onRemove(credential)}>
            Remove
          </Button>
        </div>
      </div>

      <dl className="setting__meta">
        {credential.region === null ? undefined : (
          <div>
            <dt>Region</dt>
            <dd>{credential.region}</dd>
          </div>
        )}
        <div>
          <dt>Last verified</dt>
          <dd>{formatVerifiedAt(credential.lastVerifiedAt)}</dd>
        </div>
        {credential.externalId === null ? undefined : (
          <div>
            <dt>ExternalId</dt>
            <dd>
              <code>{credential.externalId}</code>
            </dd>
          </div>
        )}
      </dl>

      <div className="byo-fallback">
        <Switch
          label={`Fall back to LGTMoose Cloud pool on auth failure for ${label}`}
          checked={credential.fallbackToPool}
          disabled={busy}
          onChange={(next) => onToggleFallback(credential.id, next)}
        />
        <span className="byo-fallback__text">
          <strong>Fall back to LGTMoose Cloud pool on auth failure</strong>
          {credential.fallbackToPool
            ? " — Enabled: failed BYO runs automatically fail over to the shared LGTMoose Cloud pool."
            : " — Off by default: auth or role failures pause reviews for this provider instead of billing the Cloud pool."}
        </span>
      </div>

      {credential.status === "error" || credential.lastError !== null ? (
        <div className="callout callout--danger byo-item__error" role="alert">
          {credential.lastError ?? "Credential authentication failed."}
        </div>
      ) : undefined}

      {feedback === undefined ? undefined : (
        <p
          role={feedback.ok ? "status" : "alert"}
          className={feedback.ok ? "byo-feedback" : "byo-feedback byo-feedback--error"}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}

function ApiKeyForm({
  kind,
  eligible,
  hasExisting,
  existingFallback,
  placeholder,
  busy,
  onSave,
}: {
  kind: "anthropic_api_key" | "openai_api_key";
  eligible: boolean;
  hasExisting: boolean;
  existingFallback?: boolean | undefined;
  placeholder: string;
  busy: boolean;
  onSave: (
    kind: "anthropic_api_key" | "openai_api_key",
    apiKey: string,
    fallback: boolean,
  ) => Promise<boolean>;
}): ReactNode {
  const label = byoKindLabel(kind);
  const [apiKey, setApiKey] = useState("");
  const [fallbackOverride, setFallbackOverride] = useState<{
    base: boolean | undefined;
    value: boolean;
  }>();
  const [problem, setProblem] = useState("");
  const inputId = `byo-${kind}-input`;
  const fallbackToPool =
    fallbackOverride !== undefined && fallbackOverride.base === existingFallback
      ? fallbackOverride.value
      : (existingFallback ?? false);

  useFormState(apiKey !== "" || fallbackToPool !== (existingFallback ?? false));

  const submit = async (): Promise<void> => {
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      setProblem("Enter a valid API key (at least 8 characters).");
      return;
    }
    setProblem("");
    const ok = await onSave(kind, trimmed, fallbackToPool);
    if (ok) {
      setApiKey("");
      setFallbackOverride(undefined);
    }
  };

  return (
    <form
      className="byo-form"
      data-byo-form={kind}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h3 className="subgroup">{label}</h3>
      {eligible ? undefined : (
        <p className="muted" role="note">
          Requires a Pro, Business, or Enterprise plan.
        </p>
      )}
      <div className="byo-form__row">
        <label className="byo-form__label" htmlFor={inputId}>
          {hasExisting ? `Rotate ${label}` : `Add ${label}`}
        </label>
        <input
          id={inputId}
          type="text"
          className="field masked"
          aria-label={label}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          disabled={busy || !eligible}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </div>
      <div className="byo-form__footer">
        <Switch
          label={`Default fallback to Cloud pool for ${label}`}
          checked={fallbackToPool}
          disabled={busy || !eligible}
          onChange={(value) => setFallbackOverride({ base: existingFallback, value })}
        />
        <span className="muted">Fall back to Cloud pool on auth failure</span>
        <Button type="submit" size="sm" variant="primary" disabled={busy || !eligible}>
          {hasExisting ? `Rotate ${label}` : `Save ${label}`}
        </Button>
      </div>
      {problem === "" ? undefined : (
        <p role="alert" className="byo-feedback byo-feedback--error">
          {problem}
        </p>
      )}
    </form>
  );
}

/** What the card says it's for; `state` is undefined when it couldn't be loaded. */
export const byoCard = (state: ByoCredentialsState | undefined): CardText => ({
  title: "Model keys (BYO)",
  description:
    state === undefined
      ? "Bring your own Anthropic, OpenAI, or Amazon Bedrock credentials for multi-tenant Cloud reviews."
      : `Bring your own API keys or cross-account Amazon Bedrock IAM role (plan: ${state.plan}). Keys are encrypted per tenant and never displayed again once saved.`,
  fields:
    "Anthropic API key. OpenAI API key. Model credentials. Fall back to Cloud pool on auth failure. Tenant ExternalId. IAM Role ARN. AWS Region.",
});

export function ByoKeysSection({
  initial,
  loadError,
  onAlertsChanged,
}: {
  initial?: ByoCredentialsState | undefined;
  loadError?: string | undefined;
  onAlertsChanged?: ((alerts: ByoAlert[]) => void) | undefined;
}): ReactNode {
  const { reload } = usePage();
  const [state, setState] = useState<ByoCredentialsState | undefined>(initial);
  const [busyKey, setBusyKey] = useState<string | undefined>();
  const [formNotice, setFormNotice] = useState<{ ok: boolean; text: string } | undefined>();
  const [itemFeedback, setItemFeedback] = useState<Record<string, { ok: boolean; text: string }>>(
    {},
  );
  const [copiedExtId, setCopiedExtId] = useState(false);

  const existingBedrock = state?.credentials.find((c) => c.kind === "bedrock_assume_role");
  const [roleArn, setRoleArn] = useState(existingBedrock?.roleArn ?? "");
  const [region, setRegion] = useState(existingBedrock?.region ?? "us-east-1");
  const [bedrockFallbackOverride, setBedrockFallbackOverride] = useState<{
    base: boolean | undefined;
    value: boolean;
  }>();
  const baseBedrockFallback = existingBedrock?.fallbackToPool;
  const bedrockFallback =
    bedrockFallbackOverride !== undefined && bedrockFallbackOverride.base === baseBedrockFallback
      ? bedrockFallbackOverride.value
      : (baseBedrockFallback ?? false);

  if (loadError !== undefined && state === undefined) {
    return (
      <FoundCard {...byoCard(state)}>
        <div className="callout callout--danger" role="alert">
          {loadError}
        </div>
      </FoundCard>
    );
  }
  if (state === undefined) return undefined;

  const commitCredentials = (nextCredentials: ByoCredential[]): void => {
    const nextAlerts = deriveAlerts(nextCredentials);
    setBedrockFallbackOverride(undefined);
    setState((prev) =>
      prev === undefined ? prev : { ...prev, credentials: nextCredentials, alerts: nextAlerts },
    );
    onAlertsChanged?.(nextAlerts);
  };

  const saveApiKey = async (
    kind: "anthropic_api_key" | "openai_api_key",
    apiKey: string,
    fallbackToPool: boolean,
  ): Promise<boolean> => {
    setBusyKey(kind);
    setFormNotice(undefined);
    try {
      const { status, body } = await post("/api/byo-credentials", {
        kind,
        apiKey,
        fallbackToPool,
      });
      if (status >= 400) {
        setFormNotice({ ok: false, text: responseError(status, body) });
        return false;
      }
      const saved = body.credential as ByoCredential | undefined;
      if (saved !== undefined) {
        commitCredentials(upsertInList(state.credentials, saved));
      }
      setFormNotice({ ok: true, text: `Saved ${byoKindLabel(kind)}.` });
      return true;
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return false;
      }
      setFormNotice({ ok: false, text: errorText(error) });
      return false;
    } finally {
      setBusyKey(undefined);
    }
  };

  const saveBedrockRole = async (): Promise<void> => {
    const trimmedArn = roleArn.trim();
    if (trimmedArn === "") {
      setFormNotice({ ok: false, text: "Enter an IAM Role ARN." });
      return;
    }
    const externalId = existingBedrock?.externalId ?? state.bedrockExternalId;
    setBusyKey("bedrock_assume_role");
    setFormNotice(undefined);
    try {
      const { status, body } = await post("/api/byo-credentials", {
        kind: "bedrock_assume_role",
        roleArn: trimmedArn,
        region,
        ...(existingBedrock === undefined ? { externalId } : {}),
        fallbackToPool: bedrockFallback,
      });
      if (status >= 400) {
        setFormNotice({ ok: false, text: responseError(status, body) });
        return;
      }
      const saved = body.credential as ByoCredential | undefined;
      if (saved !== undefined) {
        commitCredentials(upsertInList(state.credentials, saved));
      }
      setFormNotice({ ok: true, text: "Saved Amazon Bedrock IAM role." });
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setFormNotice({ ok: false, text: errorText(error) });
    } finally {
      setBusyKey(undefined);
    }
  };

  const verifyCredential = async (credentialId: string): Promise<void> => {
    setBusyKey(credentialId);
    try {
      const { status, body } = await post(
        `/api/byo-credentials/${encodeURIComponent(credentialId)}/verify`,
        {},
      );
      if (status >= 400) {
        setItemFeedback((prev) => ({
          ...prev,
          [credentialId]: { ok: false, text: responseError(status, body) },
        }));
        return;
      }
      const updated = body.credential as ByoCredential | undefined;
      if (updated !== undefined) {
        commitCredentials(upsertInList(state.credentials, updated));
      }
      const ok = body.ok === true;
      const defaultMsg = ok ? "Connection verified." : "Connection verification failed.";
      const message = typeof body.message === "string" ? body.message : defaultMsg;
      setItemFeedback((prev) => ({ ...prev, [credentialId]: { ok, text: message } }));
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setItemFeedback((prev) => ({
        ...prev,
        [credentialId]: { ok: false, text: errorText(error) },
      }));
    } finally {
      setBusyKey(undefined);
    }
  };

  const toggleFallback = async (credentialId: string, fallbackToPool: boolean): Promise<void> => {
    setBusyKey(credentialId);
    try {
      const { status, body } = await post(
        `/api/byo-credentials/${encodeURIComponent(credentialId)}/fallback`,
        { fallbackToPool },
      );
      if (status >= 400) {
        setItemFeedback((prev) => ({
          ...prev,
          [credentialId]: { ok: false, text: responseError(status, body) },
        }));
        return;
      }
      const updated = body.credential as ByoCredential | undefined;
      if (updated !== undefined) {
        commitCredentials(upsertInList(state.credentials, updated));
      }
      setItemFeedback((prev) => ({
        ...prev,
        [credentialId]: {
          ok: true,
          text: fallbackToPool
            ? "Fallback to Cloud pool enabled."
            : "Fallback disabled: auth errors will pause reviews.",
        },
      }));
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setItemFeedback((prev) => ({
        ...prev,
        [credentialId]: { ok: false, text: errorText(error) },
      }));
    } finally {
      setBusyKey(undefined);
    }
  };

  const removeCredential = async (credential: ByoCredential): Promise<void> => {
    if (!window.confirm(`Remove ${byoKindLabel(credential.kind)} (${credential.fingerprint})?`)) {
      return;
    }
    setBusyKey(credential.id);
    try {
      const { status, body } = await send(
        "DELETE",
        `/api/byo-credentials/${encodeURIComponent(credential.id)}`,
      );
      if (status >= 400) {
        setItemFeedback((prev) => ({
          ...prev,
          [credential.id]: { ok: false, text: responseError(status, body) },
        }));
        return;
      }
      commitCredentials(state.credentials.filter((item) => item.id !== credential.id));
      if (credential.kind === "bedrock_assume_role") {
        setRoleArn("");
        setRegion("us-east-1");
      }
      setFormNotice({ ok: true, text: `Removed ${byoKindLabel(credential.kind)}.` });
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setItemFeedback((prev) => ({
        ...prev,
        [credential.id]: { ok: false, text: errorText(error) },
      }));
    } finally {
      setBusyKey(undefined);
    }
  };

  const displayExternalId = existingBedrock?.externalId ?? state.bedrockExternalId;
  const copyExternalId = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(displayExternalId);
      setCopiedExtId(true);
    } catch {
      setCopiedExtId(false);
    }
  };

  return (
    <FoundCard {...byoCard(state)}>
      <FormState
        unsaved={
          roleArn.trim() !== (existingBedrock?.roleArn ?? "") ||
          region !== (existingBedrock?.region ?? "us-east-1") ||
          bedrockFallback !== (baseBedrockFallback ?? false)
        }
        problem={formNotice?.ok === false ? formNotice : undefined}
      />
      <div className="byo-keys">
        {state.credentials.length === 0 ? (
          <p className="muted">
            No BYO model credentials configured yet. Reviews use the LGTMoose Cloud pool.
          </p>
        ) : (
          <div className="byo-list">
            {state.credentials.map((credential) => (
              <ConfiguredCredentialRow
                key={credential.id}
                credential={credential}
                busy={busyKey !== undefined}
                feedback={itemFeedback[credential.id]}
                onVerify={(id) => void verifyCredential(id)}
                onToggleFallback={(id, next) => void toggleFallback(id, next)}
                onRemove={(cred) => void removeCredential(cred)}
              />
            ))}
          </div>
        )}

        {formNotice === undefined ? undefined : (
          <p
            role={formNotice.ok ? "status" : "alert"}
            className={formNotice.ok ? "byo-feedback" : "byo-feedback byo-feedback--error"}
          >
            {formNotice.text}
          </p>
        )}

        <div className="byo-forms">
          <ApiKeyForm
            kind="anthropic_api_key"
            eligible={state.eligibility.anthropic_api_key}
            hasExisting={state.credentials.some((c) => c.kind === "anthropic_api_key")}
            existingFallback={
              state.credentials.find((c) => c.kind === "anthropic_api_key")?.fallbackToPool
            }
            placeholder="sk-ant-..."
            busy={busyKey !== undefined}
            onSave={saveApiKey}
          />

          <ApiKeyForm
            kind="openai_api_key"
            eligible={state.eligibility.openai_api_key}
            hasExisting={state.credentials.some((c) => c.kind === "openai_api_key")}
            existingFallback={
              state.credentials.find((c) => c.kind === "openai_api_key")?.fallbackToPool
            }
            placeholder="sk-..."
            busy={busyKey !== undefined}
            onSave={saveApiKey}
          />

          <form
            className="byo-form"
            data-byo-form="bedrock_assume_role"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void saveBedrockRole();
            }}
          >
            <h3 className="subgroup">{byoKindLabel("bedrock_assume_role")}</h3>
            {state.eligibility.bedrock_assume_role ? undefined : (
              <p className="muted" role="note">
                Cross-account Amazon Bedrock requires a Business or Enterprise plan.
              </p>
            )}

            <div className="byo-trust">
              <div className="byo-form__row">
                <label className="byo-form__label" htmlFor="byo-bedrock-external-id">
                  Tenant ExternalId
                </label>
                <div className="byo-copy-row">
                  <TextField
                    id="byo-bedrock-external-id"
                    aria-label="Bedrock ExternalId"
                    value={displayExternalId}
                    readOnly
                  />
                  <Button size="sm" variant="secondary" onClick={() => void copyExternalId()}>
                    {copiedExtId ? "Copied" : "Copy ExternalId"}
                  </Button>
                </div>
              </div>
              <p className="setting__description">
                Add this trust policy condition to your IAM role so only your organization&apos;s
                LGTMoose reviews can assume it:
              </p>
              <pre className="byo-trust__json">
                {trustPolicyJson(state.awsAccountId, displayExternalId)}
              </pre>
            </div>

            <div className="byo-form__row">
              <label className="byo-form__label" htmlFor="byo-bedrock-role-arn">
                IAM Role ARN
              </label>
              <TextField
                id="byo-bedrock-role-arn"
                aria-label="Bedrock IAM Role ARN"
                placeholder="arn:aws:iam::123456789012:role/LgtmooseBedrock"
                value={roleArn}
                disabled={busyKey !== undefined || !state.eligibility.bedrock_assume_role}
                onChange={(event) => setRoleArn(event.target.value)}
              />
            </div>

            <div className="byo-form__row">
              <label className="byo-form__label">AWS Region</label>
              <Select
                label="Bedrock AWS region"
                value={region}
                options={BEDROCK_REGION_OPTIONS}
                disabled={busyKey !== undefined || !state.eligibility.bedrock_assume_role}
                onChange={setRegion}
              />
            </div>

            <div className="byo-form__footer">
              <Switch
                label="Default fallback to Cloud pool for Amazon Bedrock IAM role"
                checked={bedrockFallback}
                disabled={busyKey !== undefined || !state.eligibility.bedrock_assume_role}
                onChange={(value) =>
                  setBedrockFallbackOverride({ base: baseBedrockFallback, value })
                }
              />
              <span className="muted">Fall back to Cloud pool on auth failure</span>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={busyKey !== undefined || !state.eligibility.bedrock_assume_role}
              >
                {existingBedrock === undefined ? "Save Bedrock role" : "Update Bedrock role"}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </FoundCard>
  );
}
