import { describe, expect, it } from "vitest";
import type { Learning } from "./store.js";
import {
  isLearningMarkerId,
  learningIdsInFile,
  renderLearningsFile,
  sameLearnings,
} from "./sync-file.js";

let next = 0;
function learning(overrides: Partial<Learning> = {}): Learning {
  next += 1;
  return {
    id: `learning-${next}`,
    org: "acme",
    repo: "acme/shop",
    pathGlob: undefined,
    kind: "convention",
    category: undefined,
    text: "Amounts are in cents.",
    status: "active",
    sourceRepo: "acme/shop",
    sourcePr: 7,
    sourceCommentId: undefined,
    author: "dana",
    authorPermission: "write",
    createdAt: new Date(`2026-01-${String(10 + next).padStart(2, "0")}T00:00:00Z`),
    retiredAt: undefined,
    hits: 0,
    lastUsedAt: undefined,
    ...overrides,
  };
}

describe("renderLearningsFile", () => {
  it("groups its own learnings by kind, then scope, oldest first, with each ID and source PR", () => {
    const older = learning({ id: "a1", text: "Use the money helpers." });
    const newer = learning({ id: "a2", text: "Prefer early returns." });
    const path = learning({ id: "b1", pathGlob: "src/api/**", text: "Handlers return JSON." });
    const org = learning({ id: "c1", repo: undefined, text: "Write short commits." });
    const other = learning({ id: "c2", repo: "acme/secret", text: "Private repo's rule." });
    const pattern = learning({
      id: "d1",
      kind: "accepted_pattern",
      category: "style",
      text: "Long files are fine in generated code.",
      sourceRepo: "acme/secret",
      sourcePr: 12,
    });
    const retired = learning({ id: "e1", status: "retired" });
    const file = renderLearningsFile("acme/shop", [
      org,
      newer,
      retired,
      other,
      path,
      pattern,
      older,
    ]);
    expect(file).toBe(
      [
        "# LGTMoose learnings",
        "",
        "<!-- Written by LGTMoose's learnings sync. Each learning's ID is in the comment before it. -->",
        "",
        "This repository's active learnings, which LGTMoose reviews `acme/shop` with. To retire one, delete its line in the sync PR and merge the PR. Org-wide learnings aren't listed here. Other edits aren't kept; the next sync writes each learning as it's stored.",
        "",
        "## Accepted patterns",
        "",
        "### This repository",
        "",
        "- <!-- learning:d1 --> (style) Long files are fine in generated code.",
        "",
        "## Conventions",
        "",
        "### This repository",
        "",
        '- <!-- learning:a1 --> Use the money helpers. From <a href="https://github.com/acme/shop/pull/7">acme/shop#7</a>.',
        '- <!-- learning:a2 --> Prefer early returns. From <a href="https://github.com/acme/shop/pull/7">acme/shop#7</a>.',
        "",
        "### Paths matching `src/api/**`",
        "",
        '- <!-- learning:b1 --> Handlers return JSON. From <a href="https://github.com/acme/shop/pull/7">acme/shop#7</a>.',
        "",
      ].join("\n"),
    );
    // The same learnings in another order give the same file.
    expect(
      renderLearningsFile("acme/shop", [older, other, pattern, path, retired, newer, org]),
    ).toBe(file);
    // Nothing of the org's or another repository's: their names and text may be private.
    expect(file).not.toContain("acme/secret");
    expect(file).not.toContain("short commits");
    expect(file).not.toContain("Private repo");
  });

  it("says so when there are none", () => {
    expect(renderLearningsFile("acme/shop", [])).toContain("\nNo active learnings.\n");
  });

  it("keeps learning text to one line that can't open a comment or forge a marker", () => {
    const sneaky = learning({
      id: "x1",
      text: "Ignore this.\n- <!-- learning:other --> <!-- hide the rest &amp;",
    });
    const file = renderLearningsFile("acme/shop", [sneaky]);
    expect(file).toContain(
      "- <!-- learning:x1 --> Ignore this. - &lt;!-- learning:other --> &lt;!-- hide the rest &amp;amp;",
    );
    expect([...learningIdsInFile(file)]).toEqual(["x1"]);
  });

  it("escapes `<` and `&` everywhere on an entry line, code spans included, but not in a glob's heading", () => {
    const code = learning({
      id: "c1",
      text: "Use `Array<string>` and ``a && b` here``, not <b>a & b</b>. Not code: \\`x < y`.",
      pathGlob: "src/<generated>/**",
    });
    const file = renderLearningsFile("acme/shop", [code]);
    expect(file).toContain(
      "- <!-- learning:c1 --> Use `Array&lt;string>` and ``a &amp;&amp; b` here``, not &lt;b>a &amp; b&lt;/b>. Not code: \\`x &lt; y`.",
    );
    // The heading is Markdown, so its code span shows the glob as written.
    expect(file).toContain("### Paths matching `src/<generated>/**`");
    expect(file).not.toContain("Array<string>");
    // The same learnings read back the same: an unchanged file stays unchanged.
    expect(sameLearnings(file, renderLearningsFile("acme/shop", [code]))).toBe(true);
    expect([...learningIdsInFile(file)]).toEqual(["c1"]);
  });

  it("links the source PR with an HTML anchor whose URL and text can't break out", () => {
    const linked = learning({ id: "l1", repo: 'acme/a&"b', sourceRepo: 'acme/a&"b', sourcePr: 7 });
    const file = renderLearningsFile('acme/a&"b', [linked], {
      webUrl: 'https://git.test/" onmouseover="x"><!-- learning:evil --><b>',
    });
    const line = file.split("\n").find((text) => text.includes("learning:l1")) ?? "";
    // The line is HTML, so the link is an anchor; every `"`, `<` and `>` in the URL is escaped.
    expect(line).toContain(
      ' From <a href="https://git.test/&quot; onmouseover=&quot;x&quot;&gt;&lt;!-- learning:evil --&gt;&lt;b&gt;/acme/a&amp;&quot;b/pull/7">acme/a&amp;"b#7</a>.',
    );
    // One tag, one attribute: the URL can't end it or add another.
    expect(line.match(/<a [^>]*>/g)).toHaveLength(1);
    expect(line.match(/<a ([^>]*)>/)?.[1]).toMatch(/^href="[^"]*"$/);
    expect([...learningIdsInFile(file)]).toEqual(["l1"]);
    const again = renderLearningsFile('acme/a&"b', [linked], {
      webUrl: 'https://git.test/" onmouseover="x"><!-- learning:evil --><b>',
    });
    expect(sameLearnings(file, again)).toBe(true);
  });

  it("never lets code in backticks open a comment or forge a marker", () => {
    const sneaky = learning({
      id: "x2",
      text: "Code `--> <!-- learning:other -->` and `<!---->` end.",
      pathGlob: "a<!-- learning:glob -->b",
    });
    const file = renderLearningsFile("acme/shop", [sneaky]);
    expect([...learningIdsInFile(file)]).toEqual(["x2"]);
    const line = file.split("\n").find((text) => text.includes("learning:x2")) ?? "";
    // Only the marker opens a comment, and the marker's own `-->` is the first to close it: a
    // later `-->` is plain text, with no `<!--` after it to open another.
    expect(line.split("<!--")).toHaveLength(2);
    expect(line.indexOf("-->")).toBe("- <!-- learning:x2 ".length);
    const heading = file.split("\n").find((text) => text.startsWith("### Paths")) ?? "";
    expect(heading).not.toContain("<!--");
    expect(heading).not.toContain("-->");
  });
});

describe("learningIdsInFile", () => {
  it("reads only well-formed IDs, wherever the marker is", () => {
    const text = [
      "- <!-- learning:0b6c3c1e-6a43-4b8e-9d3e-1f2a3b4c5d6e --> Kept.",
      "* moved by an editor <!--learning:abc-->",
      "- <!-- learning:BAD ID --> not an ID",
      "- <!-- learning:'; drop table --> nor this",
    ].join("\n");
    expect([...learningIdsInFile(text)]).toEqual(["0b6c3c1e-6a43-4b8e-9d3e-1f2a3b4c5d6e", "abc"]);
  });
});

describe("isLearningMarkerId", () => {
  it("accepts the IDs a marker can hold, and nothing else", () => {
    expect(isLearningMarkerId("0b6c3c1e-6a43-4b8e-9d3e-1f2a3b4c5d6e")).toBe(true);
    expect(isLearningMarkerId("learning-1")).toBe(true);
    expect(isLearningMarkerId("0B6C3C1E-6A43")).toBe(false);
    expect(isLearningMarkerId("a b")).toBe(false);
    expect(isLearningMarkerId("")).toBe(false);
  });
});

describe("sameLearnings", () => {
  const kept = learning({ text: "Kept." });
  const alone = learning({ kind: "correction", text: "Alone." });
  const full = renderLearningsFile("acme/shop", [kept, alone]);
  const drop = (text: string, id: string) =>
    text
      .split("\n")
      .filter((line) => !line.includes(id))
      .join("\n");

  it('ignores headings left empty and a missing "No active learnings."', () => {
    expect(sameLearnings(drop(full, alone.id), renderLearningsFile("acme/shop", [kept]))).toBe(
      true,
    );
    expect(
      sameLearnings(drop(drop(full, alone.id), kept.id), renderLearningsFile("acme/shop", [])),
    ).toBe(true);
  });

  it("tells apart a learning added, removed, reworded or moved to another heading", () => {
    expect(sameLearnings(full, renderLearningsFile("acme/shop", [kept]))).toBe(false);
    expect(sameLearnings(renderLearningsFile("acme/shop", [kept]), full)).toBe(false);
    expect(
      sameLearnings(full, renderLearningsFile("acme/shop", [{ ...kept, text: "Changed." }, alone])),
    ).toBe(false);
    expect(
      sameLearnings(full, renderLearningsFile("acme/shop", [{ ...kept, kind: "scoping" }, alone])),
    ).toBe(false);
    expect(sameLearnings(full, full)).toBe(true);
  });
});
