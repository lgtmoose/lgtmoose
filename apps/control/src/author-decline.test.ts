import { ConfigError } from "@lgtmoose/config";
import type { PullReader, PullRequest } from "@lgtmoose/pipeline";
import { describe, expect, it, vi } from "vitest";
import {
  authorMayDeclineBlocking,
  declineListCache,
  declineRefusal,
  readerDeclineSource,
  type DeclineSource,
} from "./author-decline.js";

/** GitHub as the check reads it: the PR's base and default branch now, and lists by branch. */
function source(state: {
  baseRef: string;
  defaultBranch: string;
  lists: Record<string, string[] | Error>;
}): DeclineSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async pullBase() {
      return { baseRef: state.baseRef, defaultBranch: state.defaultBranch };
    },
    async declineList(_repo, branch) {
      reads.push(branch);
      const list = state.lists[branch];
      if (list instanceof Error) throw list;
      return list ?? [];
    },
  };
}

describe("authorMayDeclineBlocking (NIC-1203)", () => {
  it("allows a listed author on a PR based on the default branch, ignoring case", async () => {
    const github = source({ baseRef: "main", defaultBranch: "main", lists: { main: ["dev"] } });
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "Dev")).toEqual({
      allowed: true,
    });
    expect(github.reads).toEqual(["main"]);
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "other")).toEqual({
      allowed: false,
      reason: "unlisted",
    });
  });

  it("refuses a PR retargeted off the default branch, live, without reading its config", async () => {
    const state = {
      baseRef: "main",
      defaultBranch: "main",
      lists: { main: ["dev"], mine: ["dev"] },
    };
    const github = source(state);
    expect((await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).allowed).toBe(true);
    // Retargeted since: the next check sees it at once.
    state.baseRef = "mine";
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).toEqual({
      allowed: false,
      reason: "other_base",
    });
    expect(github.reads).toEqual(["main"]);
  });

  it("follows a renamed default branch live", async () => {
    // `main` was renamed `trunk`, and the PR moved with it; the list is read at `trunk` now.
    const state = { baseRef: "trunk", defaultBranch: "trunk", lists: { main: [], trunk: ["dev"] } };
    const github = source(state);
    expect((await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).allowed).toBe(true);
    expect(github.reads).toEqual(["trunk"]);
    // A PR still on the old name isn't based on the default branch any more.
    state.baseRef = "main";
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).toMatchObject({
      reason: "other_base",
    });
  });

  it("refuses on an invalid config, naming its keys, and on a failed read", async () => {
    const invalid = new ConfigError(".lgtmoose.yaml", [
      { path: "decline.blocking_by[0]", message: "decline.blocking_by holds GitHub logins" },
    ]);
    const log = vi.fn();
    const bad = source({ baseRef: "main", defaultBranch: "main", lists: { main: invalid } });
    const refused = await authorMayDeclineBlocking(bad, "acme/shop", 1, "dev", log);
    expect(refused).toEqual({
      allowed: false,
      reason: "invalid",
      keys: ["decline.blocking_by[0]"],
    });
    expect(declineRefusal(refused)).toContain("is invalid (`decline.blocking_by[0]`)");
    expect(log).toHaveBeenCalledWith("decline.blocking_by unread", expect.anything());
    const down = source({
      baseRef: "main",
      defaultBranch: "main",
      lists: { main: new Error("GitHub answered 502") },
    });
    const unread = await authorMayDeclineBlocking(down, "acme/shop", 1, "dev");
    expect(unread).toEqual({ allowed: false, reason: "unread" });
    expect(declineRefusal(unread)).toContain("couldn't be read");
    expect(declineRefusal({ allowed: false, reason: "other_base" })).toContain(
      "only applies to pull requests based on the default branch",
    );
    expect(declineRefusal({ allowed: true })).toBeUndefined();
  });
});

describe("readerDeclineSource", () => {
  it("reads the PR now and the config at the default branch's tip, never the PR's base", async () => {
    const TIP = "c".repeat(40);
    const reads: string[] = [];
    const reader: Pick<PullReader, "pull" | "branchTip" | "fileAt"> = {
      pull: async () => ({ baseRef: "main", defaultBranch: "main" }) as PullRequest,
      branchTip: async (_target, branch) => {
        reads.push(`tip ${branch}`);
        return TIP;
      },
      fileAt: async (_target, sha) => {
        reads.push(`file ${sha}`);
        return "decline:\n  blocking_by: [Dev]\n";
      },
    };
    const github = readerDeclineSource(reader, { owner: "acme", repo: "shop", number: 1 });
    expect(await github.pullBase("acme/shop", 1)).toEqual({
      baseRef: "main",
      defaultBranch: "main",
    });
    expect(await github.declineList("acme/shop", "main")).toEqual(["dev"]);
    expect(reads).toEqual(["tip main", `file ${TIP}`]);
  });
});

describe("declineListCache", () => {
  it("keeps a repository's list a minute at most, by branch, and never a failure", async () => {
    let now = 0;
    const cache = declineListCache(120_000, () => now);
    const read = vi.fn(async () => ["dev"]);
    await cache("Acme/Shop", "main", read);
    await cache("acme/shop", "main", read);
    expect(read).toHaveBeenCalledTimes(1);
    // Another branch (a renamed default branch) is read on its own.
    await cache("acme/shop", "trunk", read);
    expect(read).toHaveBeenCalledTimes(2);
    // Capped at 60 s, whatever was asked for.
    now = 60_000;
    await cache("acme/shop", "main", read);
    expect(read).toHaveBeenCalledTimes(3);
    const failing = vi.fn(async (): Promise<string[]> => {
      throw new Error("down");
    });
    await expect(cache("acme/other", "main", failing)).rejects.toThrow("down");
    await expect(cache("acme/other", "main", failing)).rejects.toThrow("down");
    expect(failing).toHaveBeenCalledTimes(2);
  });
});
