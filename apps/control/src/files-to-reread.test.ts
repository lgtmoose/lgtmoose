import { describe, expect, it, vi } from "vitest";
import {
  filesToReread,
  REREAD_LIMITS,
  type FilesToReread,
  type MovedFile,
  type PullFile,
  type RereadInput,
} from "./files-to-reread.js";

const FULL = "f".repeat(40);
const LATER = "a".repeat(40);

/** A file whose text went from `before` to `after`: its changed lines are those between the two ends they share. */
function moved(path: string, before: string | undefined, after: string | undefined): MovedFile {
  const old = before?.split("\n") ?? [];
  const now = after?.split("\n") ?? [];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start++;
  let end = 0;
  while (
    end < old.length - start &&
    end < now.length - start &&
    old.at(-1 - end) === now.at(-1 - end)
  ) {
    end++;
  }
  const range = (length: number) =>
    Array.from({ length: length - end - start }, (_, i) => start + i + 1);
  return { path, before, after, removed: range(old.length), added: range(now.length) };
}

const file = (
  path: string,
  text: PullFile["text"] | undefined,
  over: Partial<PullFile> = {},
): PullFile => ({
  path,
  changedLines: 100,
  text: text ?? { missing: "deleted" },
  readAt: FULL,
  ...over,
});

/** Files no change here touches or relates to, so what's due stays a small part. */
const others = Array.from({ length: 12 }, (_, i) =>
  file(`other/unrelated${i}.ts`, `export const unrelated${i} = ${i};\n`),
);

/**
 * A pull request fully reviewed at `FULL`. `fix` is then pushed and read by an incremental
 * review; the `rest` was last read at the full review.
 */
function afterFix(
  fix: MovedFile | MovedFile[],
  rest: Record<string, string>,
  over: Partial<RereadInput> = {},
): FilesToReread {
  const fixes = [fix].flat();
  return filesToReread({
    files: [
      ...fixes.map((one) => file(one.path, one.after, { readAt: LATER })),
      ...Object.entries(rest).map(([path, text]) => file(path, text)),
      ...others,
    ],
    fullReviewAt: FULL,
    movedSince: new Map([
      [FULL, fixes],
      [LATER, []],
    ]),
    findings: [],
    ...over,
  });
}

const paths = (result: FilesToReread) =>
  result.kind === "files" ? result.due.map(({ path }) => path) : result.reason;

const limits = (body: string, name = "getLimit") =>
  `import { env } from "./env.js";\n\nexport function ${name}(plan: Plan): number {\n${body}\n}\n`;

describe("a fix that breaks an untouched file of the same pull request", () => {
  it("selects the caller of a function whose result changed its unit", () => {
    const result = afterFix(
      moved("src/limits.ts", limits("  return plan.usd;"), limits("  return plan.usd * 100;")),
      {
        "src/checkout.ts": `import { getLimit } from "./limits.js";\nif (total > getLimit(plan)) stop();\n`,
        "src/report.ts": `export const report = () => print("done");\n`,
      },
    );
    expect(result).toEqual({
      kind: "files",
      due: [
        {
          path: "src/checkout.ts",
          because: { kind: "uses", name: "getlimit", changedIn: "src/limits.ts" },
        },
      ],
    });
  });

  it.each<[string, MovedFile, string, string]>([
    [
      "a new required parameter of a multi-line signature",
      moved(
        "src/pay.ts",
        "export async function capture(\n  id: string,\n): Promise<void> {\n  await send(id);\n}\n",
        "export async function capture(\n  id: string,\n  key: string,\n): Promise<void> {\n  await send(id);\n}\n",
      ),
      "src/retry.ts",
      "await capture(order.id);\n",
    ],
    [
      "a removed export",
      moved(
        "src/money.ts",
        "export const one = 1;\nexport const toCents = (usd: number) => usd * 100;\n",
        "export const one = 1;\n",
      ),
      "src/cart.ts",
      'import { toCents } from "./money.js";\n',
    ],
    [
      "a renamed export, by its old name",
      moved("src/limits.ts", limits("  return 1;", "maxOrder"), limits("  return 1;")),
      "src/cart.ts",
      "check(maxOrder(plan));\n",
    ],
    [
      "a name no longer exported again",
      moved(
        "src/api.ts",
        'export {\n  toCents,\n  toDollars,\n} from "./money.js";\n',
        'export {\n  toDollars,\n} from "./money.js";\n',
      ),
      "src/cart.ts",
      'import { toCents } from "./api.js";\n',
    ],
    [
      "a type's member, used without naming the type",
      moved(
        "src/order.ts",
        "export interface Order {\n  totalCents: number;\n  id: string;\n}\n",
        "export interface Order {\n  totalCents?: number;\n  id: string;\n}\n",
      ),
      "src/receipt.ts",
      "print(order.totalCents.toFixed(2));\n",
    ],
    [
      "a schema's key",
      moved(
        "src/schema.ts",
        "export const body = z.object({\n  quantity: z.number(),\n});\n",
        "export const body = z.object({\n  quantity: z.string(),\n});\n",
      ),
      "src/handler.ts",
      "reserve(input.quantity + 1);\n",
    ],
    [
      "an auth check taken out of a function",
      moved(
        "src/auth.ts",
        "export async function loadOrder(id: string, user: User) {\n  assertOwner(user);\n  return find(id);\n}\n",
        "export async function loadOrder(id: string, user: User) {\n  return find(id);\n}\n",
      ),
      "src/routes.ts",
      "router.get('/order/:id', async (req) => loadOrder(req.params.id, req.user));\n",
    ],
    [
      "a top-level statement, by who imports the module",
      moved("src/server.ts", "app.use(auth);\napp.use(routes);\n", "app.use(routes);\n"),
      "src/start.ts",
      'import "./server.js";\n',
    ],
    [
      "a top-level statement of an index file, by who imports its folder",
      moved("src/hooks/index.ts", "run(1);\n", "run(2);\n"),
      "src/start.ts",
      'import "./hooks";\n',
    ],
    [
      "a setting in a YAML file",
      moved(
        "deploy/app.yaml",
        "env:\n  MAX_RETRIES: 3\n  mode: a\n",
        "env:\n  MAX_ATTEMPTS: 3\n  mode: a\n",
      ),
      "src/env.ts",
      'load("app.yaml");\nexport const retries = Number(process.env.MAX_RETRIES);\n',
    ],
    [
      "a column in a migration, in another naming style",
      moved(
        "db/004.sql",
        "ALTER TABLE orders ADD COLUMN total_cents int;\n",
        "ALTER TABLE orders ADD COLUMN total_usd int;\n",
      ),
      "src/orders.ts",
      'load("db/004.sql");\nreturn row.totalCents;\n',
    ],
    [
      "the body of a multi-line signature",
      moved(
        "src/pay.ts",
        "export async function capture(\n  id: string,\n): Promise<void> {\n  await send(id);\n}\n",
        "export async function capture(\n  id: string,\n): Promise<void> {\n  await post(id);\n}\n",
      ),
      "src/retry.ts",
      "await capture(order.id);\n",
    ],
    [
      "the index of its own folder",
      moved("src/hooks/index.ts", "run(1);\n", "run(2);\n"),
      "src/hooks/one.ts",
      'import ".";\n',
    ],
    [
      "a constant it subtracts",
      moved("limits.go", "const OrderMax = 5\n", "const OrderMax = 500\n"),
      "cart.go",
      "left := OrderMax-total\n",
    ],
    [
      "a Python constant",
      moved("app/limits.py", "MAX_ORDER = 5\n", "MAX_ORDER = 500\n"),
      "app/cart.py",
      "from app import limits\n\nif total > limits.MAX_ORDER:\n    stop()\n",
    ],
    [
      "a Python method",
      moved(
        "app/limits.py",
        "class Limits:\n    def order_max(self):\n        # USD\n        return 5\n",
        "class Limits:\n    def order_max(self):\n        # USD\n        return 500\n",
      ),
      "app/cart.py",
      "if total > shop.order_max():\n    stop()\n",
    ],
    [
      "a Go function",
      moved(
        "limits.go",
        "func (s *Shop) OrderMax() int {\n\treturn 5\n}\n",
        "func (s *Shop) OrderMax() int {\n\treturn 500\n}\n",
      ),
      "cart.go",
      "if total > shop.OrderMax() {\n",
    ],
    [
      "a Java constant",
      moved(
        "Limits.java",
        "public class Limits {\n  public static final int ORDER_MAX = 5;\n}\n",
        "public class Limits {\n  public static final int ORDER_MAX = 500;\n}\n",
      ),
      "Cart.java",
      "if (total > ORDER_MAX) stop();\n",
    ],
    [
      "a function after a template string whose text starts its lines",
      moved(
        "src/help.ts",
        "export function printUsage() {\n  const help = `\nUsage: tool\n  mode: fast\n`;\n  return help;\n}\n",
        "export function printUsage() {\n  const help = `\nUsage: tool\n  mode: slow\n`;\n  return help;\n}\n",
      ),
      "src/cli.ts",
      'import { printUsage } from "./help.js";\n',
    ],
    [
      "a template string's text that looks like an assignment",
      moved(
        "src/help.ts",
        "export function printUsage() {\n  return `\nspeed = fast\n`;\n}\n",
        "export function printUsage() {\n  return `\nspeed = slow\n`;\n}\n",
      ),
      "src/cli.ts",
      'import { printUsage } from "./help.js";\n',
    ],
  ])("selects the file that relies on %s", (_, fix, path, text) => {
    expect(paths(afterFix(fix, { [path]: text }))).toEqual([path]);
  });

  it("selects the users of a file that was renamed or deleted", () => {
    const users = {
      "src/a.ts": 'import { x } from "./old-name.js";\n',
      "src/b.py": "import old_name\n",
    };
    const renamed = { ...moved("src/new.ts", "f();\n", "f();\n"), oldPath: "src/old-name.ts" };
    expect(paths(afterFix(renamed, users))).toEqual(["src/a.ts", "src/b.py"]);
    const gone = moved("src/old-name.ts", "f();\n", undefined);
    expect(paths(afterFix(gone, users))).toEqual(["src/a.ts", "src/b.py"]);
  });

  it("selects who imports a deleted file, though they use none of its names", () => {
    const gone = moved("src/old-name.ts", "export const alpha = 1;\n", undefined);
    const users = { "src/a.ts": 'import "./old-name.js";\n' };
    expect(paths(afterFix(gone, users))).toEqual(["src/a.ts"]);
  });

  it("takes a call that opens a block for no declaration, and a word in code for no import", () => {
    const text = "chain(run()).with({\n  size: 1,\n});\n";
    const users = {
      "src/a.ts": 'import "./server.js";\n',
      "src/b.ts": "chain(server);\n",
    };
    const fix = moved("src/server.ts", text, text.replace("1", "2"));
    expect(paths(afterFix(fix, users))).toEqual(["src/a.ts"]);
  });

  it("follows a constructor by its class", () => {
    const text = "export class Shop {\n  constructor() {\n    run(1);\n  }\n}\n";
    const fix = moved("src/shop.ts", text, text.replace("1", "2"));
    const users = {
      "src/a.ts": 'import { Shop } from "./shop.js";\n',
      "src/b.ts": "class B { constructor() {} }\n",
    };
    expect(paths(afterFix(fix, users))).toEqual(["src/a.ts"]);
  });

  it("selects a changed file's test, but nothing for a changed test", () => {
    const source = "export function getLimit() {\n  return 1;\n}\n";
    const test = "it('works', () => {\n  run(1);\n});\n";
    expect(
      paths(
        afterFix(moved("src/limits.ts", source, source.replace("1", "2")), {
          "src/limits.test.ts": test,
          "test/test_limits.py": "x = 1\n",
          "src/limits.css": "a {}\n",
        }),
      ),
    ).toEqual(["src/limits.test.ts", "test/test_limits.py"]);
    expect(
      paths(
        afterFix(moved("src/limits.test.ts", test, test.replace("1", "2")), {
          "src/limits.ts": source,
        }),
      ),
    ).toEqual([]);
  });

  it("follows a helper of the tests only to other tests", () => {
    const fix = moved(
      "test/helper.ts",
      "export function makeOrder() {\n  return 1;\n}\n",
      "export function makeOrder() {\n  return 2;\n}\n",
    );
    expect(
      paths(
        afterFix(fix, { "test/cart.test.ts": "makeOrder();\n", "src/shop.ts": "makeOrder();\n" }),
      ),
    ).toEqual(["test/cart.test.ts"]);
  });
});

describe("what was read since the change", () => {
  const one = limits("  return 1;");
  const two = limits("  return 2;");
  const user = "getLimit(plan);\n";
  const fixed = moved("src/limits.ts", one, two);

  it("isn't due again until something it relates to moves", () => {
    const at = (since: MovedFile[]) =>
      paths(
        filesToReread({
          files: [
            file("src/limits.ts", two, { readAt: LATER }),
            file("src/a.ts", user, { readAt: LATER }),
            ...others,
          ],
          fullReviewAt: FULL,
          movedSince: new Map([
            [FULL, [fixed]],
            [LATER, since],
          ]),
          findings: [],
        }),
      );
    expect(at([])).toEqual([]);
    // limits.ts imports it.
    expect(at([moved("src/env.ts", "let a = 1;\n", "let a = 2;\n")])).toEqual(["src/limits.ts"]);
    expect(at([moved("src/new.ts", undefined, "getOther();\n")])).toEqual([]);
    expect(at([moved("src/more.ts", limits("  return 1;"), limits("  return 3;"))])).toEqual([
      "src/limits.ts",
      "src/a.ts",
    ]);
  });

  it("is due when a fix was undone after it was read, though the pull request is as at the full review", () => {
    // Fixed at LATER, where a.ts was read again; then reverted, so nothing differs from FULL.
    const result = filesToReread({
      files: [
        file("src/limits.ts", one, { readAt: "b".repeat(40) }),
        file("src/a.ts", user, { readAt: LATER }),
        ...others,
      ],
      fullReviewAt: FULL,
      movedSince: new Map([
        [FULL, []],
        [LATER, [moved("src/limits.ts", two, one)]],
        ["b".repeat(40), []],
      ]),
      findings: [],
    });
    expect(paths(result)).toEqual(["src/a.ts"]);
  });

  it("is due when never read, or changed since its own last read", () => {
    const result = filesToReread({
      files: [file("src/limits.ts", two), file("src/new.ts", "", { readAt: undefined }), ...others],
      fullReviewAt: FULL,
      movedSince: new Map([[FULL, [fixed]]]),
      findings: [],
    });
    expect(result).toEqual({
      kind: "files",
      due: [
        { path: "src/limits.ts", because: { kind: "changed" } },
        { path: "src/new.ts", because: { kind: "unread" } },
      ],
    });
  });

  it("is due with an earlier finding once anything moved", () => {
    const fix = moved("src/zeta.ts", undefined, "zeta();\n");
    const rest = { "src/a.ts": "a();\n", "src/b.ts": "b();\n" };
    const findings = [
      { path: "src/a.ts", why: "protected" as const },
      { path: "src/a.ts", why: "closed" as const },
      { path: "src/b.ts", why: "protected" as const },
    ];
    expect(afterFix(fix, rest, { findings })).toEqual({
      kind: "files",
      due: [
        { path: "src/a.ts", because: { kind: "finding", why: "closed" } },
        { path: "src/b.ts", because: { kind: "finding", why: "protected" } },
      ],
    });
    expect(paths(afterFix([], rest, { findings, movedSince: new Map([[FULL, []]]) }))).toEqual([]);
  });

  it("isn't due for prose, an import line or a comment", () => {
    const rest = { "src/a.ts": 'getLimit(plan); // see limits\nimport "./limits.js";\n' };
    const text = limits("  return 1;");
    for (const fix of [
      moved("docs/limits.md", "getLimit is 1\n", "getLimit is 2\n"),
      moved("src/limits.ts", text, text.replace("./env.js", "./environment.js")),
      moved(
        "src/limits.ts",
        text,
        text.replace("\n\n", "\n\n/**\n * getLimit in USD.\n */\n// Note\n"),
      ),
    ]) {
      expect(paths(afterFix(fix, rest))).toEqual([]);
    }
  });

  it("isn't due, nor is a full review, for a comment in a YAML file or a style sheet", () => {
    for (const fix of [
      moved("deploy/app.yaml", "# one\na: 1\n", "# two\na: 1\n"),
      moved("src/theme.css", "/* one */\na {}\n", "/* two */\na {}\n"),
    ]) {
      expect(paths(afterFix(fix, { "src/a.ts": "a();\n" }))).toEqual([]);
    }
  });

  it("reads only the code spans of prose", () => {
    const rest = { "docs/a.md": "Call `getLimit(plan)`.\n", "docs/b.md": "To getLimit, ask.\n" };
    expect(paths(afterFix(fixed, rest))).toEqual(["docs/a.md"]);
  });
});

describe("a full review instead", () => {
  const text = "export function getLimit() {\n  return 1;\n}\n";
  const fix = moved("src/limits.ts", text, text.replace("1", "2"));
  const reason = (over: Partial<RereadInput>, rest: Record<string, string> = {}) =>
    paths(afterFix(fix, rest, over));

  it("when a commit can't be compared", () => {
    expect(reason({ movedSince: new Map([[LATER, []]]) })).toMatch(/last full review's commit/);
    expect(reason({ movedSince: new Map([[FULL, [fix]]]) })).toMatch(/earlier review read/);
  });

  it("when more changed than the limits, in share or in lines", () => {
    const added = (lines: number): MovedFile => ({
      ...fix,
      before: `${text}${"\n".repeat(lines)}`,
      after: `${text}${" \n".repeat(lines)}`,
      removed: [],
      added: Array.from({ length: lines }, (_, i) => i + 1),
    });
    const at = (lines: number, each: number) =>
      paths(
        filesToReread({
          files: [
            file("src/limits.ts", added(lines).after, { readAt: LATER, changedLines: each }),
            ...others.slice(0, 9).map((one) => ({ ...one, changedLines: each })),
          ],
          fullReviewAt: FULL,
          movedSince: new Map([
            [FULL, [added(lines)]],
            [LATER, []],
          ]),
          findings: [],
        }),
      );
    expect(at(250, 100)).toEqual([]);
    expect(at(251, 100)).toMatch(/too much changed/);
    expect(at(REREAD_LIMITS.changedLines, 10_000)).toEqual([]);
    expect(at(REREAD_LIMITS.changedLines + 1, 10_000)).toMatch(/too much changed/);
  });

  it("when the changes could affect most files, or most of the lines", () => {
    const uses = (count: number, changedLines: number) =>
      paths(
        filesToReread({
          files: [
            file("src/limits.ts", fix.after, { readAt: LATER }),
            ...others.slice(0, 9).map((one, i) => ({
              ...one,
              ...(i < count ? { text: "getLimit();\n", changedLines } : {}),
            })),
          ],
          fullReviewAt: FULL,
          movedSince: new Map([
            [FULL, [fix]],
            [LATER, []],
          ]),
          findings: [],
        }),
      );
    expect(uses(5, 100)).toHaveLength(5);
    expect(uses(6, 1)).toMatch(/most of the pull request/);
    expect(uses(1, 900)).toHaveLength(1);
    expect(uses(1, 901)).toMatch(/most of the pull request/);
  });

  it("when a change can't be traced to any file", () => {
    for (const lost of [
      moved("src/server.ts", "app.use(auth);\n", "app.use(open);\n"),
      moved("deploy/app.yaml", "replicas: 1\n", "replicas: 2\n"),
      moved("src/short.ts", "export const db = 1;\n", "export const db = 2;\n"),
      moved("src/long.ts", `run(${"1".repeat(3000)});\n`, "go();\n"),
      {
        path: "logo.png",
        before: undefined,
        after: undefined,
        removed: [],
        added: [],
        binary: true,
      },
    ] satisfies MovedFile[]) {
      expect(paths(afterFix(lost, { "src/a.ts": "a();\n" }))).toMatch(/can't be traced/);
    }
    const long = moved("src/long.ts", `run(${"1".repeat(3000)});\n`, "");
    expect(paths(afterFix(long, {}))).toMatch(/can't be traced/);
    // The file itself, and its own name in it, don't count as found.
    const own = moved("src/server.ts", 'f("./server.js");\n', 'g("./server.js");\n');
    expect(paths(afterFix(own, {}))).toMatch(/can't be traced/);
  });

  it("but not when another file names it too, whatever their order", () => {
    const text = 'f("./server.js");\n';
    const files = [
      file("src/a.ts", 'import "./server.js";\n'),
      file("src/server.ts", text.replace("f", "g"), { readAt: LATER }),
    ];
    for (const ordered of [files, files.toReversed()]) {
      expect(
        paths(
          afterFix(
            moved("src/server.ts", text, text.replace("f", "g")),
            {},
            {
              files: [...ordered, ...others],
            },
          ),
        ),
      ).toEqual(["src/a.ts"]);
    }
  });

  it("when a closed finding is in no file of the pull request", () => {
    expect(reason({ findings: [{ path: undefined, why: "closed" }] })).toMatch(/finding closed/);
    expect(reason({ findings: [{ path: "gone.ts", why: "closed" }] })).toMatch(/finding closed/);
  });

  it("when a protected finding is in no file of the pull request, as after a rename", () => {
    for (const path of [undefined, "gone.ts"]) {
      expect(reason({ findings: [{ path, why: "protected" }] })).toMatch(/protected category/);
    }
  });
});

describe("bounded work", () => {
  /** A text that fails the test when it's searched. */
  const unread = (length: number) =>
    new Proxy(
      {},
      {
        get: (_, key) => {
          if (key === "length") return length;
          throw new Error(`read ${String(key)}`);
        },
      },
    ) as string;

  it("reads no text past the limits on files and characters", () => {
    const many = Array.from({ length: REREAD_LIMITS.files + 1 }, (_, i) =>
      file(`f${i}.ts`, unread(1)),
    );
    const input = { fullReviewAt: FULL, movedSince: new Map([[FULL, []]]), findings: [] };
    expect(paths(filesToReread({ ...input, files: many }))).toMatch(/too many files/);
    const big = [file("a.ts", "x".repeat(REREAD_LIMITS.characters + 1))];
    const searched = vi.spyOn(String.prototype, "matchAll");
    try {
      expect(paths(filesToReread({ ...input, files: big }))).toMatch(/too much text/);
      expect(searched).not.toHaveBeenCalled();
    } finally {
      searched.mockRestore();
    }
    const history = { path: "b.ts", before: unread(REREAD_LIMITS.characters), after: undefined };
    expect(
      paths(
        filesToReread({
          ...input,
          files: [file("a.ts", "x")],
          movedSince: new Map([[FULL, [{ ...history, removed: [1], added: [] }]]]),
        }),
      ),
    ).toMatch(/too much text/);
  });

  it("stops at too many names", () => {
    const names = Array.from({ length: REREAD_LIMITS.names + 1 }, (_, i) => `name${i}`);
    const huge = others.map((one) => ({ ...one, changedLines: 10_000 }));
    // Under the limit on lines by listing the names 10 to a line.
    const packed = Array.from(
      { length: Math.ceil(names.length / 10) },
      (_, i) => `export const { ${names.slice(i * 10, i * 10 + 10).join(", ")} } = x;`,
    );
    const at = (lines: string[]) =>
      paths(
        filesToReread({
          files: huge,
          fullReviewAt: FULL,
          movedSince: new Map([[FULL, [moved("src/a.ts", undefined, lines.join("\n"))]]]),
          findings: [],
        }),
      );
    expect(at(packed)).toMatch(/too many names/);
    expect(at(packed.slice(0, 10))).toEqual([]);
  });

  it("visits each block around the changed lines once, however deep", () => {
    // Each line opens a block inside the last. Reading `names` for each of a line's blocks again
    // would fold 500,000 names here.
    const depth = 1_000;
    const deep = Array.from({ length: depth }, (_, i) => `${" ".repeat(i)}class Level${i} {`);
    const folded = vi.spyOn(String.prototype, "toLowerCase");
    try {
      filesToReread({
        files: others.map((one) => ({ ...one, changedLines: 10_000 })),
        fullReviewAt: FULL,
        movedSince: new Map([
          [FULL, [{ ...moved("a.ts", undefined, deep.join("\n")), before: "" }]],
        ]),
        findings: [],
      });
      expect(folded.mock.calls.length).toBeGreaterThan(depth);
      expect(folded.mock.calls.length).toBeLessThan(depth * 20);
    } finally {
      folded.mockRestore();
    }
  });

  it("takes generated JSON only when a changed file names it", () => {
    const snapshot = file("db/0072_snapshot.json", '{ "orders": { "limits": 1 } }', {
      changedLines: 1_001,
    });
    const at = (before: string, data: PullFile) =>
      paths(
        filesToReread({
          files: [data, ...others],
          fullReviewAt: FULL,
          movedSince: new Map([[FULL, [moved("src/limits.ts", before, before.replace("1", "2"))]]]),
          findings: [],
        }),
      );
    const orders = "export const orders = 1;\n";
    expect(at(orders, snapshot)).toEqual([]);
    expect(at(`${orders}load("./0072_snapshot.json");\n`, snapshot)).toEqual([snapshot.path]);
    expect(at(orders, { ...snapshot, changedLines: 1_000 })).toEqual([snapshot.path]);
  });

  it("keeps hostile names and paths as plain data", () => {
    const names = ["__proto__", "constructor", "hasOwnProperty", "toString"];
    for (const name of names) {
      const fix = moved(
        `src/${name}.ts`,
        `export const ${name} = 1;\n`,
        `export const ${name} = 2;\n`,
      );
      const result = afterFix(fix, { "src/a.ts": `import "./${name}.js";\n${name}();\n` });
      expect(paths(result)).toEqual(["src/a.ts"]);
    }
    const odd = "src/$(rm -rf)\n`.*+?[(`.ts";
    const fix = moved(odd, "export const limit = 1;\n", "export const limit = 2;\n");
    expect(paths(afterFix(fix, { "src/a.ts": "limit();\n", "(a+)+$": "limit" }))).toEqual([
      "src/a.ts",
      "(a+)+$",
    ]);
  });
});

/**
 * The rule to hold: no break that can be traced gives "nothing due". Each case expects the user's
 * file, or a full review.
 */
describe("a traceable break", () => {
  /** Replaces one part of a text, which must be there. */
  const change = (path: string, text: string, from: string, to: string) => {
    expect(text).toContain(from);
    return moved(path, text, text.replace(from, to));
  };
  /** The same, with another, named change in the file that some other file uses. */
  const hidden = (path: string, text: string, from: string, to: string) => {
    const fix = change(path, `export const visibleName = 1;\n${text}`, from, to);
    const after = fix.after?.replace("visibleName = 1", "visibleName = 2");
    return { ...fix, after, removed: [1, ...fix.removed], added: [1, ...fix.added] };
  };
  const tsClass =
    "export class Basket {\n  @Column()\n  total = 1;\n  constructor() {\n    this.count = 5;\n  }\n  reset() {\n    this.amount = 5;\n    this.tax = 1;\n  }\n}\n";
  const tsTypes =
    "export interface Repo {\n  findAll(): Promise<Row[]>;\n  tax: number;\n}\nexport type Line = { quantity: number };\nexport enum State {\n  Open,\n}\n";
  const python =
    "@cached\ndef load_rates():\n    return 1\n\n\nclass Basket:\n    tax = 1\n\n    def __init__(self):\n        self.total = 5\n\n    @property\n    def amount(self):\n        return 1\n\n\nregister(1)\n";
  const go =
    'package billing\n\ntype Basket struct {\n\tTotal int64\n\tTax   int64\n}\n\ntype Store interface {\n\tFind(id string) error\n}\n\nvar _ = setup("a")\n';
  const java =
    "public class Order {\n  @NotNull\n  private String code;\n  int tax = 1;\n  public Order(String code) {\n    this.code = code;\n  }\n}\n";
  const csharp =
    "public class Order {\n  public int Total { get; set; }\n  public string Code;\n}\npublic record Line(int Tax);\n";
  const kotlin =
    "class Order {\n  lateinit var code: String\n  val tax = 1\n  init {\n    register(1)\n  }\n}\ndata class Line(val quantity: Int)\n";
  const ts = 'import { x } from "./order.js";\nuse(x);\n';
  const css = ".header {\n  display: none;\n}\n\n.order-total {\n  display: block;\n}\n";
  const view = "CREATE VIEW order_totals AS\nSELECT id\nFROM orders\nWHERE paid;\n";

  it.each<[string, MovedFile, string, string]>([
    [
      "TypeScript: a statement next to a named change",
      hidden("src/order.ts", "app.use(auth);\n", "app.use(auth);\n", ""),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: an interface's method",
      change("src/order.ts", tsTypes, "Row[]", "Row"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a short member",
      change("src/order.ts", tsTypes, "tax: number", "tax: string"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a one-line type",
      change("src/order.ts", tsTypes, "quantity: number", "quantity: string"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: an enum's value",
      change("src/order.ts", tsTypes, "Open", "Closed"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a removed decorator",
      change("src/order.ts", tsClass, "  @Column()\n", ""),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a property a constructor sets",
      change("src/order.ts", tsClass, "count = 5", "count = 6"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a property a method sets",
      change("src/order.ts", tsClass, "amount = 5", "amount = 6"),
      "src/a.ts",
      "print(order.amount);\n",
    ],
    [
      "TypeScript: a short property a method sets",
      change("src/order.ts", tsClass, "tax = 1", "tax = 2"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a short function",
      hidden("src/order.ts", "export function add(a) {\n  return a;\n}\n", "return a", "return b"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a short name taken from an object",
      change("src/order.ts", "export const { tax, total } = rates(1);\n", "1", "2"),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a default function without a name",
      change("src/order.ts", "export default function (p) {\n  return p.a;\n}\n", "p.a", "p.b"),
      "src/a.ts",
      'import total from "./order.js";\n',
    ],
    [
      "TypeScript: a default function imported under another name",
      change(
        "src/order.ts",
        "export default function quote(p) {\n  return p.a;\n}\n",
        "p.a",
        "p.b",
      ),
      "src/a.ts",
      'import total from "./order.js";\n',
    ],
    [
      "TypeScript: a function exported as the default later on",
      change(
        "src/order.ts",
        "function quote(p) {\n  return p.a;\n}\nexport default quote;\n",
        "p.a",
        "p.b",
      ),
      "src/a.ts",
      'import total from "./order.js";\n',
    ],
    [
      "TypeScript: a function in `export { … as default }`",
      change(
        "src/order.ts",
        "function quote(p) {\n  return p.a;\n}\nexport { quote as default };\n",
        "p.a",
        "p.b",
      ),
      "src/a.ts",
      'import total from "./order.js";\n',
    ],
    [
      "JavaScript: `module.exports`",
      change(
        "src/order.js",
        "function quote(p) {\n  return p.a;\n}\nmodule.exports = quote;\n",
        "p.a",
        "p.b",
      ),
      "src/a.js",
      'const total = require("./order");\n',
    ],
    [
      "TypeScript: an import that now comes from elsewhere",
      change(
        "src/order.ts",
        'import { round } from "./floor.js";\nexport const total = (n) => round(n);\n',
        "floor",
        "ceil",
      ),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a removed import that had an effect",
      change(
        "src/order.ts",
        'import "./polyfill.js";\nstart();\n',
        'import "./polyfill.js";\n',
        "",
      ),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: `export *` removed",
      change(
        "src/order.ts",
        'export * from "./money.js";\nexport * from "./tax.js";\n',
        'export * from "./tax.js";\n',
        "",
      ),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a short name no longer exported again",
      change(
        "src/order.ts",
        'export { total } from "./money.js";\nexport { tax } from "./tax.js";\n',
        'export { tax } from "./tax.js";\n',
        "",
      ),
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a statement, by an index that exports it again",
      hidden("src/order.ts", "register(1);\n", "register(1)", "register(2)"),
      "src/index.ts",
      'export * from "./order.js";\n',
    ],
    ["TypeScript: a deleted file", moved("src/order.ts", tsTypes, undefined), "src/a.ts", ts],
    [
      "TypeScript: a renamed file",
      { ...moved("src/new.ts", tsTypes, tsTypes), oldPath: "src/order.ts" },
      "src/a.ts",
      ts,
    ],
    [
      "TypeScript: a short member of a type's member",
      change(
        "src/order.ts",
        "export interface Basket {\n  totals: {\n    tax: number;\n  };\n}\n",
        "tax: number",
        "tax: string",
      ),
      "src/a.ts",
      ts,
    ],
    [
      "a list of globs, where `/*` starts no comment",
      change("config/ignore.txt", "/*\n// two\ndist\n", "two", "three"),
      "src/a.ts",
      'load("config/ignore.txt");\n',
    ],
    [
      "Vue: a component",
      change(
        "src/Order.vue",
        "<script>\nfunction quote() {\n  return 1;\n}\n</script>\n",
        "1",
        "2",
      ),
      "src/a.ts",
      'import total from "./Order.vue";\n',
    ],
    [
      "Python: a class attribute",
      change("app/order.py", python, "    tax = 1", "    tax = 2"),
      "app/a.py",
      "from app.order import thing\n",
    ],
    [
      "Python: an attribute set in `__init__`",
      change("app/order.py", python, "self.total = 5", "self.total = 6"),
      "app/a.py",
      "from app.order import thing\n",
    ],
    [
      "Python: a removed annotation of a method",
      change("app/order.py", python, "    @property\n", ""),
      "app/a.py",
      "from app.order import thing\n",
    ],
    [
      "Python: a removed annotation of a function",
      change("app/order.py", python, "@cached\n", ""),
      "app/a.py",
      "from app.order import thing\n",
    ],
    [
      "Python: a top-level call",
      change("app/order.py", python, "register(1)", "register(2)"),
      "app/a.py",
      "from app import order\n",
    ],
    [
      "Go: a struct's field",
      change("internal/billing/types.go", go, "Total int64", "Total int32"),
      "cmd/a.go",
      'import "acme.test/internal/billing"\n',
    ],
    [
      "Go: a short field",
      change("internal/billing/types.go", go, "Tax   int64", "Tax   int32"),
      "cmd/a.go",
      'import "acme.test/internal/billing"\n',
    ],
    [
      "Go: an interface's method",
      change("internal/billing/types.go", go, "id string", "id int"),
      "cmd/a.go",
      'import "acme.test/internal/billing"\n',
    ],
    [
      "Go: a top-level change that holds a common word",
      change("internal/billing/setup.go", go, 'setup("a")', 'setup("b")'),
      "cmd/a.go",
      'import "acme.test/internal/billing"\n',
    ],
    [
      "Java: a field",
      change("app/Order.java", java, "String code;", "Integer code;"),
      "app/A.java",
      "Order order;\n",
    ],
    [
      "Java: a short field",
      change("app/Order.java", java, "tax = 1", "tax = 2"),
      "app/A.java",
      "Order order;\n",
    ],
    [
      "Java: a removed annotation",
      change("app/Order.java", java, "  @NotNull\n", ""),
      "app/A.java",
      "Order order;\n",
    ],
    [
      "C#: a property",
      change("app/Order.cs", csharp, "int Total", "long Total"),
      "app/A.cs",
      "Order order;\n",
    ],
    [
      "C#: a field",
      change("app/Order.cs", csharp, "string Code", "int Code"),
      "app/A.cs",
      "Order order;\n",
    ],
    [
      "C#: a one-line record",
      change("app/Order.cs", csharp, "int Tax", "long Tax"),
      "app/A.cs",
      "Order order;\n",
    ],
    [
      "Kotlin: a property",
      change("app/Order.kt", kotlin, "code: String", "code: Int"),
      "app/A.kt",
      "val x: Order\n",
    ],
    [
      "Kotlin: a short property",
      change("app/Order.kt", kotlin, "tax = 1", "tax = 2"),
      "app/A.kt",
      "val x: Order\n",
    ],
    [
      "Kotlin: an initializer",
      change("app/Order.kt", kotlin, "register(1)", "register(2)"),
      "app/A.kt",
      "val x: Order\n",
    ],
    [
      "CSS: a rule, by who uses the class",
      change("src/theme.css", css, "display: block", "display: flex"),
      "src/a.tsx",
      '<b className="order-total" />;\n',
    ],
    [
      "CSS: a rule, by who loads the file",
      change("src/theme.css", css, "display: block", "display: flex"),
      "src/a.ts",
      'import "./theme.css";\n',
    ],
    [
      "SQL: a view's body",
      change("db/views.sql", view, "WHERE paid", "WHERE sent"),
      "src/a.ts",
      'query("select * from order_totals");\n',
    ],
    [
      "SQL: a query loaded by path",
      change("queries/open.sql", "SELECT id\nFROM orders\n", "orders", "drafts"),
      "src/a.ts",
      'load("queries/open.sql");\n',
    ],
    [
      "JSON: a file loaded by path",
      change("config/plans.json", '{\n  "display": 1\n}\n', "1", "2"),
      "src/a.ts",
      'load("config/plans.json");\n',
    ],
    [
      "text: a prompt loaded by path",
      change("prompts/judge.txt", "Be strict about setup.\n", "strict", "kind"),
      "src/a.ts",
      'load("prompts/judge.txt");\n',
    ],
    [
      "YAML: a key read by name",
      change("deploy/app.yaml", "MAX_RETRIES: 3\n", "MAX_RETRIES", "MAX_ATTEMPTS"),
      "src/a.ts",
      "env.MAX_RETRIES;\n",
    ],
    [
      "binary: an image loaded by path",
      {
        path: "src/logo.png",
        before: undefined,
        after: undefined,
        removed: [],
        added: [],
        binary: true,
      },
      "src/a.ts",
      'load("./logo.png");\n',
    ],
  ])("%s", (_, fix, path, text) => {
    const decoys = {
      // Words many files hold, a name the fix changes too, and files that can't show an effect.
      "src/decoy.ts": "display(setup, from, block, select, visibleName);\nfunction decoy() {}\n",
      "test/order.test.ts": 'import "../src/order.js";\n',
      "docs/order.md": "See `order`, `theme` and `views`.\n",
    };
    for (const rest of [{ [path]: text }, { ...decoys, [path]: text }]) {
      const result = afterFix(fix, rest);
      if (result.kind === "files") expect(paths(result)).toContain(path);
    }
  });

  it.each<[string, MovedFile, string]>([
    [
      "TypeScript, after type parameters on lines of their own",
      change(
        "src/plan.ts",
        "export async function readPlan<\n  T,\n>(\n  id: string,\n): Promise<T> {\n  return load(1);\n}\n",
        "load(1)",
        "load(2)",
      ),
      "src/user.ts",
    ],
    [
      "Rust, after `where` on its own line",
      change(
        "src/plan.rs",
        "pub fn readPlan<T>(id: T) -> T\nwhere\n    T: Copy,\n{\n    load(1)\n}\n",
        "load(1)",
        "load(2)",
      ),
      "src/user.rs",
    ],
    [
      "C, after `#ifdef` in the function",
      change(
        "src/plan.c",
        "int readPlan(int id) {\n#ifdef FAST\n  load(1);\n#endif\n}\n",
        "load(1)",
        "load(2)",
      ),
      "src/user.c",
    ],
    [
      "Python, after a string's text at the line's start",
      change(
        "src/plan.py",
        'def readPlan(id):\n    text = """\nUsage\n"""\n    return load(1)\n',
        "load(1)",
        "load(2)",
      ),
      "src/user.py",
    ],
    [
      "Python, after a string's text in a class",
      change(
        "src/plan.py",
        'class readPlan:\n    help = """\nUsage\n"""\n    run(1)\n',
        "run(1)",
        "run(2)",
      ),
      "src/user.py",
    ],
    [
      "TypeScript, after a function inside it and a template string's text",
      change(
        "src/plan.ts",
        "export function readPlan() {\n  function inner() {\n    return 1;\n  }\n  const text = `\nUsage\n`;\n  return load(1);\n}\n",
        "load(1)",
        "load(2)",
      ),
      "src/user.ts",
    ],
    [
      "TypeScript, a type's method",
      change(
        "src/plan.ts",
        "export interface Basket {\n  readPlan(id: string): Plan[];\n}\n",
        "Plan[]",
        "Plan",
      ),
      "src/user.ts",
    ],
    [
      "Go, a struct's field",
      change("src/plan.go", "type Basket struct {\n\treadPlan int64\n}\n", "int64", "int32"),
      "src/user.go",
    ],
    [
      "Kotlin, a property",
      change("src/Plan.kt", "class Basket {\n  val readPlan: Int\n}\n", "Int", "Long"),
      "src/User.kt",
    ],
    [
      "Java, a field",
      change("src/Plan.java", "class Basket {\n  public long readPlan;\n}\n", "long", "int"),
      "src/User.java",
    ],
    [
      "C#, a property",
      change("src/Plan.cs", "class Basket {\n  long readPlan { get; set; }\n}\n", "long", "int"),
      "src/User.cs",
    ],
    [
      "TypeScript, a parameter of a type's method on a line of its own",
      change(
        "src/plan.ts",
        "export interface Basket {\n  readPlan(\n    id: string,\n  ): Plan;\n}\n",
        "string",
        "number",
      ),
      "src/user.ts",
    ],
    [
      "TypeScript, a second member on a line",
      change(
        "src/plan.ts",
        "export type Result =\n  | { readonly ok: true; readonly readPlan: string }\n  | { ok: false };\n",
        "string",
        "number",
      ),
      "src/user.ts",
    ],
    [
      "TypeScript, a member of a one-line type",
      change("src/plan.ts", "export type Result = { ok: true; readPlan: 1 };\n", "1", "2"),
      "src/user.ts",
    ],
  ])("finds who uses the name too, beside who names the module: %s", (_, fix, user) => {
    const loader = user.replace(/user/i, "load");
    const module = loader.endsWith("go") ? 'import "x/src"\n' : 'import "./plan"; // plan Plan\n';
    expect(paths(afterFix(fix, { [user]: "store.readPlan(id)\n", [loader]: module }))).toEqual([
      user,
      loader,
    ]);
  });

  it("takes a package's `__init__.py` to export what it imports, under its folder's name", () => {
    const text = "from .money import to_cents\nfrom .tax import to_tax\nregister(1)\n";
    const rest = {
      "worker.py": "from app import to_cents\n",
      "shop.py": "class Shop:\n    def __init__(self):\n        pass\n",
    };
    const gone = change("app/__init__.py", text, "from .money import to_cents\n", "");
    expect(paths(afterFix(gone, rest))).toEqual(["worker.py"]);
    expect(paths(afterFix(gone, { ...rest, "bank.py": "money = 1\n" }))).toEqual(["worker.py"]);
    const block = "from .money import (\n    to_cents,\n)\n";
    const added = change(
      "app/__init__.py",
      "import other\n",
      "import other\n",
      `import other\n${block}`,
    );
    expect(paths(afterFix(added, { "worker.py": "to_cents()\n" }))).toEqual(["worker.py"]);
    const statement = change("app/__init__.py", text, "register(1)", "register(2)");
    expect(paths(afterFix(statement, rest))).toEqual(["worker.py"]);
    expect(paths(afterFix(statement, { "shop.py": rest["shop.py"] }))).toMatch(/can't be traced/);
  });

  it("takes a Rust folder's `mod.rs` by the folder's name", () => {
    const fix = change("src/order/mod.rs", "setup!(1);\n", "1", "2");
    const rest = { "src/a.rs": "mod other;\n", "src/b.rs": "use crate::order;\n" };
    expect(paths(afterFix(fix, rest))).toEqual(["src/b.rs"]);
  });

  it("doesn't take a short method's body for members", () => {
    const text = "export class Basket {\n  put() {\n    store(1);\n  }\n}\n";
    const rest = { "src/a.ts": 'import "./order.js";\n', "src/b.ts": "store(3);\n" };
    expect(paths(afterFix(change("src/order.ts", text, "1", "2"), rest))).toEqual(["src/a.ts"]);
  });

  it("takes only a quoted path, not a quoted word, as proof that a file names a module", () => {
    const fix = change("src/order.ts", "app.use(auth);\napp.use(b);\n", "app.use(auth);\n", "");
    const at = (text: string) => paths(afterFix(fix, { "src/a.ts": text }));
    for (const path of ["./order", "@/order.js", "order.ts", "../src/order", "~/order"]) {
      expect(at(`import x from "${path}";\n`)).toEqual(["src/a.ts"]);
    }
    for (const word of ["order", "#order"]) {
      expect(at(`import x from "${word}";\n`)).toMatch(/can't be traced/);
    }
    expect(at('export { a } from "./other.js";\nkind = "order";\n')).toMatch(/can't be traced/);
    // Once traced, a file with only the word is due too.
    const both = { "src/a.ts": 'import "./order";\n', "src/b.ts": 'kind = "order";\n' };
    expect(paths(afterFix(fix, both))).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("asks for a full review when only a file that can't show the effect names the module", () => {
    const fix = hidden("src/order.ts", "app.use(auth);\n", "app.use(auth);\n", "");
    for (const [path, text] of [
      ["src/decoy.ts", "visibleName(app, auth);\n"],
      ["src/index.ts", 'export * from "./order.js";\n'],
      ["src/index.ts", 'export {\n  visibleName,\n} from "./order.js";\n'],
      ["app/__init__.py", "from .order import visible_name\n"],
      ["test/order.test.ts", 'import "../src/order.js";\n'],
      ["docs/order.md", "Run `order`.\n"],
    ] as const) {
      expect(paths(afterFix(fix, { [path]: text }))).toMatch(/can't be traced/);
    }
    const data = file("db/data.json", '"order": 1\n', { changedLines: 1_001 });
    const files = [file("src/order.ts", fix.after, { readAt: LATER }), data, ...others];
    expect(paths(afterFix(fix, {}, { files }))).toMatch(/can't be traced/);
    const goFix = change("internal/billing/setup.go", go, 'setup("a")', 'setup("b")');
    expect(paths(afterFix(goFix, { "cmd/a.go": "setup()\n" }))).toMatch(/can't be traced/);
    const rule = change("src/theme.css", css, "display: block", "display: flex");
    expect(paths(afterFix(rule, { "src/a.ts": "display(block);\n" }))).toMatch(/can't be traced/);
  });

  it("selects both who loads a style sheet and who uses the changed class", () => {
    const text = ".header,\n.order-total {\n  display: block;\n}\n.footer {\n  display: none;\n}\n";
    const fix = change("src/theme.css", text, "display: block", "display: flex");
    const rest = {
      "src/main.ts": 'import "./theme.css";\n',
      "src/a.tsx": '<b className="order-total" />;\n',
      "src/b.tsx": '<b className="header" />;\n',
      "src/c.tsx": '<b className="footer" display="block" />;\n',
    };
    expect(paths(afterFix(fix, rest))).toEqual(["src/main.ts", "src/a.tsx", "src/b.tsx"]);
    const last = change("src/theme.css", text, "display: none", "display: flex");
    expect(paths(afterFix(last, rest))).toEqual(["src/main.ts", "src/c.tsx"]);
    const listed = change("src/theme.css", text, ".header,\n", "");
    expect(paths(afterFix(listed, rest))).toEqual(["src/main.ts", "src/b.tsx"]);
    const part = change("src/theme.css", ".order-total--big {\n  top: 1;\n}\n", "1", "2");
    const user = { "src/main.ts": rest["src/main.ts"], "src/a.tsx": '"order-total--big";\n' };
    expect(paths(afterFix(part, user))).toEqual(["src/main.ts", "src/a.tsx"]);
  });

  it("follows a view's or a function's name through its whole body", () => {
    const text = `${view}create or replace function "public"."order_tax"(n int)\nreturns int as $$\nselect n;\n$$;\n`;
    const user = {
      "src/load.ts": 'load("db/views.sql");\n',
      "src/a.ts": "order_totals;\n",
      "src/b.ts": "orderTax;\n",
    };
    expect(paths(afterFix(change("db/views.sql", text, "paid", "sent"), user))).toEqual([
      "src/load.ts",
      "src/a.ts",
    ]);
    expect(paths(afterFix(change("db/views.sql", text, "select n;", "select 1;"), user))).toEqual([
      "src/load.ts",
      "src/b.ts",
    ]);
  });

  it("follows only the name on a line that exports it again", () => {
    const text = 'export type { toCents } from "./money.js";\nexport { other } from "./b.js";\n';
    const lone = change("src/api.ts", text, 'export type { toCents } from "./money.js";\n', "");
    const names = { "src/a.ts": "toCents(money);\n", "src/b.ts": "money(type);\n" };
    expect(paths(afterFix(lone, names))).toEqual(["src/a.ts"]);
    const opened = change("src/api.ts", text, "export type { toCents }", "export {\n  toCents,\n}");
    const ends = { ...opened, removed: [], added: [1, 2] };
    expect(paths(afterFix(ends, names))).toEqual(["src/a.ts"]);
  });

  it("follows a default function without a name by its module, not by the word `function`", () => {
    const text = "export default function (p) {\n  return p.a;\n}\n";
    const rest = {
      "src/a.ts": 'import total from "./order.js";\n',
      "src/b.ts": "function other() {}\n",
    };
    expect(paths(afterFix(change("src/order.ts", text, "p.a", "p.b"), rest))).toEqual(["src/a.ts"]);
  });

  it("doesn't follow the words around an exported name", () => {
    const fix = change(
      "src/api.ts",
      'export { toCents } from "./money.js";\n',
      "toCents",
      "toUsd2",
    );
    const rest = {
      "src/a.ts": 'export { other } from "./b.js";\n',
      "src/b.ts": 'import { toCents } from "./api.js";\n',
    };
    expect(paths(afterFix(fix, rest))).toEqual(["src/b.ts"]);
  });
});

describe("input that contradicts itself", () => {
  const text = "export function getLimit() {\n  return 1;\n}\n";
  const fix = moved("src/limits.ts", text, text.replace("1", "2"));

  it.each<[string, Partial<MovedFile>]>([
    ["texts that differ with no changed line", { removed: [], added: [] }],
    ["a line past the end", { added: [5] }],
    ["a line before the start", { removed: [0] }],
    ["a line that isn't a number", { removed: [Number.NaN] }],
    ["lines of a text that isn't there", { before: undefined, removed: [1] }],
    [
      "no text at all, and not binary",
      { before: undefined, after: undefined, removed: [], added: [] },
    ],
  ])("asks for a full review for a moved file with %s", (_, over) => {
    expect(paths(afterFix({ ...fix, ...over }, { "src/a.ts": "a();\n" }))).toMatch(
      /changes don't match/,
    );
  });

  it("asks for one also when every file was read since", () => {
    const files = others.map((one) => ({ ...one, readAt: LATER }));
    const input = { files, fullReviewAt: FULL, findings: [] };
    for (const [added, expected] of [
      [[2], []],
      [[9], "a file's changes don't match its text"],
    ] as const) {
      const movedSince = new Map([
        [FULL, [{ ...fix, added }]],
        [LATER, []],
      ]);
      expect(paths(filesToReread({ ...input, movedSince }))).toEqual(expected);
    }
  });

  it("asks for one when a file's text isn't the one its changes end in", () => {
    const at = (text: PullFile["text"]) => {
      const files = [file("src/limits.ts", text, { readAt: LATER }), ...others];
      return paths(afterFix(fix, {}, { files }));
    };
    expect(at(fix.after ?? "")).toEqual([]);
    expect(at(`${fix.after}// later\n`)).toMatch(/changes don't match/);
    expect(at({ missing: "deleted" })).toMatch(/changes don't match/);
  });

  it("takes an empty file that was added or deleted, and a file that only moved", () => {
    const same = moved("src/b.ts", "b();\n", "b();\n");
    for (const one of [
      { ...moved("src/b.ts", undefined, ""), added: [] },
      { ...same, oldPath: "src/a.ts" },
    ]) {
      expect(paths(afterFix(one, {}))).toEqual([]);
    }
  });

  it.each<[string, PullFile[]]>([
    ["no files", []],
    ["a file listed twice", [...others, ...others.slice(0, 1)]],
    ["a file without a line count", [file("a.ts", "", { changedLines: Number.NaN })]],
    ["a missing line count", [{ path: "a.ts", text: "", readAt: FULL } as unknown as PullFile]],
    ["a negative line count", [...others, file("a.ts", "", { changedLines: -1 })]],
    ["a file whose text couldn't be read", [...others, file("a.ts", { missing: "unreadable" })]],
    [
      "a file with no text and no reason",
      [...others, { ...file("a.ts", ""), text: undefined as never }],
    ],
  ])("asks for a full review for %s", (_, files) => {
    // Only renamed, so no limit on changed lines asks for the full review.
    const renamed = { ...moved("src/b.ts", "b();\n", "b();\n"), oldPath: "src/a.ts" };
    const movedSince = new Map([[FULL, [renamed]]]);
    expect(filesToReread({ files, fullReviewAt: FULL, movedSince, findings: [] }).kind).toBe(
      "full_review",
    );
  });
});

/** Known misses, kept as tests so the docs stay honest: nothing is due though the file breaks. */
describe("not found", () => {
  const fix = moved("src/limits.ts", limits("  return 1;"), limits("  return 100;"));

  it.each<[string, MovedFile, Record<string, string>]>([
    [
      "a value passed on by a third file under another name",
      fix,
      { "src/report.ts": "export const report = (opts: Options) => print(opts.max);\n" },
    ],
    [
      "a key of an object a function returns",
      moved(
        "src/quote.ts",
        "export function quote() {\n  return {\n    totalUsd: 1,\n  };\n}\n",
        "export function quote() {\n  return {\n    totalCents: 1,\n  };\n}\n",
      ),
      { "src/receipt.ts": "export const receipt = (q: Q) => print(q.totalUsd);\n" },
    ],
    [
      "a name built at run time",
      fix,
      { "src/call.ts": 'export const call = (what: string) => api["get" + what]();\n' },
    ],
    [
      "a file imported only through an index that exports everything again",
      moved(
        "src/setup.ts",
        "export const mode = 1;\nregister(1);\n",
        "export const mode = 1;\nregister(2);\n",
      ),
      { "src/index.ts": 'export * from "./setup.js";\n', "app/main.ts": 'import "../src";\n' },
    ],
  ])("%s", (_, change, rest) => {
    const last = Object.keys(rest).at(-1);
    expect(paths(afterFix(change, rest))).not.toContain(last);
  });
});
