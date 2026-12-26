import { describe, expect, it } from "vitest";

import { escapeMrkdwn, HOME_ASK_TEXT, homeView, publishHome, type HomeContent } from "./home.js";
import type { SlackCall } from "./web.js";

const base: Omit<HomeContent, "sources"> = {
  privacyText: "*How I handle what you ask me*",
  noSourcesText: "Nothing to connect.",
  linkMinutes: 10,
};

function texts(view: Record<string, unknown>): string[] {
  return (view.blocks as { text?: { text: string }; elements?: { text: string }[] }[]).flatMap(
    (block) => [
      ...(block.text === undefined ? [] : [block.text.text]),
      ...(block.elements ?? []).map((element) => element.text),
    ],
  );
}

describe("the App Home view (NIC-1887)", () => {
  it("escapes Slack's mrkdwn control characters", () => {
    expect(escapeMrkdwn("a & <b> <!here> <@U1>")).toBe(
      "a &amp; &lt;b&gt; &lt;!here&gt; &lt;@U1&gt;",
    );
  });

  it("is a home view with how to ask, the privacy text and each source's state", () => {
    const view = homeView({
      ...base,
      sources: {
        kind: "listed",
        sources: [
          { name: "acme", connected: true, connectUrl: "https://chat.example.com/connect?link=a" },
          { name: "a<b>", connected: false, connectUrl: "https://chat.example.com/connect?link=b" },
        ],
        withoutTools: [],
      },
    });
    expect(view.type).toBe("home");
    const all = texts(view);
    expect(all[0]).toContain("How to ask me");
    expect(all).toContain(base.privacyText);
    expect(all).toContain(
      "*acme*: signed in. When you ask me something, I try to read it as you. If I've told you to connect again, use the button here. To disconnect, run `/coworker disconnect acme`.",
    );
    // A name is escaped, so it can't become a mention or a link.
    expect(all).toContain(
      "*a&lt;b&gt;*: not connected. I can't read it for you until you connect it.",
    );
    expect(all.at(-1)).toContain("10 minutes");
    // The tab isn't updated by itself after a sign-in (NIC-2459).
    expect(all.at(-1)).toContain("to see a change after you connect or disconnect");
    const buttons = (view.blocks as { accessory?: { url: string } }[]).flatMap((block) =>
      block.accessory === undefined ? [] : [block.accessory.url],
    );
    expect(buttons).toEqual([
      "https://chat.example.com/connect?link=a",
      "https://chat.example.com/connect?link=b",
    ]);
  });

  it("offers no sign-in to a source with no allowed tool (NIC-2458)", () => {
    const view = homeView({
      ...base,
      sources: { kind: "listed", sources: [], withoutTools: ["acme"] },
    });
    expect(texts(view).at(-1)).toBe(
      "*acme*: I can't read it yet, because an admin hasn't allowed any of its tools for me. If you signed in to it before, `/coworker disconnect acme` removes that.",
    );
    expect(JSON.stringify(view)).not.toContain("accessory");
  });

  it("says that connecting isn't set up, with no buttons", () => {
    const view = homeView({ ...base, sources: { kind: "none" } });
    expect(texts(view).at(-1)).toBe("Nothing to connect.");
    expect(JSON.stringify(view)).not.toContain("accessory");
  });

  it("doesn't mention sources when no custom source is set up (NIC-2459)", () => {
    const view = homeView({ ...base, sources: { kind: "unset" } });
    expect(texts(view)).toEqual([HOME_ASK_TEXT, base.privacyText]);
    expect(HOME_ASK_TEXT).toContain("Mention me in each reply too, or I won't answer it."); // NIC-2586
  });

  it("tells someone the coworker doesn't answer why, in place of how to ask (NIC-2459)", () => {
    const reply = "Sorry, I only answer staff here.";
    const view = homeView({ ...base, sources: { kind: "refused", reply } });
    expect(texts(view)).toEqual([reply, base.privacyText]);
  });

  it("publishes the view as the user's App Home", async () => {
    const calls: { method: string; body: Readonly<Record<string, unknown>> }[] = [];
    const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
      calls.push({ method, body });
      return { ok: true };
    }) as SlackCall;
    const view = homeView({ ...base, sources: { kind: "none" } });
    await publishHome(call, "U0ANA", view);
    expect(calls).toEqual([{ method: "views.publish", body: { user_id: "U0ANA", view } }]);
  });
});
