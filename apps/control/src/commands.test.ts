import { describe, expect, it } from "vitest";
import {
  addressesDocsHandle,
  handleHint,
  hasWholeCommand,
  isWholeCommand,
  helpText,
  learningProposal,
  repeatedTagReply,
  MAX_COMMANDS,
  mayMention,
  mentions,
  parseCommand,
  parseCommands,
  withoutCodeAndQuotes,
} from "./commands.js";

describe("mayMention", () => {
  it("is true of whatever names a handle, and false of talk without one", () => {
    for (const body of ["@lgtmoose review", "hey @moose[bot], help", "@LGTMoose pause"]) {
      expect(mentions(body, ["lgtmoose", "moose"]), body).toHaveLength(1);
      expect(mayMention(body), body).toBe(true);
    }
    expect(mayMention("any update? lgtmoose review")).toBe(false);
  });
});

describe("mentions", () => {
  it("finds the bot's mentions and the text after each", () => {
    expect(mentions("Thanks!\n@lgtmoose review\nand @LGTMoose[bot] pause", "lgtmoose")).toEqual([
      "review",
      "pause",
    ]);
  });

  it("ignores mentions in fenced code, inline code and quotes", () => {
    const body = [
      "```",
      "@lgtmoose pause",
      "```",
      "~~~md",
      "@lgtmoose forget x",
      "~~~",
      "> @lgtmoose full review",
      "Run `@lgtmoose review` to review.",
      "  > @lgtmoose learn: quoted",
    ].join("\n");
    expect(mentions(body, "lgtmoose")).toEqual([]);
  });

  it("ignores longer names and email addresses", () => {
    expect(mentions("@lgtmoose-dev review, ops@lgtmoose review", "lgtmoose")).toEqual([]);
  });

  it("stops at the most commands one comment can carry", () => {
    const body = Array.from({ length: 8 }, () => "@lgtmoose help").join("\n");
    expect(mentions(body, "lgtmoose")).toHaveLength(MAX_COMMANDS);
  });

  it("escapes the slug for the pattern", () => {
    expect(mentions("@a.b review @axb pause", "a.b")).toEqual(["review @axb pause"]);
  });

  describe("with aliases (NIC-1119)", () => {
    const handles = ["lgtmoose-acme", "lgtmoose"];

    it("finds the slug and each alias, with or without [bot]", () => {
      const body = "@lgtmoose-acme review\n@LGTMoose pause\n@lgtmoose[bot] resume";
      expect(mentions(body, handles)).toEqual(["review", "pause", "resume"]);
    });

    it("never reads the slug as an alias followed by the rest of the name", () => {
      // `@lgtmoose-acme` is the slug, not `@lgtmoose` then "-acme".
      expect(mentions("@lgtmoose-acme help", ["lgtmoose", "lgtmoose-acme"])).toEqual(["help"]);
      // A longer name that is neither is no mention at all.
      expect(mentions("@lgtmoose-acmeish help", handles)).toEqual([]);
    });

    it("ignores an alias inside a longer name, an email, code and quotes", () => {
      const body = [
        "@lgtmoose-fan review",
        "ops@lgtmoose review",
        "`@lgtmoose review`",
        "> @lgtmoose pause",
      ].join("\n");
      expect(mentions(body, handles)).toEqual([]);
    });

    it("drops empty and repeated handles", () => {
      expect(mentions("@lgtmoose review", ["", "LGTMoose", "lgtmoose", " "])).toEqual(["review"]);
      expect(mentions("@lgtmoose review", [])).toEqual([]);
    });
  });
});

describe("addressesDocsHandle (NIC-1119)", () => {
  it("is true for @lgtmoose and a command word when the App is called something else", () => {
    for (const body of [
      "@lgtmoose review",
      "please @lgtmoose full review",
      "@lgtmoose learn: use the query builder",
    ]) {
      expect(addressesDocsHandle(body, ["lgtmoose-acme"])).toBe(true);
    }
  });

  it("sees an override with its check name in a code span, and not one whose line says more", () => {
    expect(addressesDocsHandle("@lgtmoose override `migration-rollback`", ["lgtmoose-acme"])).toBe(
      true,
    );
    expect(
      addressesDocsHandle("@lgtmoose override `migration-rollback` please", ["lgtmoose-acme"]),
    ).toBe(false);
    expect(hasWholeCommand("Done. @lgtmoose override `migration-rollback`.", "lgtmoose")).toBe(
      true,
    );
  });

  it("is false for a thanks or a cc, where only punctuation follows the mention", () => {
    for (const body of [
      "Thanks @lgtmoose!",
      "Good catch @lgtmoose.",
      "@lgtmoose.",
      "cc @lgtmoose",
      "cc @lgtmoose, @team",
    ]) {
      expect(addressesDocsHandle(body, ["lgtmoose-acme"])).toBe(false);
    }
    // An explicit help is a command.
    expect(addressesDocsHandle("@lgtmoose help", ["lgtmoose-acme"])).toBe(true);
  });

  it("is false when a command word only starts a sentence", () => {
    for (const body of [
      "@lgtmoose help me see why this is null here",
      "cc @lgtmoose: review of this is in #12",
      "@lgtmoose review this again later please",
      "@lgtmoose full review once CI is green",
      "@lgtmoose ignore this one, it's fine",
      "@lgtmoose approve abc123 and def456",
      "@lgtmoose explain why",
    ]) {
      expect(addressesDocsHandle(body, ["lgtmoose-acme"])).toBe(false);
    }
  });

  it("takes each whole command as parseCommand reads it, with nothing else after it", () => {
    for (const text of [
      "help",
      "review",
      "review.",
      ", full review",
      ": pause",
      "resume!",
      "learnings",
      "ignore",
      "remember",
      "verify-plan",
      "verify",
      "forget abc-123",
      "approve abc-123",
      "explain",
      "explain src/a.ts:3",
      "learn: use the query builder in services/",
    ]) {
      expect(isWholeCommand(text)).toBe(true);
    }
    for (const text of ["", "!", "help me", "review it", "full", "approve", "explain why", "hi"]) {
      expect(isWholeCommand(text)).toBe(false);
    }
    // Punctuation after a space still ends the command.
    expect(isWholeCommand("review !")).toBe(true);
    expect(addressesDocsHandle("@lgtmoose review !", ["lgtmoose-acme"])).toBe(true);
  });

  it("takes learn only in its learn: form, with text", () => {
    // parseCommand reads "learn from this" as a learn command too; a sentence isn't one here.
    expect(parseCommand("learn from this")).toEqual({ name: "learn", text: "from this" });
    expect(isWholeCommand("learn from this")).toBe(false);
    expect(addressesDocsHandle("@lgtmoose learn from this", ["lgtmoose-acme"])).toBe(false);
    expect(isWholeCommand("learn: ")).toBe(false);
    expect(isWholeCommand("learn : use the builder")).toBe(true);
    expect(isWholeCommand("Learn: use the builder")).toBe(true);
  });

  it("is false for a plain mention, an unknown word, code, or a handle that already works", () => {
    expect(addressesDocsHandle("Thanks @lgtmoose", ["lgtmoose-acme"])).toBe(false);
    expect(addressesDocsHandle("@lgtmoose do you like tabs?", ["lgtmoose-acme"])).toBe(false);
    expect(addressesDocsHandle("`@lgtmoose review`", ["lgtmoose-acme"])).toBe(false);
    expect(addressesDocsHandle("@lgtmoose-fan review", ["lgtmoose-acme"])).toBe(false);
    expect(addressesDocsHandle("@lgtmoose review", ["lgtmoose-acme", "LGTMoose"])).toBe(false);
    expect(addressesDocsHandle("@lgtmoose review", ["lgtmoose"])).toBe(false);
  });

  it("names the handle that works in its hint", () => {
    expect(handleHint("lgtmoose-acme")).toBe(
      "Commands here use `@lgtmoose-acme`, not `@lgtmoose`. For example, `@lgtmoose-acme review`; `@lgtmoose-acme help` lists them all.",
    );
  });
});

describe("withoutCodeAndQuotes", () => {
  it("keeps the text outside a closed fence", () => {
    expect(withoutCodeAndQuotes("````\n```\n````\nafter").split("\n")).toEqual([
      "",
      "",
      "",
      "after",
    ]);
  });
});

describe("parseCommand", () => {
  it("parses each command", () => {
    expect(parseCommand("")).toEqual({ name: "help" });
    expect(parseCommand("help")).toEqual({ name: "help" });
    expect(parseCommand("Review please")).toEqual({ name: "review", full: false });
    expect(parseCommand("full review")).toEqual({ name: "review", full: true });
    expect(parseCommand("pause")).toEqual({ name: "pause" });
    expect(parseCommand("resume")).toEqual({ name: "resume" });
    expect(parseCommand("learnings")).toEqual({ name: "learnings" });
    expect(parseCommand("ignore, this is fine")).toEqual({ name: "ignore" });
    expect(parseCommand("remember!")).toEqual({ name: "remember" });
    expect(parseCommand("Verify-plan.")).toEqual({ name: "verify_plan" });
    // A verify run (NIC-1319), not the plan.
    expect(parseCommand("verify")).toEqual({ name: "verify_run" });
    expect(parseCommand("Verify!")).toEqual({ name: "verify_run" });
    expect(isWholeCommand("verify this please")).toBe(false);
    // Trailing words aren't a run: `verify plan` is likely verify-plan mistyped. One app's name
    // is (NIC-1873), but `plan` and `all`, which no app may be called, aren't names.
    for (const text of [
      "verify plan",
      "verify plan.",
      "verify all",
      "verify now please",
      "verify web api",
      "verify Web_App",
      "verify 1web",
    ]) {
      expect(parseCommand(text)).toEqual({ name: "unknown", word: "verify" });
    }
    // `verify <app>` (NIC-1873): one app's name, lowercased, with one `.`, `!` or `?` after it.
    expect(parseCommand("verify web")).toEqual({ name: "verify_run", app: "web" });
    expect(parseCommand("Verify Admin-2.")).toEqual({ name: "verify_run", app: "admin-2" });
    expect(parseCommand("verify staging")).toEqual({ name: "verify_run", app: "staging" });
    expect(isWholeCommand("verify web")).toBe(true);
    expect(isWholeCommand("verify web please")).toBe(false);
    expect(parseCommand("explain")).toEqual({ name: "explain" });
    expect(parseCommand("explain ./src/a.ts:12")).toEqual({
      name: "explain",
      at: { path: "src/a.ts", line: 12 },
    });
    expect(parseCommand("learn: Use the shared logger.")).toEqual({
      name: "learn",
      text: "Use the shared logger.",
    });
    expect(parseCommand("learn use zod")).toEqual({ name: "learn", text: "use zod" });
    const id = "0d6f6a2e-5b1c-4f43-9a8b-1c2d3e4f5a6b";
    expect(parseCommand(`forget ${id.toUpperCase()}`)).toEqual({ name: "forget", id });
    expect(parseCommand(`approve ${id}`)).toEqual({ name: "approve", id });
    expect(parseCommand("override migration-rollback")).toEqual({
      name: "override",
      check: "migration-rollback",
    });
    expect(parseCommand("Override Migration-Rollback")).toEqual({
      name: "override",
      check: "migration-rollback",
    });
    // Trailing punctuation is left off the name, as off a keyword.
    for (const text of ["override migration-rollback.", "override migration-rollback!"]) {
      expect(parseCommand(text)).toEqual({ name: "override", check: "migration-rollback" });
    }
  });

  it("reads an override's check name from a code span on the command's own line", () => {
    const override = { name: "override", check: "migration-rollback" };
    expect(parseCommands("@lgtmoose override `migration-rollback`", "lgtmoose")).toEqual([
      override,
    ]);
    expect(
      parseCommands("Sure.\r\n> quoted\n`x` @lgtmoose override `Migration-Rollback`.", "lgtmoose"),
    ).toEqual([override]);
    // Only the command's own line, and only a name the config allows.
    expect(parseCommands("@lgtmoose override\n`migration-rollback`", "lgtmoose")).toEqual([
      { name: "unknown", word: "override" },
    ]);
    expect(parseCommands("@lgtmoose override `not a name`", "lgtmoose")).toEqual([
      { name: "unknown", word: "override" },
    ]);
    // Words after the code span aren't the name: refused, never read as another check.
    for (const body of [
      "@lgtmoose override `migration-rollback` please",
      "@lgtmoose override `license-header` changelog",
      "@lgtmoose override `license-header``changelog`",
    ]) {
      expect(parseCommands(body, "lgtmoose")).toEqual([{ name: "unknown", word: "override" }]);
    }
    // A code span elsewhere on the line, blanked from the command: the raw line disagrees.
    expect(parseCommands("@lgtmoose override changelog `license-header`", "lgtmoose")).toEqual([
      { name: "unknown", word: "override" },
    ]);
    // Plain words, the raw line agreeing, still work.
    expect(parseCommands("@lgtmoose override changelog.", "lgtmoose")).toEqual([
      { name: "override", check: "changelog" },
    ]);
    // `verify` takes nothing after it, a code span included: help, not a run.
    for (const body of [
      "@lgtmoose verify `plan`",
      "@lgtmoose verify `staging`.",
      "@lgtmoose verify ``x``",
    ]) {
      expect(parseCommands(body, "lgtmoose")).toEqual([{ name: "unknown", word: "verify" }]);
    }
    for (const body of [
      "@lgtmoose verify.",
      "@lgtmoose verify!",
      "@lgtmoose verify ?",
      "@lgtmoose verify",
    ]) {
      expect(parseCommands(body, "lgtmoose"), body).toEqual([{ name: "verify_run" }]);
    }
    // An app's name on the raw line too (NIC-1873), never in a code span.
    expect(parseCommands("@lgtmoose verify web.", "lgtmoose")).toEqual([
      { name: "verify_run", app: "web" },
    ]);
    expect(parseCommands("@lgtmoose verify `web`", "lgtmoose")).toEqual([
      { name: "unknown", word: "verify" },
    ]);
    expect(hasWholeCommand("@lgtmoose verify web", "lgtmoose")).toBe(true);
    expect(hasWholeCommand("@lgtmoose verify `web`", "lgtmoose")).toBe(false);
    // hasWholeCommand agrees with parseCommands on verify: a run is a whole command, help isn't.
    for (const [body, whole] of [
      ["@lgtmoose verify", true],
      ["@lgtmoose verify.", true],
      ["@lgtmoose verify `plan`", false],
      ["@lgtmoose verify..", false],
      ["@lgtmoose verify!?", false],
      ["@lgtmoose verify . plan", false],
    ] as const) {
      expect(hasWholeCommand(body, "lgtmoose"), body).toBe(whole);
      expect(parseCommands(body, "lgtmoose")[0]?.name === "verify_run", body).toBe(whole);
    }
    // verify-plan isn't verify: still a whole command.
    expect(hasWholeCommand("@lgtmoose verify-plan.", "lgtmoose")).toBe(true);
    // Punctuation that strips to nothing isn't nothing after it.
    for (const body of [
      "@lgtmoose verify . plan",
      "@lgtmoose verify ... now please",
      "@lgtmoose verify ?? hmm",
      "@lgtmoose verify ..",
    ]) {
      expect(parseCommands(body, "lgtmoose"), body).toEqual([{ name: "unknown", word: "verify" }]);
      expect(parseCommand(body.replace("@lgtmoose ", "")), body).toEqual({
        name: "unknown",
        word: "verify",
      });
    }
    // Other commands still ignore code spans.
    expect(parseCommands("@lgtmoose forget `abc`", "lgtmoose")).toEqual([
      { name: "unknown", word: "forget" },
    ]);
  });

  it("takes anything else as unknown", () => {
    expect(parseCommand("deploy")).toEqual({ name: "unknown", word: "deploy" });
    expect(parseCommand("full speed")).toEqual({ name: "unknown", word: "full" });
    expect(parseCommand("forget")).toEqual({ name: "unknown", word: "forget" });
    expect(parseCommand("forget a b")).toEqual({ name: "unknown", word: "forget" });
    expect(parseCommand("approve")).toEqual({ name: "unknown", word: "approve" });
    expect(parseCommand("approve this please")).toEqual({ name: "unknown", word: "approve" });
    expect(parseCommand("explain here")).toEqual({ name: "unknown", word: "explain" });
    expect(parseCommand("override")).toEqual({ name: "unknown", word: "override" });
    expect(parseCommand("override Not A Name")).toEqual({ name: "unknown", word: "override" });
    expect(parseCommand("learn:")).toEqual({ name: "unknown", word: "learn" });
  });

  it("reads a comment's commands in order", () => {
    expect(parseCommands("@bot pause\n@bot learnings", "bot")).toEqual([
      { name: "pause" },
      { name: "learnings" },
    ]);
  });
});

describe("learningProposal", () => {
  it("defaults to a repo-wide convention", () => {
    expect(learningProposal("Prefer the shared logger.")).toEqual({
      kind: "convention",
      text: "Prefer the shared logger.",
      scope: { level: "repo" },
    });
  });

  it("reads leading tags for scope, kind and category", () => {
    expect(
      learningProposal("[path ./legacy/**] [kind accepted_pattern] [category style] Old code."),
    ).toEqual({
      kind: "accepted_pattern",
      category: "style",
      text: "Old code.",
      scope: { level: "path", pathGlob: "legacy/**" },
    });
    expect(learningProposal("[org] Use pnpm.")).toMatchObject({ scope: { level: "org" } });
  });

  it("refuses a repeated tag instead of keeping the last one (NIC-1818)", () => {
    expect(learningProposal("[path a.ts] [path b.ts] Keep it short.")).toEqual({
      repeatedTag: "path",
    });
    expect(learningProposal("[org] [kind correction] [ORG] x")).toEqual({ repeatedTag: "org" });
    expect(learningProposal("[kind correction] [kind scoping] x")).toEqual({
      repeatedTag: "kind",
    });
    expect(learningProposal("[category style] [path a.ts] [category naming] x")).toEqual({
      repeatedTag: "category",
    });
    expect(repeatedTagReply("path")).toBe(
      "Not learned: the `[path]` tag is repeated, and a learning takes each tag at most once. Send one learning per path.",
    );
    expect(repeatedTagReply("org")).toContain("Send `[org]` once.");
  });

  it("reads a tag only once, and leaves a repeated one the parser doesn't read in the text", () => {
    expect(learningProposal("[path a.ts] Keep it short.")).toEqual({
      kind: "convention",
      text: "Keep it short.",
      scope: { level: "path", pathGlob: "a.ts" },
    });
    // An unknown kind ends the tags, as before, so it isn't a repeat.
    expect(learningProposal("[kind correction] [kind nonsense] x")).toMatchObject({
      kind: "correction",
      text: "[kind nonsense] x",
    });
  });

  it("leaves an unknown tag, or an unknown kind, in the text", () => {
    expect(learningProposal("[todo] fix")).toMatchObject({ text: "[todo] fix" });
    expect(learningProposal("[kind nonsense] x")).toMatchObject({
      kind: "convention",
      text: "[kind nonsense] x",
    });
  });
});

describe("helpText", () => {
  it("names every command with the bot's handle", () => {
    const text = helpText("moose");
    for (const command of [
      "review",
      "full review",
      "pause",
      "resume",
      "explain",
      "ignore",
      "learn:",
      "learnings",
      "approve",
      "forget",
      "override",
      "help",
    ]) {
      expect(text).toContain(`@moose ${command}`);
    }
  });
});

describe("decline (NIC-1397)", () => {
  const read = (body: string) => parseCommands(body, ["lgtmoose-acme", "lgtmoose"]);
  const help = [{ name: "unknown", word: "decline" }];

  it("reads the scenario ID, its app, and the reason as written", () => {
    const checkout = { name: "decline", scenario: "checkout-flow" };
    const reason = "The `cart` page is flaky, see #12";
    for (const body of [
      `@lgtmoose decline checkout-flow ${reason}`,
      `@lgtmoose-acme[bot] Decline \`checkout-flow\` ${reason}  `,
      `Hello\r\n  @lgtmoose, decline checkout-flow: ${reason}\r\nBye`,
    ]) {
      expect(read(body), body).toEqual([{ ...checkout, reason }]);
      expect(hasWholeCommand(body, "lgtmoose-acme") || hasWholeCommand(body, "lgtmoose")).toBe(
        true,
      );
    }
    expect(read("@lgtmoose decline `web/checkout-flow` flaky")).toEqual([
      { ...checkout, app: "web", reason: "flaky" },
    ]);
  });

  it("has no reason when none was given", () => {
    for (const body of ["checkout", "`checkout`", "checkout:", "checkout ?", "checkout  …"]) {
      expect(read(`@lgtmoose decline ${body}`), body).toEqual([
        { name: "decline", scenario: "checkout" },
      ]);
      expect(hasWholeCommand(`@lgtmoose decline ${body}`, "lgtmoose")).toBe(false);
    }
  });

  it("keeps everything else what it was: help, or no command", () => {
    for (const body of [
      "@lgtmoose decline",
      "@lgtmoose declined checkout as flaky",
      "@lgtmoose decline-all checkout flaky",
      "@lgtmoose decline checkout, it's flaky",
      "@lgtmoose decline checkout? it's flaky",
      "@lgtmoose decline Checkout it's flaky",
      "@lgtmoose decline src/a.ts:10 it's fine",
      "@lgtmoose decline `checkout flow` it's flaky",
    ]) {
      expect(
        read(body).map(({ name }) => name),
        body,
      ).toEqual(["unknown"]);
    }
    // Inside a sentence: help, as before.
    expect(read("Should we ask @lgtmoose decline checkout because it's flaky")).toEqual(help);
    expect(read("- @lgtmoose decline checkout it's flaky")).toEqual(help);
    // Quoted, or in code.
    for (const body of [
      "> @lgtmoose decline checkout it's flaky",
      "`@lgtmoose decline checkout it's flaky`",
      "```\n@lgtmoose decline checkout it's flaky\n```",
    ]) {
      expect(read(body), body).toEqual([]);
    }
    expect(read("@lgtmoose `x` decline checkout it's flaky")).toEqual(help);
    // Other commands' own text.
    expect(read("@lgtmoose learn: decline checkout changes")).toMatchObject([{ name: "learn" }]);
    expect(read("@lgtmoose ignore decline checkout x")).toEqual([{ name: "ignore" }]);
  });

  it("is in the help list where verify runs are on", () => {
    expect(helpText("moose", { verifyRuns: true })).toContain(
      "`@moose decline <scenario-id> <reason>`",
    );
    expect(helpText("moose")).not.toContain("decline <scenario-id>");
  });
});
