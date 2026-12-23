import { describe, expect, it } from "vitest";
import { functionsIn, RELATED_MAX_LINE, relatedFunctions, type RelatedSource } from "./related.js";

const ts = [
  "import { x } from './x';", // 1
  "", // 2
  "export function total(items: Item[]): number {", // 3
  "  return items.reduce((sum, item) => sum + price(item), 0);", // 4
  "}", // 5
  "", // 6
  "function price(item: Item): number {", // 7
  "  return item.cents * item.quantity;", // 8
  "}", // 9
  "", // 10
  "export const checkout = async (cart: Cart) => {", // 11
  "  const due = total(cart.items);", // 12
  "  return pay(due);", // 13
  "};", // 14
  "", // 15
  'describe("total", () => {', // 16
  '  it("adds", () => {', // 17
  "    expect(total([])).toBe(0);", // 18
  "  });", // 19
  "});", // 20
];

describe("functionsIn", () => {
  it("finds declarations, arrow functions and their extents, not callbacks", () => {
    expect(functionsIn(ts)).toEqual([
      { name: "total", start: 3, end: 5 },
      { name: "price", start: 7, end: 9 },
      { name: "checkout", start: 11, end: 14 },
    ]);
  });

  it("follows multi-line signatures, brace-on-next-line methods and indented blocks", () => {
    const java = [
      "class Cart {", // 1
      "  public int total(", // 2
      "      List<Item> items) {", // 3
      "    return 0;", // 4
      "  }", // 5
      "  private void clear()", // 6
      "  {", // 7
      "    items.clear();", // 8
      "  }", // 9
      "  void run() {", // 10
      "    if (ready()) {", // 11
      "      go();", // 12
      "    }", // 13
      "  }", // 14
      "}", // 15
    ];
    expect(functionsIn(java)).toEqual([
      { name: "total", start: 2, end: 5 },
      { name: "clear", start: 6, end: 9 },
      { name: "run", start: 10, end: 14 },
    ]);
    const python = [
      "def load(path):",
      "    return read(path)",
      "",
      "",
      "def save(path):",
      "    pass",
    ];
    expect(functionsIn(python)).toEqual([
      { name: "load", start: 1, end: 2 },
      { name: "save", start: 5, end: 6 },
    ]);
  });

  it("finds functions named like keywords, but not control statements", () => {
    const lines = [
      "fn new() -> Self {", // 1
      "    Self {}", // 2
      "}", // 3
      "pub fn delete(id: u64) {", // 4
      "    drop(id);", // 5
      "}", // 6
      "class Store {", // 7
      "  async delete(id) {", // 8
      "    if (id) {", // 9
      "      for (const x of xs) {", // 10
      "        while (x) {", // 11
      "          x--;", // 12
      "        }", // 13
      "      }", // 14
      "    }", // 15
      "  }", // 16
      "}", // 17
      "def select(rows):", // 18
      "    return rows", // 19
    ];
    expect(functionsIn(lines)).toEqual([
      { name: "new", start: 1, end: 3 },
      { name: "delete", start: 4, end: 6 },
      { name: "delete", start: 8, end: 16 },
      { name: "select", start: 18, end: 19 },
    ]);
  });
});

describe("relatedFunctions", () => {
  const source = (path: string, lines: readonly string[], changed: number[]): RelatedSource => ({
    path,
    lines,
    changed,
  });

  it("finds the functions changed lines call", () => {
    // Line 4 of `total` changed: it calls `price`.
    expect(relatedFunctions([source("cart.ts", ts, [4])])).toEqual([
      { path: "cart.ts", name: "price", start: 7, end: 9, reason: "called" },
      { path: "cart.ts", name: "checkout", start: 11, end: 14, reason: "caller" },
    ]);
  });

  it("finds callers of a changed function, in other given files too", () => {
    const other = ["function receipt(cart) {", "  return price(cart.items[0]);", "}"];
    expect(relatedFunctions([source("cart.ts", ts, [8]), source("receipt.js", other, [])])).toEqual(
      [
        { path: "cart.ts", name: "total", start: 3, end: 5, reason: "caller" },
        { path: "receipt.js", name: "receipt", start: 1, end: 3, reason: "caller" },
      ],
    );
  });

  it("counts every function around a changed line, not only the innermost (NIC-1670)", () => {
    const kotlin = [
      "suspend fun loadUser(id: Int): User {", // 1
      "    withContext(Dispatchers.IO) {", // 2
      "        db.find(id)", // 3
      "    }", // 4
      "}", // 5
      "", // 6
      "fun showUser(id: Int) {", // 7
      "    render(loadUser(id))", // 8
      "}", // 9
    ];
    const caller = { path: "User.kt", name: "showUser", start: 7, end: 9, reason: "caller" };
    expect(relatedFunctions([source("User.kt", kotlin, [3])])).toEqual([caller]);
    // Deleted lines count the same way.
    const deletion = { ...source("User.kt", kotlin, []), deleted: [{ before: 2, after: 3 }] };
    expect(relatedFunctions([deletion])).toEqual([caller]);
  });

  it("doesn't count a class with constructor parameters as a function around a change (NIC-1670)", () => {
    const service = [
      "class UserService(private val db: Db) {", // 1
      "    fun load(id: Int) {", // 2
      "        db.find(id)", // 3
      "    }", // 4
      "}", // 5
    ];
    const uses = ["fun screen(db: Db) {", "    render(UserService(db))", "}"];
    const calls = ["fun open(s: UserService) {", "    s.load(1)", "}"];
    expect(
      relatedFunctions([
        source("UserService.kt", service, [3]),
        source("Screens.kt", [...uses, ...calls], []),
      ]),
    ).toEqual([{ path: "Screens.kt", name: "open", start: 4, end: 6, reason: "caller" }]);
  });

  it("never reads a file it isn't given", () => {
    // Line 13 calls `pay`, which only payments.ts defines.
    const payments = ["export function pay(cents) {", "  return charge(cents);", "}"];
    expect(relatedFunctions([source("cart.ts", ts, [13])])).toEqual([]);
    expect(
      relatedFunctions([source("cart.ts", ts, [13]), source("payments.js", payments, [])]),
    ).toEqual([{ path: "payments.js", name: "pay", start: 1, end: 3, reason: "called" }]);
  });

  it("keeps to the function and line limits", () => {
    const helpers = Array.from({ length: 30 }, (_, i) => [
      `function helper${i}() {`,
      "  return 1;",
      "}",
    ]).flat();
    const calls = Array.from({ length: 30 }, (_, i) => `  helper${i}();`);
    const lines = [...helpers, "function main() {", ...calls, "}"];
    const changed = calls.map((_, i) => helpers.length + 2 + i);
    const all = relatedFunctions([source("a.ts", lines, changed)]);
    expect(all).toHaveLength(20);
    expect(all[0]).toMatchObject({ name: "helper0", start: 1, end: 3 });
    const fewLines = relatedFunctions([source("a.ts", lines, changed)], {
      functions: 20,
      lines: 10,
    });
    expect(fewLines.map((fn) => fn.name)).toEqual(["helper0", "helper1", "helper2"]);
  });

  it("counts a deletion only inside one function's body", () => {
    const lines = [
      "function alpha() {", // 1
      "  return gamma();", // 2
      "}", // 3
      "", // 4
      "function gamma() {", // 5
      "  return 1;", // 6
      "  // done", // 7
      "}", // 8
      "", // 9
      "function main() {", // 10
      "  return alpha() + gamma();", // 11
      "}", // 12
    ];
    const deleting = (...deleted: { before?: number; after?: number }[]) =>
      relatedFunctions([{ path: "a.ts", lines, changed: [], deleted }]);
    // A whole function `beta` taken out between `alpha` and `gamma`, with or without its blank line.
    expect(deleting({ before: 4, after: 5 })).toEqual([]);
    expect(deleting({ before: 3, after: 5 })).toEqual([]);
    // The first function of the file taken out: only the line after it is left.
    expect(deleting({ after: 1 })).toEqual([]);
    // The blank line after `alpha`'s closing brace.
    expect(deleting({ before: 3, after: 4 })).toEqual([]);
    // A line in the middle of `gamma`'s body: its callers are re-read, nothing it calls.
    expect(deleting({ before: 6, after: 7 })).toEqual([
      { path: "a.ts", name: "alpha", start: 1, end: 3, reason: "caller" },
      { path: "a.ts", name: "main", start: 10, end: 12, reason: "caller" },
    ]);
    // At the file's end, the one line left must be inside the body.
    expect(deleting({ before: 7 }).map((fn) => fn.name)).toEqual(["alpha", "main"]);
    expect(deleting({ before: 8 })).toEqual([]);
  });

  it("reads `try (…) {` as a block, not a function", () => {
    const java = [
      "void load(Path p) {", // 1
      "  try (var in = Files.open(p)) {", // 2
      "    read(in);", // 3
      "  }", // 4
      "}", // 5
      "void other() {", // 6
      "  try (var x = open()) {", // 7
      "    x.close();", // 8
      "  }", // 9
      "}", // 10
      "void run(Path p) {", // 11
      "  load(p);", // 12
      "}", // 13
    ];
    expect(functionsIn(java).map((fn) => fn.name)).toEqual(["load", "other", "run"]);
    // Line 3 changes `load`, so `run` is re-read; `other` holds a `try` but doesn't call it.
    expect(relatedFunctions([{ path: "A.java", lines: java, changed: [3] }])).toEqual([
      { path: "A.java", name: "run", start: 11, end: 13, reason: "caller" },
    ]);
  });

  it("finds nothing when no line changed", () => {
    expect(relatedFunctions([source("cart.ts", ts, [])])).toEqual([]);
  });

  it("skips lines over the length limit quickly, without throwing (NIC-1682)", () => {
    const fnParens = "fn (".repeat(64 * 1024);
    const tokens = "a ".repeat(2 * 1024 * 1024);
    const started = performance.now();
    expect(functionsIn([fnParens, "  body", "}"])).toEqual([]);
    expect(relatedFunctions([source("long.ts", [...ts, tokens], [21])])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
    // A long line in a body is still part of it, and isn't a source of names.
    const body = ["function outer() {", `  x = "${"y".repeat(RELATED_MAX_LINE)}" + total();`, "}"];
    expect(functionsIn(body)).toEqual([{ name: "outer", start: 1, end: 3 }]);
    expect(relatedFunctions([source("cart.ts", [...ts, ...body], [22])])).toEqual([]);
  });
});
