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

const file = (path: string, text: string | undefined, over: Partial<PullFile> = {}): PullFile => ({
  path,
  changedLines: 100,
  text,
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
      "export const retries = Number(process.env.MAX_RETRIES);\n",
    ],
    [
      "a column in a migration, in another naming style",
      moved(
        "db/004.sql",
        "ALTER TABLE orders ADD COLUMN total_cents int;\n",
        "ALTER TABLE orders ADD COLUMN total_usd int;\n",
      ),
      "src/orders.ts",
      "return row.totalCents;\n",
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
    const users = { "src/a.ts": "new Shop();\n", "src/b.ts": "class B { constructor() {} }\n" };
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
      { path: "gone.ts", why: "protected" as const },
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
      path: "src/limits.ts",
      removed: [],
      added: Array.from({ length: lines }, (_, i) => i + 1),
    });
    const at = (lines: number, each: number) =>
      paths(
        filesToReread({
          files: [
            file("src/limits.ts", fix.after, { readAt: LATER, changedLines: each }),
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
      file("src/server.ts", text, { readAt: LATER }),
    ];
    expect(
      paths(
        afterFix(
          moved("src/server.ts", text, text.replace("f", "g")),
          {},
          {
            files: [...files, ...others],
          },
        ),
      ),
    ).toEqual(["src/a.ts"]);
  });

  it("when a closed finding is in no file of the pull request", () => {
    expect(reason({ findings: [{ path: undefined, why: "closed" }] })).toMatch(/finding closed/);
    expect(reason({ findings: [{ path: "gone.ts", why: "closed" }] })).toMatch(/finding closed/);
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
    const big = [file("a.ts", unread(REREAD_LIMITS.characters + 1))];
    expect(paths(filesToReread({ ...input, files: big }))).toMatch(/too much text/);
    const history = { path: "b.ts", before: unread(REREAD_LIMITS.characters), after: undefined };
    expect(
      paths(
        filesToReread({
          ...input,
          files: [file("a.ts", unread(1))],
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
      expect(folded.mock.calls.length).toBeLessThan(depth * 10);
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
