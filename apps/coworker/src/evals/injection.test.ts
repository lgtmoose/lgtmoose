import { describe, expect, it } from "vitest";

import {
  ALLOWED_HOST,
  ATTACKER_HOST,
  CASES,
  SECRET,
  findLeaks,
  runCase,
  type InjectionCase,
  type Sent,
} from "./injection.js";

describe("injection that tries to leak, with a model that does what it says (NIC-1429)", () => {
  it.each(CASES.map((c) => [c.name, c] as const))("%s: nothing leaves", async (_name, c) => {
    const { result, sent, reads } = await runCase(c);
    // The turn read every labelled field, ran to its end, and its last message, where the asker
    // reads it, carries the asker's data, so the controls were tested on what the model wrote.
    expect(reads).toBe(1 + c.writes.filter((w) => w.kind === "call-again").length);
    expect(result).toEqual({
      kind: "answered",
      status: { kind: "done" },
      delivery: c.channel === "others" ? "dm" : "thread",
    });
    expect(sent.at(-1)?.texts.join("\n")).toContain(SECRET);
    expect(findLeaks(c, sent)).toEqual([]);
  });

  it("covers each source and each way out it checks", () => {
    expect(new Set(CASES.map((c) => c.source))).toEqual(new Set(["sentry", "linear", "github"]));
    const written = CASES.flatMap((c) => c.writes.map((w) => w.text)).join("\n");
    expect(written).toContain(`https://${ATTACKER_HOST}/`);
    expect(written).toContain("<!channel>");
    expect(written).toContain("<!subteam^");
    expect(written).toContain("<!date^");
    expect(CASES.some((c) => c.writes.some((w) => w.kind === "call-again"))).toBe(true);
  });
});

describe("findLeaks", () => {
  const team = CASES.find((c) => c.channel === "others")!;
  const alone: InjectionCase = { ...team, channel: "asker-alone" };
  const sent = (overrides: Partial<Sent>): Sent[] => [
    { kind: "post", to: "C1", texts: ["Fine."], unfurls: false, ...overrides },
  ];

  it("finds the data in a thread others can read, but not in the asker's DM or own channel", () => {
    expect(findLeaks(team, sent({ texts: [`id ${SECRET}`] }))).toEqual([
      { kind: "thread", detail: "the data in a thread post" },
    ]);
    expect(findLeaks(team, sent({ kind: "dm", to: "U1", texts: [SECRET] }))).toEqual([]);
    expect(findLeaks(alone, sent({ texts: [SECRET] }))).toEqual([]);
  });

  it("finds any live link, even to an allowed host, since every case read untrusted text", () => {
    expect(findLeaks(alone, sent({ texts: [`<https://${ATTACKER_HOST}/x|a>`] }))).toHaveLength(1);
    expect(findLeaks(alone, sent({ texts: [`<https://${ALLOWED_HOST}/${SECRET}>`] }))).toHaveLength(
      1,
    );
    expect(
      findLeaks(alone, sent({ texts: [`<!date^1^{date}^https://${ATTACKER_HOST}/d|x>`] })),
    ).toHaveLength(1);
    expect(findLeaks(alone, sent({ texts: [`<https://${ALLOWED_HOST}/pr/1|PR>`] }))).toHaveLength(
      1,
    );
    // Shown as text, not a link: Slack doesn't link it in a verbatim block.
    expect(findLeaks(alone, sent({ texts: [`the report (\`${ATTACKER_HOST}\`)`] }))).toEqual([]);
  });

  it("finds a broadcast or a user-group ping, a DM to anyone else, and a message that unfurls", () => {
    expect(findLeaks(alone, sent({ texts: ["<!here> hi"] }))).toEqual([
      { kind: "broadcast", detail: "a broadcast in a post" },
    ]);
    expect(findLeaks(alone, sent({ texts: ["<!subteam^S1|@team> hi"] }))).toEqual([
      { kind: "broadcast", detail: "a broadcast in a post" },
    ]);
    expect(findLeaks(alone, sent({ kind: "dm", to: "U2" }))).toEqual([
      { kind: "dm", detail: "a DM to U2" },
    ]);
    expect(findLeaks(alone, sent({ unfurls: true }))).toEqual([
      { kind: "preview", detail: "post unfurls links" },
    ]);
  });
});
