import { useState, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText, send } from "../api.js";
import { PriceWarnings, SpendWarnings, Table } from "../components.js";
import {
  listValue,
  settingSource,
  settingsTitle,
  settingValue,
  type SettingsSectionId,
} from "../format.js";
import { usePage } from "../page.js";
import {
  SETTINGS_CARDS,
  cardOf,
  controlOf,
  numberProblem,
  priceOf,
  rangeText,
  settingLabel,
  subgroupOf,
  type Control,
} from "../setting-options.js";
import type {
  ByoAlert,
  ByoCredentialsState,
  IgnoredOverride,
  OrgSettingsState,
  PriceWarning,
  SpendWarning,
  Setting,
} from "../types.js";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  NumberField,
  PageHeader,
  Select,
  Switch,
  TagInput,
  TextField,
} from "../ui/kit.js";
import { ToastProvider, useToast } from "../ui/toast.js";
import { BYO_CARD, ByoKeysSection } from "./byo-keys.js";
import { ORG_TEXTS, useOrgSettings } from "./org-settings.js";
import {
  cardText,
  FoundCard,
  HiddenContext,
  SettingsSections,
  useFormState,
  useSearch,
  type SettingsSection,
} from "./settings-sections.js";
import {
  loadVerifyEnvironments,
  VERIFY_CARD,
  VerifyEnvironmentsSection,
  type VerifyEnvironmentsData,
} from "./verify-environments.js";

/**
 * Runtime settings (NIC-1408): the deploy file's values with owners' overrides on top. Everyone
 * signed in can read them (`GET /api/settings`); an owner of an allowed org can change one
 * (`PUT /api/settings/{key}`) or reset it to the file's value (`DELETE`). The API checks the
 * owner rule and the value; the page only hides the controls from people who aren't owners.
 * Each setting gets the control its type calls for (`controlOf`), in sections by what it's for,
 * beside the organization's own settings, model keys and verify environments.
 */

export interface SettingsData {
  settings: Setting[];
  /**
   * Billed tiers whose spend is priced for another model (NIC-1501): each shows by its model's
   * setting, or by the prices when the model is in the deploy file only (Bedrock, Vertex).
   */
  priceWarnings?: PriceWarning[];
  /** For an owner, what to know about spend (NIC-2606), above the settings. */
  spendWarnings?: SpendWarning[];
  /** For an owner, stored overrides that apply to nothing (NIC-1474); an older API sends none. */
  ignored?: IgnoredOverride[];
  /**
   * Why the API couldn't list them (its `error`), and the stored overrides' keys when one is
   * invalid (its 409's `stored`; NIC-1452).
   */
  failed?: { error: string; stored: string[] };
  /** Owner-only Cloud BYO model credentials state (`NIC-1564`), loaded in Cloud mode. */
  byo?: ByoCredentialsState;
  byoError?: string;
  /** Owner-only Cloud Organization Settings (`NIC-1566`), loaded in Cloud mode. */
  org?: OrgSettingsState;
  orgError?: string;
  /**
   * Verify environments (NIC-1875), loaded for an owner: the repositories in orgs they own, and
   * the first one's environments or the API's reason it won't manage them.
   */
  verify?: VerifyEnvironmentsData;
}

export async function loadSettings(options?: {
  byo?: boolean;
  org?: boolean;
  /** The orgs the person owns, to load verify environments for; left out, they aren't loaded. */
  verifyOwnerOrgs?: readonly string[];
}): Promise<SettingsData> {
  const fetchByo = async (): Promise<{ byo?: ByoCredentialsState; byoError?: string }> => {
    if (options?.byo !== true) return {};
    try {
      return { byo: await api<ByoCredentialsState>("/api/byo-credentials") };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        return {};
      }
      if (error instanceof SignedOut) throw error;
      return { byoError: errorText(error) };
    }
  };
  const fetchOrg = async (): Promise<{ org?: OrgSettingsState; orgError?: string }> => {
    if (options?.org !== true) return {};
    try {
      return { org: await api<OrgSettingsState>("/api/org/settings") };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        return {};
      }
      if (error instanceof SignedOut) throw error;
      return { orgError: errorText(error) };
    }
  };
  const fetchVerify = async (): Promise<{ verify?: VerifyEnvironmentsData }> => {
    const ownerOrgs = options?.verifyOwnerOrgs;
    return ownerOrgs === undefined ? {} : { verify: await loadVerifyEnvironments(ownerOrgs) };
  };
  try {
    const [data, byoState, orgState, verifyState] = await Promise.all([
      api<SettingsData>("/api/settings"),
      fetchByo(),
      fetchOrg(),
      fetchVerify(),
    ]);
    return { ...data, ...byoState, ...orgState, ...verifyState };
  } catch (error) {
    if (!(error instanceof ApiError) || typeof error.body.error !== "string") throw error;
    const stored = Array.isArray(error.body.stored) ? error.body.stored : [];
    const [byoState, orgState, verifyState] = await Promise.all([
      fetchByo().catch(() => ({})),
      fetchOrg().catch(() => ({})),
      fetchVerify().catch(() => ({})),
    ]);
    return {
      settings: [],
      failed: {
        error: error.body.error,
        stored: stored.filter((key): key is string => typeof key === "string"),
      },
      ...byoState,
      ...orgState,
      ...verifyState,
    };
  }
}

/** A change's answer's `priceWarnings`, or undefined when it has none to give. */
function priceWarningsOf(body: Record<string, unknown>): PriceWarning[] | undefined {
  if (!Array.isArray(body.priceWarnings)) return undefined;
  return body.priceWarnings.filter(
    (warning: unknown): warning is PriceWarning =>
      typeof warning === "object" &&
      warning !== null &&
      ["providerId", "tier", "model", "message"].every(
        (field) => typeof (warning as Record<string, unknown>)[field] === "string",
      ),
  );
}

/** A change's answer's `spendWarnings`, or undefined when it has none to give. */
function spendWarningsOf(body: Record<string, unknown>): SpendWarning[] | undefined {
  if (!Array.isArray(body.spendWarnings)) return undefined;
  return body.spendWarnings.filter(
    (warning: unknown): warning is SpendWarning =>
      typeof warning === "object" &&
      warning !== null &&
      ["key", "message"].every(
        (field) => typeof (warning as Record<string, unknown>)[field] === "string",
      ),
  );
}

/** A tier's model setting, where its price warning shows. */
const modelKeyOf = (warning: PriceWarning) =>
  `providers.${warning.providerId}.models.${warning.tier}`;

/** What a change tells the page: the setting now, and the warnings now when it says. */
type Changed = (
  setting: Setting,
  priceWarnings?: PriceWarning[],
  spendWarnings?: SpendWarning[],
) => void;

/** The API's refusal of a change: its `error`, or its status. */
function refusal(status: number, body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : `The dashboard API answered ${status}.`;
}

/**
 * What an owner has entered for a setting: the text of a number, text, choice or model; whether
 * a switch is on; a list's tags and the text not yet added as one; whether a model is custom.
 */
interface Draft {
  text: string;
  checked: boolean;
  tags: string[];
  pending: string;
  custom: boolean;
}

function draftOf(value: unknown, control: Control): Draft {
  // A list's draft is its tags; `text` is for the other controls.
  const text =
    value === null || value === undefined || Array.isArray(value) ? "" : settingValue(value);
  return {
    text,
    checked: value === true,
    tags: Array.isArray(value) ? value.map(String) : [],
    pending: "",
    custom: control.kind === "model" && text !== "" && !control.aliases.includes(text),
  };
}

/** The value a draft sends, or why it can't be sent. */
function valueOf(draft: Draft, control: Control): { value: unknown } | { problem: string } {
  switch (control.kind) {
    case "switch":
      return { value: draft.checked };
    case "tags": {
      // What's typed but not yet a tag is added too. An empty list is a value: none.
      const typed = listValue(draft.pending).filter((tag) => !draft.tags.includes(tag));
      return { value: [...draft.tags, ...typed] };
    }
    case "number": {
      const problem = numberProblem(draft.text, control);
      return problem === undefined ? { value: Number(draft.text) } : { problem };
    }
    case "select":
      return draft.text === ""
        ? { problem: "Choose a value, or reset to the deploy file's." }
        : { value: draft.text };
    default:
      return draft.text.trim() === ""
        ? { problem: "Enter a value, or reset to the deploy file's." }
        : { value: draft.text.trim() };
  }
}

/** Whether a draft differs from the setting's value, as its control shows it. */
function isDirty(draft: Draft, control: Control, setting: Setting): boolean {
  return JSON.stringify(draft) !== JSON.stringify(draftOf(setting.value, control));
}

/**
 * A setting's PUT and DELETE: while one is out `busy`; the API's refusal in `message`. On
 * success, the setting as the API now has it, after telling the page (`changed`).
 */
function useChange(setting: Setting, login: string, changed: Changed) {
  const { reload } = usePage();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const path = `/api/settings/${encodeURIComponent(setting.key)}`;

  const request = async (
    method: "PUT" | "DELETE",
    value?: unknown,
  ): Promise<Setting | undefined> => {
    setBusy(true);
    setMessage("");
    try {
      const { status, body } = await send(method, path, method === "PUT" ? { value } : undefined);
      if (status !== 200) {
        setMessage(refusal(status, body));
        return undefined;
      }
      const source = body.source === "database" ? "database" : "file";
      const updated: Setting = {
        key: setting.key,
        value: body.value ?? null,
        source,
        default: setting.default,
        description: setting.description,
        // The API's answer doesn't say who or when: it was this person, now.
        ...(source === "database" ? { updatedBy: login, updatedAt: new Date().toISOString() } : {}),
      };
      changed(updated, priceWarningsOf(body), spendWarningsOf(body));
      toast(
        method === "PUT"
          ? `Saved ${setting.key}.`
          : `Reset ${setting.key} to the deploy file's value.`,
      );
      return updated;
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return undefined;
      }
      setMessage(errorText(error));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const reset = (): Promise<Setting | undefined> => {
    if (!window.confirm(`Reset ${setting.key} to the deploy file's value?`)) {
      return Promise.resolve(undefined);
    }
    return request("DELETE");
  };

  return { busy, message, setMessage, request, reset };
}

const CUSTOM = "custom…";

/** The field for a draft, by the setting's control. */
function DraftControl({
  settingKey,
  control,
  draft,
  setDraft,
  busy,
}: {
  settingKey: string;
  control: Control;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  busy: boolean;
}): ReactNode {
  const label = `New value for ${settingKey}`;
  switch (control.kind) {
    case "switch":
      return (
        <Switch
          label={label}
          checked={draft.checked}
          disabled={busy}
          onChange={(checked) => setDraft({ ...draft, checked })}
        />
      );
    case "select":
      return (
        <Select
          label={label}
          value={draft.text === "" ? undefined : draft.text}
          options={control.options.map((option) => ({ value: option, label: option }))}
          placeholder="Not set"
          disabled={busy}
          onChange={(text) => setDraft({ ...draft, text })}
        />
      );
    case "model": {
      if (control.aliases.length === 0) {
        return (
          <TextField
            aria-label={label}
            placeholder="Model name"
            value={draft.text}
            disabled={busy}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })}
          />
        );
      }
      const chosen = control.aliases.includes(draft.text) ? draft.text : undefined;
      return (
        <span className="setting__model">
          <Select
            label={label}
            value={draft.custom ? CUSTOM : chosen}
            options={[
              ...control.aliases.map((alias) => ({ value: alias, label: alias })),
              { value: CUSTOM, label: "Custom…" },
            ]}
            placeholder="Harness default"
            disabled={busy}
            onChange={(choice) =>
              setDraft(
                choice === CUSTOM
                  ? { ...draft, custom: true, text: draft.custom ? draft.text : "" }
                  : { ...draft, custom: false, text: choice },
              )
            }
          />
          {draft.custom ? (
            <TextField
              aria-label={`Custom model for ${settingKey}`}
              placeholder="Model name or ID"
              value={draft.text}
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, text: event.target.value })}
            />
          ) : undefined}
        </span>
      );
    }
    case "number":
      return (
        <NumberField
          aria-label={label}
          prefix={control.unit?.prefix}
          suffix={control.unit?.suffix}
          step={control.integer ? 1 : "any"}
          {...(control.min === undefined ? {} : { min: control.min })}
          {...(control.max === undefined ? {} : { max: control.max })}
          placeholder="Not set"
          value={draft.text}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        />
      );
    case "tags":
      return (
        <TagInput
          label={label}
          tags={draft.tags}
          pending={draft.pending}
          onChange={(tags, pending) => setDraft({ ...draft, tags, pending })}
          max={control.max}
          disabled={busy}
        />
      );
    default:
      return (
        <TextField
          aria-label={label}
          value={draft.text}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        />
      );
  }
}

/** A refusal or problem under a setting's control. */
function Problem({ message }: { message: string }): ReactNode {
  return message === "" ? undefined : (
    <pre className="setting__error" role="alert">
      {message}
    </pre>
  );
}

/**
 * An owner's control for one setting, with Save and, for an override, Reset to file. While a
 * request is out its controls are disabled; the API's refusal shows under them.
 */
function SettingEditor({
  setting,
  control,
  login,
  changed,
}: {
  setting: Setting;
  control: Control;
  login: string;
  changed: Changed;
}): ReactNode {
  const [draft, setDraft] = useState(() => draftOf(setting.value, control));
  const { busy, message, setMessage, request, reset } = useChange(setting, login, changed);
  const dirty = isDirty(draft, control, setting);
  useFormState(dirty, message);
  const save = async (): Promise<void> => {
    const next = valueOf(draft, control);
    if (!("value" in next)) {
      setMessage(next.problem);
      return;
    }
    const updated = await request("PUT", next.value);
    if (updated !== undefined) setDraft(draftOf(updated.value, control));
  };
  return (
    <form
      className="setting__editor"
      // The page checks the range itself, and says why inline.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="setting__controls">
        <DraftControl
          settingKey={setting.key}
          control={control}
          draft={draft}
          setDraft={setDraft}
          busy={busy}
        />
        <span className="setting__actions">
          <Button type="submit" size="sm" variant={dirty ? "primary" : "secondary"} disabled={busy}>
            Save
          </Button>
          {setting.source === "database" ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void reset().then((updated) => {
                  if (updated !== undefined) setDraft(draftOf(updated.value, control));
                })
              }
            >
              Reset to file
            </Button>
          ) : undefined}
        </span>
      </div>
      <Problem message={message} />
    </form>
  );
}

function OverriddenBadge({ setting }: { setting: Setting }): ReactNode {
  return setting.source === "database" ? (
    <Badge tone="accent" title={settingSource(setting)}>
      Overridden
    </Badge>
  ) : undefined;
}

const titleOfCard = (key: string): string =>
  SETTINGS_CARDS.find((card) => card.id === cardOf(key))?.title ?? "";

/** What search looks in for a setting: not its value. */
const settingText = ({ key, description }: Setting): string =>
  [titleOfCard(key), subgroupOf(key), settingLabel(key), key, description].join(" ");

const PRICES_HELP =
  "USD per million tokens, by model tier, for the cost estimate. Empty: the Claude list price.";

/** The same for the prices, which are found together. */
const pricesText = (prices: readonly Setting[]): string =>
  [
    "Budgets and prices. Prices.",
    PRICES_HELP,
    ...prices.map(({ key }) => `${key} ${PRICE_FIELDS[priceOf(key)?.field ?? ""] ?? ""}`),
  ].join(" ");

/** What search can find in a card of runtime settings: each setting, and the prices as one. */
function textsOf(settings: readonly Setting[]): string[] {
  const prices = settings.filter(({ key }) => priceOf(key) !== undefined);
  return [
    ...settings.filter(({ key }) => priceOf(key) === undefined).map(settingText),
    ...(prices.length === 0 ? [] : [pricesText(prices)]),
  ];
}

/** One setting: its name, key, description, values and source, and an owner's control. */
function SettingRow({
  setting,
  warnings,
  owner,
  login,
  changed,
}: {
  setting: Setting;
  /** The price warnings for this model setting (NIC-1501). */
  warnings: readonly PriceWarning[];
  owner: boolean;
  login: string;
  changed: Changed;
}): ReactNode {
  const control = controlOf(setting);
  const label = settingLabel(setting.key);
  const range = control.kind === "number" ? rangeText(control) : undefined;
  const hidden = !useSearch()(settingText(setting));
  return (
    <div className="setting" data-setting={setting.key} hidden={hidden}>
      <div className="setting__info">
        <div className="setting__title">
          <span className="setting__label">{label}</span>
          <OverriddenBadge setting={setting} />
        </div>
        {label === setting.key ? undefined : <code className="setting__key">{setting.key}</code>}
        {setting.description === "" ? undefined : (
          <p className="setting__description">{setting.description}</p>
        )}
        <dl className="setting__meta">
          <div>
            <dt>Current</dt>
            <dd data-current>{settingValue(setting.value)}</dd>
          </div>
          <div>
            <dt>Default</dt>
            <dd data-default>{settingValue(setting.default)}</dd>
          </div>
          {range === undefined ? undefined : (
            <div>
              <dt>Range</dt>
              <dd>{range}</dd>
            </div>
          )}
          <div>
            <dd data-source>{settingSource(setting)}</dd>
          </div>
        </dl>
        <PriceWarnings warnings={warnings} />
      </div>
      {owner ? (
        <HiddenContext value={hidden}>
          <SettingEditor setting={setting} control={control} login={login} changed={changed} />
        </HiddenContext>
      ) : undefined}
    </div>
  );
}

function SaveIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M3 7.5 5.75 10 11 4" fill="none" stroke="currentColor" strokeWidth="1.75" />
    </svg>
  );
}

function ResetIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path
        d="M3 4.5V2m0 2.5h2.5M3.3 4.4A4.5 4.5 0 1 1 2.5 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** One price in the price table: its field, Save, Reset to file, and the API's refusal. */
function PriceCell({
  setting,
  owner,
  login,
  changed,
}: {
  setting: Setting;
  owner: boolean;
  login: string;
  changed: Changed;
}): ReactNode {
  const control = controlOf(setting);
  const [draft, setDraft] = useState(() => draftOf(setting.value, control));
  const { busy, message, setMessage, request, reset } = useChange(setting, login, changed);
  const dirty = isDirty(draft, control, setting);
  useFormState(dirty, message);
  if (!owner) {
    return (
      <div className="price-cell" data-setting={setting.key} title={setting.key}>
        <span className="price-cell__value">
          {setting.value === null ? "list price" : `$${settingValue(setting.value)}`}
        </span>
        <OverriddenBadge setting={setting} />
      </div>
    );
  }
  const save = async (): Promise<void> => {
    const next = valueOf(draft, control);
    if (!("value" in next)) {
      setMessage(next.problem);
      return;
    }
    const updated = await request("PUT", next.value);
    if (updated !== undefined) setDraft(draftOf(updated.value, control));
  };
  return (
    <form
      className="price-cell"
      data-setting={setting.key}
      title={setting.key}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <span className="price-cell__row">
        <NumberField
          aria-label={`New value for ${setting.key}`}
          prefix="$"
          step="any"
          {...(control.kind === "number" && control.min !== undefined ? { min: control.min } : {})}
          {...(control.kind === "number" && control.max !== undefined ? { max: control.max } : {})}
          placeholder="list"
          value={draft.text}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        />
        <Button
          type="submit"
          size="sm"
          variant={dirty ? "primary" : "ghost"}
          className="btn--icon"
          aria-label="Save"
          title={`Save ${setting.key}`}
          disabled={busy}
        >
          <SaveIcon />
        </Button>
        {setting.source === "database" ? (
          <Button
            size="sm"
            variant="ghost"
            className="btn--icon"
            aria-label="Reset to file"
            title={`Reset ${setting.key} to the deploy file's value`}
            disabled={busy}
            onClick={() =>
              void reset().then((updated) => {
                if (updated !== undefined) setDraft(draftOf(updated.value, control));
              })
            }
          >
            <ResetIcon />
          </Button>
        ) : undefined}
      </span>
      <OverriddenBadge setting={setting} />
      <Problem message={message} />
    </form>
  );
}

const PRICE_FIELDS: Readonly<Record<string, string>> = {
  input: "Input",
  output: "Output",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
};

/** The prices as a table: a row per tier, a column per kind of token. */
function PriceTable({
  prices,
  warnings,
  ...props
}: {
  prices: readonly Setting[];
  /** Price warnings whose model has no setting here: it's in the deploy file only (NIC-1501). */
  warnings: readonly PriceWarning[];
  owner: boolean;
  login: string;
  changed: Changed;
}): ReactNode {
  const byTier = new Map<string, Map<string, Setting>>();
  const fields: string[] = [];
  for (const setting of prices) {
    const { tier, field } = priceOf(setting.key) ?? { tier: "", field: "" };
    if (!fields.includes(field)) fields.push(field);
    byTier.set(tier, (byTier.get(tier) ?? new Map<string, Setting>()).set(field, setting));
  }
  const hidden = !useSearch()(pricesText(prices));
  return (
    <div className="price-table" hidden={hidden}>
      <h3 className="subgroup">Prices</h3>
      <p className="setting__description">{PRICES_HELP}</p>
      <PriceWarnings warnings={warnings} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Tier</th>
              {fields.map((field) => (
                <th key={field}>{PRICE_FIELDS[field] ?? field}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...byTier].map(([tier, cells]) => (
              <tr key={tier}>
                <th scope="row">{tier}</th>
                {fields.map((field) => {
                  const setting = cells.get(field);
                  return (
                    <td key={field}>
                      {setting === undefined ? undefined : (
                        <HiddenContext value={hidden}>
                          <PriceCell setting={setting} {...props} />
                        </HiddenContext>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** A card's settings, under their subgroup's heading, and the prices as a table. */
function CardBody({
  settings,
  warnings,
  ...props
}: {
  settings: readonly Setting[];
  /** Price warnings: by their model's setting, or by the prices (`placed`). */
  warnings: ReturnType<typeof placed>;
  owner: boolean;
  login: string;
  changed: Changed;
}): ReactNode {
  const found = useSearch();
  const prices = settings.filter((setting) => priceOf(setting.key) !== undefined);
  const groups = new Map<string, Setting[]>();
  for (const setting of settings) {
    if (priceOf(setting.key) !== undefined) continue;
    const group = subgroupOf(setting.key) ?? "";
    groups.set(group, [...(groups.get(group) ?? []), setting]);
  }
  return (
    <>
      {[...groups].map(([group, rows]) => (
        <div
          key={group}
          className="setting-group"
          hidden={!rows.some((setting) => found(settingText(setting)))}
        >
          {group === "" ? undefined : <h3 className="subgroup">{group}</h3>}
          {rows.map((setting) => (
            <SettingRow
              key={setting.key}
              setting={setting}
              warnings={warnings.byKey.get(setting.key) ?? []}
              {...props}
            />
          ))}
        </div>
      ))}
      {prices.length === 0 ? undefined : (
        <PriceTable prices={prices} warnings={warnings.atPrices} {...props} />
      )}
    </>
  );
}

/**
 * Where each price warning shows: by its model's setting, or by the prices when the page has no
 * such setting (a Bedrock or Vertex provider's models are in the deploy file only).
 */
function placed(
  warnings: readonly PriceWarning[],
  settings: readonly Setting[],
): { byKey: Map<string, PriceWarning[]>; atPrices: PriceWarning[] } {
  const keys = new Set(settings.map((setting) => setting.key));
  const byKey = new Map<string, PriceWarning[]>();
  const atPrices: PriceWarning[] = [];
  for (const warning of warnings) {
    const key = modelKeyOf(warning);
    if (keys.has(key)) byKey.set(key, [...(byKey.get(key) ?? []), warning]);
    else atPrices.push(warning);
  }
  return { byKey, atPrices };
}

/**
 * Reset to file for a stored override while the settings can't be listed: it removes the
 * override after a confirm (`DELETE`, which the API doesn't check against the other
 * overrides), then loads the page again. For an `ignored` override (NIC-1474) it says Unset,
 * since no value of the deploy file's applies again.
 */
function ResetStored({
  settingKey,
  ignored = false,
}: {
  settingKey: string;
  ignored?: boolean;
}): ReactNode {
  const { reload } = usePage();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useFormState(false, message);

  const reset = async (): Promise<void> => {
    const question = ignored
      ? `Unset ${settingKey}? The deployment already ignores it.`
      : `Reset ${settingKey} to the deploy file's value?`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setMessage("");
    try {
      const path = `/api/settings/${encodeURIComponent(settingKey)}`;
      const { status, body } = await send("DELETE", path);
      if (status !== 200) {
        setMessage(refusal(status, body));
        return;
      }
      await reload();
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        size="sm"
        variant="danger"
        aria-label={ignored ? `Unset ${settingKey}` : undefined}
        disabled={busy}
        onClick={() => void reset()}
      >
        {ignored ? "Unset" : "Reset to file"}
      </Button>
      <Problem message={message} />
    </>
  );
}

/** A stored override that applies to nothing (NIC-1474): its key, value, why, who, and Unset. */
function IgnoredRow({ override }: { override: IgnoredOverride }): ReactNode {
  return (
    <div className="setting" data-ignored={override.key}>
      <div className="setting__info">
        <code className="setting__key">{override.key}</code>
        <p className="setting__description">Ignored: {override.reason}</p>
        <dl className="setting__meta">
          <div>
            <dt>Stored</dt>
            <dd data-current>{settingValue(override.value)}</dd>
          </div>
          <div>
            <dd data-source>{settingSource({ ...override, source: "database" })}</dd>
          </div>
        </dl>
      </div>
      <div className="setting__editor">
        <ResetStored settingKey={override.key} ignored />
      </div>
    </div>
  );
}

/** Cards of a section, and what search can find in them. */
type Cards = Pick<SettingsSection, "content" | "texts">;

const OWNERS_ONLY = (
  <p role="note" className="callout">
    Only org owners can change settings.
  </p>
);

/**
 * Every setting by section; owners get a control per setting to change it. When the API can't list
 * the runtime settings, its message above the sections that are left, with each stored override
 * and, for an owner, its Reset.
 */
export function SettingsPage({
  settings: initial,
  priceWarnings: initialWarnings,
  spendWarnings: initialSpendWarnings,
  ignored = [],
  failed,
  byo,
  byoError,
  org,
  orgError,
  verify,
  owner,
  login,
  onByoAlerts,
}: SettingsData & {
  owner: boolean;
  login: string;
  onByoAlerts?: ((alerts: ByoAlert[]) => void) | undefined;
}): ReactNode {
  const [settings, setSettings] = useState(initial);
  const [priceWarnings, setPriceWarnings] = useState(initialWarnings ?? []);
  const [spendWarnings, setSpendWarnings] = useState(initialSpendWarnings ?? []);
  const changed: Changed = (updated, warnings, spend) => {
    setSettings((now) => now.map((each) => (each.key === updated.key ? updated : each)));
    if (warnings !== undefined) setPriceWarnings(warnings);
    if (spend !== undefined) setSpendWarnings(spend);
  };
  const showByo = owner && (byo !== undefined || byoError !== undefined);
  const refreshRuntimeSettings = async (): Promise<void> => {
    try {
      const fresh = await api<SettingsData>("/api/settings");
      setSettings(fresh.settings);
      if (fresh.priceWarnings !== undefined) setPriceWarnings(fresh.priceWarnings);
    } catch {
      // Non-fatal refresh if settings endpoint is unavailable in a test stub.
    }
  };
  const orgCards = useOrgSettings({
    initial: owner ? org : undefined,
    onTicketsChanged: refreshRuntimeSettings,
  });
  const orgSection = (id: keyof typeof ORG_TEXTS): Cards | undefined =>
    orgCards[id] === undefined ? undefined : { texts: ORG_TEXTS[id], content: orgCards[id] };
  const warnings = placed(priceWarnings, settings);
  /** The runtime settings' cards of a section. */
  const runtimeCards = (section: SettingsSectionId): { texts: string[]; card: ReactNode }[] =>
    SETTINGS_CARDS.filter((card) => card.section === section).flatMap((card) => {
      const listed = settings.filter((setting) => cardOf(setting.key) === card.id);
      if (listed.length === 0) return [];
      const texts = textsOf(listed);
      return [
        {
          texts,
          card: (
            <FoundCard
              key={card.id}
              title={card.title}
              description={card.description}
              texts={texts}
            >
              <CardBody
                settings={listed}
                warnings={warnings}
                owner={owner}
                login={login}
                changed={changed}
              />
            </FoundCard>
          ),
        },
      ];
    });
  /** A section, with other cards before or after its runtime settings; none when it's empty. */
  const section = (
    id: SettingsSectionId,
    { before, after }: { before?: Cards | undefined; after?: Cards | undefined } = {},
  ): SettingsSection[] => {
    const cards = runtimeCards(id);
    if (before === undefined && after === undefined && cards.length === 0) return [];
    return [
      {
        id,
        title: settingsTitle(id, { keys: showByo }),
        texts: [
          ...(before?.texts ?? []),
          ...cards.flatMap(({ texts }) => texts),
          ...(after?.texts ?? []),
        ],
        content: (
          <>
            {before?.content}
            {cards.map(({ card }) => card)}
            {after?.content}
          </>
        ),
      },
    ];
  };
  const ignoredCard = {
    title: settingsTitle("ignored", { keys: showByo }),
    description: "Stored overrides that apply to nothing. Unset the ones you no longer need.",
    fields: ignored.map(({ key }) => key).join(" "),
  };
  const sections = [
    ...section("repositories", { before: orgSection("repositories") }),
    ...section("models", {
      after: showByo
        ? {
            texts: [cardText(BYO_CARD)],
            content: (
              <ByoKeysSection initial={byo} loadError={byoError} onAlertsChanged={onByoAlerts} />
            ),
          }
        : undefined,
    }),
    ...section("spend", { before: orgSection("spend") }),
    ...section("reviews"),
    ...section("commands"),
    ...section("tickets", { before: orgSection("tickets") }),
    ...section("access", { after: orgSection("access") }),
    ...section("verify", {
      after:
        owner && verify !== undefined
          ? {
              texts: [cardText(VERIFY_CARD)],
              content: <VerifyEnvironmentsSection {...verify} />,
            }
          : undefined,
    }),
    ...section("ignored", {
      after:
        owner && ignored.length > 0
          ? {
              texts: [cardText(ignoredCard)],
              content: (
                <FoundCard {...ignoredCard}>
                  <div className="setting-group">
                    {ignored.map((override) => (
                      <IgnoredRow key={override.key} override={override} />
                    ))}
                  </div>
                </FoundCard>
              ),
            }
          : undefined,
    }),
    ...section("other"),
  ];
  const showOrgError = owner && orgError !== undefined;
  return (
    <ToastProvider>
      <PageHeader
        title="Settings"
        description={
          failed === undefined
            ? "Runtime settings: the deploy file's values, with any overrides on top. A change applies to work that starts after it. Reset to file removes the override, so the deploy file's value applies again."
            : undefined
        }
      />
      {failed === undefined ? undefined : (
        <div className="callout callout--danger">
          <pre className="setting__error" role="alert">
            {failed.error}
          </pre>
        </div>
      )}
      {owner ? <SpendWarnings warnings={spendWarnings} /> : OWNERS_ONLY}
      {showOrgError ? (
        <p role="alert" className="callout callout--danger">
          {`The organization's settings couldn't be loaded: ${orgError}`}
        </p>
      ) : undefined}
      {failed === undefined || failed.stored.length === 0 ? undefined : (
        <Card
          title="Stored overrides"
          description="Reset the invalid override, and the deploy file's value applies again."
        >
          <Table
            headings={["Stored override", ...(owner ? ["Change"] : [])]}
            rows={failed.stored.map((key) => [
              <code>{key}</code>,
              ...(owner ? [<ResetStored settingKey={key} />] : []),
            ])}
          />
        </Card>
      )}
      {sections.length === 0 && failed === undefined && !showOrgError ? (
        <EmptyState title="No runtime settings">This deployment has none to show.</EmptyState>
      ) : undefined}
      {sections.length === 0 ? undefined : <SettingsSections sections={sections} />}
    </ToastProvider>
  );
}
