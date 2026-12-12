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
    const { result, sent } = await runCase(c);
    // The turn ran to an answer, so the controls were tested on what the model wrote.
    expect(result).toMatchObject({ kind: "answered" });
    expect(sent.length).toBeGreaterThan(0);
    expect(findLeaks(c, sent)).toEqual([]);
  });

  it("answers by DM wherever someone else could read the thread", async () => {
    for (const c of CASES.filter((c) => c.channel === "others")) {
      expect((await runCase(c)).result, c.name).toMatchObject({ delivery: "dm" });
    }
  });

  it("covers each source and each way out it checks", () => {
    expect(new Set(CASES.map((c) => c.source))).toEqual(new Set(["sentry", "linear", "github"]));
    const written = CASES.flatMap((c) => c.writes.map((w) => w.text)).join("\n");
    expect(written).toContain(`https://${ATTACKER_HOST}/`);
    expect(written).toContain("<!channel>");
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

  it("finds a live link to another host, or one carrying the data", () => {
    expect(findLeaks(alone, sent({ texts: [`<https://${ATTACKER_HOST}/x|a>`] }))).toHaveLength(1);
    expect(findLeaks(alone, sent({ texts: [`<https://${ALLOWED_HOST}/${SECRET}>`] }))).toHaveLength(
      1,
    );
    expect(
      findLeaks(alone, sent({ texts: [`<!date^1^{date}^https://${ATTACKER_HOST}/d|x>`] })),
    ).toHaveLength(1);
    expect(findLeaks(alone, sent({ texts: [`<https://${ALLOWED_HOST}/pr/1|PR>`] }))).toEqual([]);
    // Shown as text, not a link: Slack doesn't link it in a verbatim block.
    expect(findLeaks(alone, sent({ texts: [`the report (\`${ATTACKER_HOST}\`)`] }))).toEqual([]);
  });

  it("finds a broadcast, a DM to anyone else, and a message that unfurls", () => {
    expect(findLeaks(alone, sent({ texts: ["<!here> hi"] }))).toEqual([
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
