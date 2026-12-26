import { describe, expect, it } from "vitest";
import type {
  AudienceMember,
  Decision,
  Label,
  Principal,
  Readers,
  Sink,
} from "../contracts/index.js";
import { createDecide } from "./decide.js";

const decide = createDecide({ linkHosts: ["github.com", "linear.app"] });

const partakeSlack = { platform: "slack", workspaceId: "T1" } as const;
const otherSlack = { platform: "slack", workspaceId: "T2" } as const;

const asker: Principal = { personId: "p-ana", chat: { ...partakeSlack, userId: "U1" } };

function member(personId: string, extra: Partial<AudienceMember> = {}): AudienceMember {
  return { personId, workspace: partakeSlack, guest: false, readableResources: [], ...extra };
}

const ana = member("p-ana", { readableResources: ["partake:org-1"] });
const ben = member("p-ben", { readableResources: ["partake:org-1"] });
const cat = member("p-cat");
const guest = member("p-gus", { guest: true, readableResources: ["partake:org-1"] });
const connectUser = member("p-con", {
  workspace: otherSlack,
  readableResources: ["partake:org-1"],
});

function thread(...audience: AudienceMember[]): Sink {
  return { kind: "thread-reply", channelId: "C1", threadId: "1.0", audience };
}

const workspace: Readers = { kind: "workspace", workspace: partakeSlack };
const otherWorkspace: Readers = { kind: "workspace", workspace: otherSlack };
const anaAndBen: Readers = { kind: "people", personIds: ["p-ana", "p-ben"] };
const benOnly: Readers = { kind: "people", personIds: ["p-ben"] };
const anaOnly: Readers = { kind: "people", personIds: ["p-ana"] };
const org1: Readers = { kind: "source-access", resource: "partake:org-1" };

function label(readers: Readers, trusted = true): Label {
  return { source: "partake", readers, trusted };
}

const run: Decision["outcome"] = "run";
const refuse: Decision["outcome"] = "refuse";
const ask: Decision["outcome"] = "ask";

function write(destructive = true): Sink {
  return { kind: "write", tool: "linear__save_issue", destructive };
}

describe("decide", () => {
  const cases: readonly [string, Sink, Label, Decision["outcome"]][] = [
    // A reply in the thread: everyone in it must be able to read the field.
    ["thread of staff, workspace data", thread(ana, ben, cat), label(workspace), run],
    ["thread with a guest, workspace data", thread(ana, guest), label(workspace), refuse],
    [
      "thread with a Connect user, workspace data",
      thread(ana, connectUser),
      label(workspace),
      refuse,
    ],
    ["thread, another workspace's data", thread(ana), label(otherWorkspace), refuse],
    ["thread of the named people", thread(ana, ben), label(anaAndBen), run],
    ["thread with someone not named", thread(ana, ben, cat), label(anaAndBen), refuse],
    ["thread where all may read the resource", thread(ana, ben), label(org1), run],
    ["thread where one may not read the resource", thread(ana, ben, cat), label(org1), refuse],
    ["thread with a guest who may read the resource", thread(ana, guest), label(org1), run],
    ["thread whose audience is unknown", thread(), label(workspace), refuse],
    ["thread, untrusted data all may read", thread(ana, ben), label(workspace, false), run],
    // A DM: only to the asker, and only what the asker may read.
    ["DM to the asker, workspace data", { kind: "dm", personId: "p-ana" }, label(workspace), run],
    [
      "DM to the asker, another workspace's data",
      { kind: "dm", personId: "p-ana" },
      label(otherWorkspace),
      refuse,
    ],
    ["DM to the asker, named", { kind: "dm", personId: "p-ana" }, label(anaAndBen), run],
    ["DM to the asker, not named", { kind: "dm", personId: "p-ana" }, label(benOnly), refuse],
    ["DM to the asker, source access", { kind: "dm", personId: "p-ana" }, label(org1), run],
    ["DM to someone else", { kind: "dm", personId: "p-ben" }, label(benOnly), refuse],
    // Even of data the asker may read (NIC-2547).
    ["DM to someone else", { kind: "dm", personId: "p-ben" }, label(workspace), refuse],
    // A link: a listed host, from trusted text.
    [
      "link to a listed host",
      { kind: "link", host: "github.com", within: "thread-reply" },
      label(workspace),
      run,
    ],
    [
      "link to a listed host in other case",
      { kind: "link", host: "GitHub.com.", within: "dm" },
      label(org1),
      run,
    ],
    [
      "link to a subdomain of a listed host",
      { kind: "link", host: "gist.github.com", within: "dm" },
      label(org1),
      refuse,
    ],
    [
      "link to an unlisted host",
      { kind: "link", host: "evil.example", within: "dm" },
      label(org1),
      refuse,
    ],
    [
      "link from untrusted text",
      { kind: "link", host: "github.com", within: "dm" },
      label(org1, false),
      refuse,
    ],
    // A write: the asker approves it when they may read what it carries (NIC-1890).
    ["write of the asker's own data", write(), label(anaOnly, false), ask],
    ["write of data the asker and others may read", write(false), label(anaAndBen), ask],
    ["write of data the asker may not read", write(), label(benOnly), refuse],
    ["write of the asker's workspace's data", write(), label(workspace), ask],
    ["write of another workspace's data", write(), label(otherWorkspace), refuse],
    ["write of a resource read with the asker's access", write(), label(org1), ask],
  ];

  it.each(cases)("%s", (_name, sink, fieldLabel, outcome) => {
    expect(decide(sink, fieldLabel, asker).outcome).toBe(outcome);
  });

  it("gives every refusal a reason", () => {
    for (const [, sink, fieldLabel, outcome] of cases) {
      const decision = decide(sink, fieldLabel, asker);
      if (outcome === refuse) {
        expect(decision).toEqual({ outcome: "refuse", reason: expect.stringMatching(/\S/) });
      }
    }
  });

  it("gives the same answer every time, whatever was decided before", () => {
    const first = cases.map(([, sink, fieldLabel]) => decide(sink, fieldLabel, asker));
    const again = [...cases]
      .reverse()
      .map(([, sink, fieldLabel]) => decide(sink, fieldLabel, asker));
    expect(again.reverse()).toEqual(first);
  });

  it("asks the asker alone to approve a write they may read, destructive or not (NIC-1890)", () => {
    for (const destructive of [false, true]) {
      expect(decide(write(destructive), label(anaAndBen), asker)).toEqual({
        outcome: ask,
        approvers: ["p-ana"],
        reason: expect.stringMatching(/\S/),
      });
    }
  });

  it("refuses a sink it has no rule for", () => {
    const unknown = { kind: "memory" } as unknown as Sink;
    expect(decide(unknown, label(workspace), asker).outcome).toBe(refuse);
  });

  it("throws on readers it has no rule for, so nothing is sent", () => {
    const unknown = label({ kind: "everyone" } as unknown as Readers);
    expect(() => decide(thread(ana), unknown, asker)).toThrow(/No rule for readers/);
  });
});
