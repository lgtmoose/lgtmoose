import { jsonSchemas } from "./json-schema.js";

/**
 * The configuration reference page (docs/configuration.md), generated from the JSON Schemas,
 * which are generated from the zod schemas. Written by `pnpm --filter @lgtmoose/config docs`;
 * a test fails when the committed page is out of date.
 */

type Schema = Record<string, unknown>;

export interface Row {
  key: string;
  type: string;
  required: boolean;
  default?: unknown;
  description?: string;
}

function asSchema(value: unknown): Schema | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Schema)
    : undefined;
}

function properties(schema: Schema): [string, Schema][] {
  const props = asSchema(schema.properties) ?? {};
  return Object.entries(props).flatMap(([key, value]) => {
    const child = asSchema(value);
    return child === undefined ? [] : [[key, child] as [string, Schema]];
  });
}

function requiredKeys(schema: Schema): Set<string> {
  return new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
}

/**
 * Code in a table cell. A `|` can't be escaped inside a code span the same way on GitHub and in
 * Jekyll's kramdown, so code that has one is an HTML `<code>` element with `&#124;` instead. In
 * that element, `]` is `&#93;` too: Markdown isn't code inside HTML, so a regex's `](` would
 * otherwise read as a link.
 */
export function code(text: string): string {
  if (!text.includes("|")) return `\`${text}\``;
  const html = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;")
    .replace(/\]/g, "&#93;");
  return `<code>${html}</code>`;
}

/** A one-line type: `string`, `integer, 1 to 64`, `"lean" or "standard"`, `list of string`. */
function typeOf(schema: Schema): string {
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((value) => `\`${JSON.stringify(value)}\``).join(" or ");
  }
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.oneOf) || objectForms(schema) !== undefined) {
    return "one of the forms below";
  }
  const type = schema.type;
  if (type === "array") {
    const items = asSchema(schema.items);
    // A list's items have no rows of their own when they take several forms, so the list's
    // description says what they are.
    let inner = items === undefined ? "any" : typeOf(items);
    if (items !== undefined && (Array.isArray(items.oneOf) || objectForms(items) !== undefined)) {
      inner = "object, in a form its description gives";
    }
    const min = typeof schema.minItems === "number" ? `, at least ${schema.minItems}` : "";
    return `list of ${inner}${min}`;
  }
  if (type === "object") {
    const keys = asSchema(schema.propertyNames);
    const values = asSchema(schema.additionalProperties);
    if (keys !== undefined || (values !== undefined && properties(schema).length === 0)) {
      const keyType = keys === undefined ? "string" : typeOf(keys);
      const valueType = values === undefined ? "any" : typeOf(values);
      return `map of ${keyType} to ${valueType}`;
    }
    return "object";
  }
  if (type === "integer" || type === "number") {
    const min = schema.minimum;
    const max = schema.maximum;
    if (typeof min === "number" && typeof max === "number") return `${type}, ${min} to ${max}`;
    if (typeof min === "number") return `${type}, at least ${min}`;
    return String(type);
  }
  if (type === "string" && typeof schema.pattern === "string") {
    return `string matching ${code(schema.pattern)}`;
  }
  return typeof type === "string" ? type : "any";
}

/**
 * An `anyOf` whose every form is an object with keys of its own, such as `{ url } | { port }`:
 * listed key by key, as a tagged union's forms are. Undefined for any other `anyOf`.
 */
function objectForms(schema: Schema): Schema[] | undefined {
  if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) return undefined;
  const forms = schema.anyOf.map(asSchema);
  return forms.every((form) => form !== undefined && properties(form).length > 0)
    ? (forms as Schema[])
    : undefined;
}

/** Every key under `schema`, depth first, with nested objects' keys as `parent.child`. */
function rows(schema: Schema, prefix: string, required: boolean): Row[] {
  const out: Row[] = [];
  const req = requiredKeys(schema);
  for (const [key, child] of properties(schema)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    out.push({
      key: path,
      type: typeOf(child),
      required: required && req.has(key),
      ...(child.default === undefined ? {} : { default: child.default }),
      ...(typeof child.description === "string" ? { description: child.description } : {}),
    });
    const items = child.type === "array" ? asSchema(child.items) : undefined;
    if (items !== undefined && properties(items).length > 0) {
      out.push(...rows(items, `${path}[]`, true));
    } else if (properties(child).length > 0) {
      out.push(...rows(child, path, required && req.has(key)));
    } else if (Array.isArray(child.oneOf)) {
      out.push(...variantRows(child.oneOf, path));
    } else {
      const forms = objectForms(child);
      if (forms !== undefined) out.push(...variantRows(forms, path));
    }
  }
  return out;
}

/**
 * A tagged union's keys: one row for the tag with every value it takes, then each form's other
 * keys, said to apply with that tag's value.
 */
function variantRows(oneOf: readonly unknown[], path: string): Row[] {
  const variants = oneOf.flatMap((value) => {
    const variant = asSchema(value);
    return variant === undefined ? [] : [variant];
  });
  const tagOf = (variant: Schema) =>
    properties(variant).find(([, field]) => field.const !== undefined);
  const tag = variants.map(tagOf).find((entry) => entry !== undefined);
  if (tag === undefined) {
    // Untagged forms list a key they share in the same words once, as `verify:` with and without
    // `apps` does.
    const seen = new Set<string>();
    return variants
      .flatMap((variant) => rows(variant, path, false))
      .filter((row) => {
        const text = JSON.stringify(row);
        if (seen.has(text)) return false;
        seen.add(text);
        return true;
      });
  }
  const [tagKey] = tag;
  const out: Row[] = [
    {
      key: `${path}.${tagKey}`,
      type: variants
        .flatMap((variant) => {
          const field = asSchema(asSchema(variant.properties)?.[tagKey]);
          return field?.const === undefined ? [] : [`\`${JSON.stringify(field.const)}\``];
        })
        .join(" or "),
      required: true,
      description: "Which form this is.",
    },
  ];
  for (const variant of variants) {
    const value = asSchema(asSchema(variant.properties)?.[tagKey])?.const;
    for (const row of rows(variant, path, false)) {
      if (row.key === `${path}.${tagKey}`) continue;
      const when = `With \`${tagKey}: ${JSON.stringify(value)}\`.`;
      out.push({ ...row, description: [when, row.description].filter(Boolean).join(" ") });
    }
  }
  return out;
}

/**
 * Escapes text for a Markdown table cell: outside code, the angle brackets that would read as
 * HTML (apart from `code()`'s own `<code>` tags) and pipes, which would end the cell.
 */
function cell(text: string): string {
  return text
    .replace(/\n/g, " ")
    .split("`")
    .map((part, index) =>
      index % 2 === 0
        ? part
            .replace(/<(?!\/?code>)/g, "&lt;")
            .replace(/(?<!<\/?code)>/g, "&gt;")
            .replace(/\|/g, "\\|")
        : part,
    )
    .join("`");
}

function table(list: readonly Row[]): string {
  const lines = ["| Key | Type | Default | Description |", "| --- | --- | --- | --- |"];
  for (const row of list) {
    const key = `\`${row.key}\`${row.required ? " (required)" : ""}`;
    const fallback = row.default === undefined ? "" : `\`${JSON.stringify(row.default)}\``;
    lines.push(
      `| ${cell(key)} | ${cell(row.type)} | ${cell(fallback)} | ${cell(row.description ?? "")} |`,
    );
  }
  return lines.join("\n");
}

/** Every `.lgtmoose.yaml` key, as the page lists them. */
export function repoConfigRows(): Row[] {
  const repo = jsonSchemas()["lgtmoose.repo.schema.json"];
  if (repo === undefined) throw new Error("the repository config's schema is missing");
  return rows(repo, "", true);
}

/** The whole page. Deterministic: the same schemas give the same text. */
export function configReferenceMarkdown(): string {
  const deploy = jsonSchemas()["lgtmoose.config.schema.json"];
  if (deploy === undefined) throw new Error("the deployment config's schema is missing");
  return `${[
    "<!-- Generated from packages/config by `pnpm --filter @lgtmoose/config docs`. Don't edit by hand. -->",
    "",
    "# Configuration reference",
    "",
    "Reference for every key in `lgtmoose.config.ts` and `.lgtmoose.yaml`, validated with zod at read time and backed by JSON Schemas for editor autocomplete.",
    "",
    "Both configuration files fail fast with exact key paths on invalid values, using the schemas in `packages/config/schema/`.",
    "",
    "## `lgtmoose.config.ts`: the deployment",
    "",
    "One per install, in your checkout. `lgtmoose setup` writes it; `lgtmoose deploy` reads it. Export the config through `defineConfig` from `@lgtmoose/config`.",
    "",
    table(rows(deploy, "", true)),
    "",
    "Each harness accepts only some `auth` methods: `claude-code` takes `oauth-token`, `api-key`, `bedrock` and `vertex`; `codex` takes `chatgpt-login`, `access-token` and `api-key`; `grok-build` takes `api-key` and `service-account`; `agent-sdk` takes `api-key`, `bedrock` and `vertex`. See [Providers and auth](credentials.md).",
    "",
    "A provider's `models`, `effort` and `thinkingTokens` are also [runtime settings](commands.md#runtime-settings-lgtmoose-settings): an org owner can change each tier's from the dashboard or `lgtmoose settings`, as `providers.<id>.<field>.<tier>`, and the next batch uses it. The rest of a provider stays in this file, because a deploy builds from it: which providers there are, their `harness`, `auth`, `credentials`, `vertex` and `concurrency` make the sandbox task definitions, their IAM, the egress allowlist and the credential leases. A Bedrock or Vertex provider's `models` stay here too: its task role may invoke only the pinned Bedrock models, and its tasks get the pins as `ANTHROPIC_DEFAULT_*_MODEL`. The deprecated `personalCredentials.models` is `providers.claude-personal.models`.",
    "",
    "`access`, `commandAliases` and `batchStaggerSeconds` are runtime settings too (NIC-1470), checked with this file's schema and rules. `roles` isn't: which provider each role starts on is built into the review workflow at deploy.",
    "",
    "## `.lgtmoose.yaml`: per repository",
    "",
    "Optional, at the repository's root. It's read from the PR's base branch, never from the PR itself, so a PR can't change how it's reviewed. A missing or empty file gives the defaults.",
    "",
    "A PR that changes this file has its own copy checked, never applied. An invalid copy gets one should-fix finding with the bad keys and the rules they break. An invalid `verify` or `decline` block doesn't fail reviews: the whole block is ignored until it's fixed. It gets a should-fix finding of its own, also when the PR didn't break it. A copy over 64 KB isn't checked. When the copy on the base branch is invalid, no PR into it is reviewed, the one that fixes the file included: the `LGTMoose` check fails and names the bad keys, and a person has to merge the fix. Both go by the version of LGTMoose you deployed, so upgrade before you use a key a newer version added.",
    "",
    '**Globs that start with `!` don\'t exclude files.** A file matches a list when any one of its globs does, and `!infra/docs/**` alone matches everything outside `infra/docs`. So `["infra/**", "!infra/docs/**"]` matches every file: in `skip` it skips the whole PR, and in `gate.human_approval.paths` it holds every PR for a person. To leave a folder out, list what you do want, such as `["infra/*", "infra/live/**"]`. In `conventions` the `!` is an ordinary character, so such a glob adds nothing.',
    "",
    "`!(docs)`, with parentheses, is different: a pattern for a name other than `docs`. Take care with it before a `/`: outside `conventions`, `infra/!(docs)/**` also leaves out folders whose names only start with `docs`, such as `infra/docs2`.",
    "",
    table(repoConfigRows()),
  ].join("\n")}\n`;
}
