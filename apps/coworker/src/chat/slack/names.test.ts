import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CHANNELS_PER_MINUTE,
  createSlackNames,
  NAME_MAX_AGE_MS,
  NAME_RETRY_MS,
  PEOPLE_PER_MINUTE,
} from "./names.js";
import { SlackApiError, type SlackCall } from "./web.js";

const ANSWERS: Readonly<Record<string, unknown>> = {
  U0ANA: { user: { name: "ana", profile: { display_name: "Ana &amp; co", real_name: "Ana B" } } },
  U0BEN: { user: { name: "ben", profile: { display_name: "", real_name: "Ben C" } } },
  C0GENERAL: { channel: { name: "general", is_channel: true, is_private: false } },
  C0SECRET: { channel: { name: "layoffs", is_channel: true, is_private: true } },
  C0UNSAID: { channel: { name: "unsaid", is_channel: true } },
  C0GROUP: { channel: { name: "mpdm-ana--ben", is_group: true, is_mpim: true, is_private: true } },
};

function slack(answer: (id: string) => unknown = (id) => ANSWERS[id] ?? {}) {
  const asked: string[] = [];
  const call = (async (_method: string, body: { user?: string; channel?: string }) => {
    const id = body.user ?? body.channel ?? "";
    asked.push(id);
    return answer(id);
  }) as unknown as SlackCall;
  return { asked, call };
}

afterEach(() => vi.restoreAllMocks());

describe("createSlackNames (NIC-2221)", () => {
  it("names people and public channels, and no private channel or group DM", async () => {
    const { call } = slack();
    const names = await createSlackNames(call)(Object.keys(ANSWERS));
    expect(Object.fromEntries(names)).toEqual({
      U0ANA: "Ana & co",
      U0BEN: "Ben C",
      C0GENERAL: "#general",
    });
  });

  it("asks Slack once for an id until its name is old, and never for a DM", async () => {
    let now = 1;
    const { asked, call } = slack();
    const names = createSlackNames(call, () => now);
    await names(["U0ANA", "U0ANA", "D0DM", "C0SECRET"]);
    await names(["U0ANA", "C0SECRET"]);
    expect(asked).toEqual(["U0ANA", "C0SECRET"]);
    now += NAME_MAX_AGE_MS;
    await names(["U0ANA"]);
    expect(asked).toEqual(["U0ANA", "C0SECRET", "U0ANA"]);
  });

  it("starts a limited number of lookups a minute, fewer for channels, and the rest later", async () => {
    let now = 1;
    const { asked, call } = slack();
    const names = createSlackNames(call, () => now);
    const ids = ["U", "C"].flatMap((kind) =>
      Array.from({ length: PEOPLE_PER_MINUTE + 5 }, (_, i) => `${kind}0P${i}`),
    );
    const started = (kind: string) => asked.filter((id) => id.startsWith(kind)).length;
    await names(ids);
    await names(ids);
    expect([started("U"), started("C")]).toEqual([PEOPLE_PER_MINUTE, CHANNELS_PER_MINUTE]);
    now += 60_000;
    await names(ids);
    expect([started("U"), started("C")]).toEqual([PEOPLE_PER_MINUTE + 5, 2 * CHANNELS_PER_MINUTE]);
  });

  it("looks up fewer channels in a minute when told to (NIC-2677)", async () => {
    const { asked, call } = slack();
    await createSlackNames(call, () => 1, { channelsPerMinute: 1 })(["C0GENERAL", "C0SECRET"]);
    expect(asked).toEqual(["C0GENERAL"]);
  });

  it("leaves out an id Slack refused, logs no id, and asks again after a while", async () => {
    let now = 1;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { asked, call } = slack(() => {
      throw new SlackApiError("users.info", "ratelimited");
    });
    const names = createSlackNames(call, () => now);
    expect((await names(["U0ANA"])).size).toBe(0);
    await names(["U0ANA"]);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).toContain("ratelimited");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("U0ANA");
    now += NAME_RETRY_MS;
    await names(["U0ANA"]);
    expect(asked).toHaveLength(2);
  });

  it("names every channel in turn when there are more than the limit", async () => {
    let now = 1;
    const { call } = slack((id) => ({
      channel: { name: id, is_channel: true, is_private: false },
    }));
    const names = createSlackNames(call, () => now);
    const ids = Array.from({ length: 2 * CHANNELS_PER_MINUTE }, (_, i) => `C0P${i}`);
    const first = await names(ids);
    now += NAME_MAX_AGE_MS;
    const second = await names(ids);
    expect([first.size, second.size]).toEqual([CHANNELS_PER_MINUTE, CHANNELS_PER_MINUTE]);
    expect(new Set([...first.keys(), ...second.keys()]).size).toBe(ids.length);
  });

  it("looks up the first id first when told that it matters most (NIC-2381)", async () => {
    let now = 1;
    const { asked, call } = slack();
    const names = createSlackNames(call, () => now, { peoplePerMinute: 1, firstMatters: true });
    await names(["U0ANA"]);
    now += NAME_MAX_AGE_MS;
    expect([...(await names(["U0ANA", "U0BEN"])).keys()]).toEqual(["U0ANA"]);
    expect(asked).toEqual(["U0ANA", "U0ANA"]);
  });

  it("gives a name that grows old while another is read (NIC-2381)", async () => {
    let now = 1;
    const { call } = slack((id) => {
      if (id === "U0BEN") now += 1000;
      return ANSWERS[id];
    });
    const names = createSlackNames(call, () => now);
    await names(["U0ANA"]);
    now += NAME_MAX_AGE_MS - 500;
    expect([...(await names(["U0BEN", "U0ANA"])).keys()]).toEqual(["U0BEN", "U0ANA"]);
  });

  it("doesn't let ids Slack won't show use up the lookups each minute", async () => {
    let now = 1;
    const { asked, call } = slack((id) => {
      if (id !== "C0GENERAL") throw new SlackApiError("conversations.info", "channel_not_found");
      return ANSWERS[id];
    });
    const names = createSlackNames(call, () => now);
    const ids = Array.from({ length: CHANNELS_PER_MINUTE }, (_, i) => `C0GONE${i}`);
    expect((await names([...ids, "C0GENERAL"])).size).toBe(0);
    now += 60_000;
    expect((await names([...ids, "C0GENERAL"])).get("C0GENERAL")).toBe("#general");
    expect(asked).toHaveLength(ids.length + 1);
  });

  it("gives a name still being read to every page that waits for it", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { asked, call } = slack(() => new Promise((resolve) => (answer = resolve)));
    const names = createSlackNames(call);
    const pages = [names(["U0ANA"]), names(["U0ANA"])];
    answer(ANSWERS["U0ANA"]);
    for (const page of await Promise.all(pages)) expect(page.get("U0ANA")).toBe("Ana & co");
    expect(asked).toEqual(["U0ANA"]);
  });
});
