import { z } from "zod";

/**
 * The scenario format's version. A document names it, and a parser refuses any other, so a
 * runner never guesses at a format it doesn't know. Bump it for any change a version 1 runner
 * would read differently.
 */
export const SCENARIO_FORMAT_VERSION = 1;

/** Caps on a scenario document. Everything bigger is refused when it's parsed. */
export const SCENARIO_LIMITS = {
  /** Scenarios in one document. */
  scenarios: 20,
  /** Steps in one scenario. */
  steps: 40,
  /** A text value: a selector's name, a value to fill, expected text, a key. */
  text: 500,
  /** A scenario's title. */
  title: 200,
  /** A URL or path. */
  url: 2048,
  /** A document given as JSON text, in bytes. */
  documentBytes: 256 * 1024,
} as const;

/**
 * The ARIA roles a `role` selector may name: the roles Playwright's `getByRole` accepts. A role
 * outside this list is refused, so a role can't carry anything but a role.
 */
export const ARIA_ROLES = [
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
] as const;

// Characters a scenario never needs, and that can make it read differently from what it does:
// C0, DEL and C1 controls other than tab and newline; every format character (\p{Cf}: bidi
// overrides and isolates, zero-width characters, the soft hyphen, tag characters, annotation
// marks ...); every default-ignorable character (variation selectors, including U+FE0F, the
// combining grapheme joiner, Mongolian free variation selectors, Hangul fillers ...); the line and
// paragraph separators; and lone surrogates. Emoji still parse: an emoji is a surrogate pair, and
// without U+FE0F it shows in its default style. The runner strips the same set from page text
// (apps/verify-runner/src/text.ts).
const CONTROL =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
/** The same characters, to strip them from text the parser writes into an error. */
const CONTROL_ALL = new RegExp(CONTROL.source, "gu");

/** Text with every character `CONTROL` refuses removed. */
export function stripControl(text: string): string {
  return text.replace(CONTROL_ALL, "");
}

// Script markup and script URLs. The runner never runs any of it (a value is typed, a selector is
// matched as text), but a scenario has no need for it, and it's the mark of injected model output.
const SCRIPT = /<\s*\/?\s*script\b|\bjavascript\s*:|\bvbscript\s*:/i;

function text(max: number) {
  return z
    .string()
    .min(1, "must not be empty")
    .max(max, `must be at most ${max} characters`)
    .refine(
      (value) => !CONTROL.test(value),
      "must not contain control, bidirectional or zero-width characters",
    )
    .refine((value) => !SCRIPT.test(value), "must not contain script markup or a script URL");
}

// A selector's text, name or label. The runner passes it to getByRole, getByLabel or getByText,
// which match it as plain text (Playwright escapes it), so selector-engine syntax such as `>>` or
// `css=` is just text there and is allowed: "Next >>" is a fine button name.
function selectorText() {
  return text(SCENARIO_LIMITS.text);
}

/**
 * Where a step goes: a path on the app (`/cart?step=2`) or an absolute http(s) URL. Whether an
 * absolute URL is on the app's own origin is checked when the scenario is parsed against that
 * origin (see `parseScenario`); a schema can't know it.
 */
const UrlSchema = text(SCENARIO_LIMITS.url).superRefine((value, ctx) => {
  const problem = urlProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** Why a URL can't appear in a scenario at all, whatever the app's origin; undefined if it can. */
export function urlProblem(value: string): string | undefined {
  if (/^\s*data\s*:/i.test(value)) return "must not be a data: URL";
  if (/\s/.test(value)) return "must not contain whitespace";
  if (value.includes("\\")) return "must not contain backslashes";
  if (value.startsWith("/")) {
    if (value.startsWith("//")) return "must be a path on the app, not a protocol-relative URL";
    const base = new URL("http://app.invalid/");
    let resolved: URL;
    try {
      resolved = new URL(value, base);
    } catch {
      return "must be a valid path";
    }
    if (resolved.origin !== base.origin) return "must be a path on the app";
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be a path starting with / or an absolute http(s) URL on the app's origin";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    // The scheme is model-written: only a well-known one is quoted.
    return KNOWN_SCHEMES.has(url.protocol)
      ? `must not use the ${url.protocol} scheme`
      : "must use the http or https scheme";
  }
  if (url.username || url.password) return "must not contain credentials";
  return undefined;
}

/** Schemes an error may name, since they're fixed words, not text a model chose. */
const KNOWN_SCHEMES = new Set([
  "about:",
  "blob:",
  "chrome:",
  "file:",
  "ftp:",
  "mailto:",
  "sms:",
  "tel:",
  "vbscript:",
  "view-source:",
  "ws:",
  "wss:",
]);

// The four ways to find an element. Each is a strict object, so `{ css: "..." }` or a stray
// field is refused.
const SELECTOR_FORMS = {
  role: z.strictObject({
    role: z.enum(ARIA_ROLES, { error: "must be an ARIA role" }),
    name: selectorText().optional(),
    exact: z.boolean().optional(),
  }),
  label: z.strictObject({ label: selectorText(), exact: z.boolean().optional() }),
  text: z.strictObject({ text: selectorText(), exact: z.boolean().optional() }),
  testId: z.strictObject({
    testId: z
      .string()
      .regex(/^[A-Za-z0-9_.:/-]{1,100}$/, "must be letters, digits and _ . : / - (at most 100)"),
  }),
};
type SelectorForm = keyof typeof SELECTOR_FORMS;

/**
 * How a step finds an element: by ARIA role (and accessible name), label, visible text or test
 * id. Never CSS, XPath or JavaScript. The form is picked by its one key, so an error names what's
 * wrong with that form rather than every form at once.
 */
export type Selector = {
  [K in SelectorForm]: z.infer<(typeof SELECTOR_FORMS)[K]>;
}[SelectorForm];

const SELECTOR_KINDS = Object.keys(SELECTOR_FORMS) as SelectorForm[];

export const SelectorSchema = z.unknown().transform((value, ctx): Selector => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    ctx.addIssue({
      code: "custom",
      message: "must be an object: { role, name? }, { label }, { text } or { testId }",
    });
    return z.NEVER;
  }
  const kinds = SELECTOR_KINDS.filter((kind) => Object.hasOwn(value, kind));
  const [kind] = kinds;
  if (kind === undefined || kinds.length > 1) {
    ctx.addIssue({
      code: "custom",
      message: "must have exactly one of role, label, text or testId (never CSS, XPath or code)",
    });
    return z.NEVER;
  }
  const parsed = SELECTOR_FORMS[kind].safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      // An unknown key keeps its code, so the parser describes it as it does any unknown field
      // (by its length, unless it's short and identifier-like), never quoting zod's message.
      ctx.addIssue(
        issue.code === "unrecognized_keys"
          ? {
              code: "unrecognized_keys",
              keys: issue.keys,
              message: issue.message,
              path: issue.path,
            }
          : { code: "custom", message: issue.message, path: issue.path },
      );
    }
    return z.NEVER;
  }
  return parsed.data;
});

// A key Playwright's keyboard understands, optionally with modifiers: "Enter", "Control+A".
const KEY =
  /^(?:(?:Control|Shift|Alt|Meta|ControlOrMeta)\+){0,3}(?:[A-Za-z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F(?:[1-9]|1[0-2]))$/;

/** The fixed action vocabulary. A step is one of these and nothing else. */
export const StepSchema = z.discriminatedUnion(
  "action",
  [
    z.strictObject({ action: z.literal("navigate"), url: UrlSchema }),
    z.strictObject({ action: z.literal("click"), target: SelectorSchema }),
    z.strictObject({
      action: z.literal("fill"),
      target: SelectorSchema,
      // Empty is allowed: filling "" clears a field.
      value: z.union([z.literal(""), text(SCENARIO_LIMITS.text)]),
    }),
    z.strictObject({
      action: z.literal("select"),
      target: SelectorSchema,
      option: text(SCENARIO_LIMITS.text),
    }),
    z.strictObject({
      action: z.literal("press"),
      key: z.string().regex(KEY, "must be a key such as Enter, Tab, a or Control+A"),
      target: SelectorSchema.optional(),
    }),
    z.strictObject({
      action: z.literal("wait_for"),
      target: SelectorSchema,
      state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    }),
    z.strictObject({ action: z.literal("expect_visible"), target: SelectorSchema }),
    z.strictObject({
      action: z.literal("expect_text"),
      target: SelectorSchema,
      text: text(SCENARIO_LIMITS.text),
      exact: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal("expect_url"),
      url: UrlSchema,
      match: z.enum(["exact", "prefix"]).optional(),
    }),
    z.strictObject({
      action: z.literal("expect_status"),
      url: UrlSchema,
      method: z.enum(["GET", "HEAD"]).optional(),
      status: z.int().min(100).max(599),
    }),
    z.strictObject({
      action: z.literal("screenshot"),
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "must be lowercase kebab-case"),
      fullPage: z.boolean().optional(),
    }),
  ],
  { error: "must be a known action with only that action's fields" },
);

/** The actions a step may take. */
export const SCENARIO_ACTIONS = StepSchema.options.map((option) => option.shape.action.value);

export const ScenarioSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "must be lowercase kebab-case"),
    title: text(SCENARIO_LIMITS.title),
    steps: z
      .array(StepSchema)
      .min(1, "needs at least one step")
      .max(SCENARIO_LIMITS.steps, `must have at most ${SCENARIO_LIMITS.steps} steps`),
  })
  .superRefine((scenario, ctx) => {
    const names = new Set<string>();
    scenario.steps.forEach((step, index) => {
      if (step.action !== "screenshot") return;
      if (names.has(step.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "name"],
          message: `repeats screenshot name "${step.name}"`,
        });
      }
      names.add(step.name);
    });
  });

export const ScenarioDocumentSchema = z
  .strictObject({
    version: z.literal(SCENARIO_FORMAT_VERSION, {
      error: `must be ${SCENARIO_FORMAT_VERSION}, the scenario format this parser reads`,
    }),
    scenarios: z
      .array(ScenarioSchema)
      .min(1, "needs at least one scenario")
      .max(SCENARIO_LIMITS.scenarios, `must have at most ${SCENARIO_LIMITS.scenarios} scenarios`),
  })
  .superRefine((document, ctx) => {
    const ids = new Set<string>();
    document.scenarios.forEach((scenario, index) => {
      if (ids.has(scenario.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["scenarios", index, "id"],
          message: `repeats scenario id "${scenario.id}"`,
        });
      }
      ids.add(scenario.id);
    });
  });

/** A short plain text field under the scenario format's text rules, for the planner's reasons. */
export { text as scenarioText };

export type Step = z.infer<typeof StepSchema>;
export type StepAction = Step["action"];
export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioDocument = z.infer<typeof ScenarioDocumentSchema>;
