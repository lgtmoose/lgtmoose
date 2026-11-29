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

/** Each branch's tip, as `git/ref/heads/<branch>` resolves it. */
const TIPS: Record<string, string> = {
  main: "1".repeat(40),
  trunk: "2".repeat(40),
  mine: "3".repeat(40),
};

/**
 * GitHub as the check reads it: the PR's base and default branch now, each branch's tip, and
 * lists by the branch whose tip they're read at. `reads` names that branch.
 */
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
    async branchTip(_repo, branch) {
      return TIPS[branch] ?? "f".repeat(40);
    },
    async declineList(_repo, sha) {
      const branch = Object.keys(TIPS).find((name) => TIPS[name] === sha) ?? sha;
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
  it("reads the PR now, resolves the default branch as a branch, and reads the config there", async () => {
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
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).toEqual({
      allowed: true,
    });
    expect(reads).toEqual(["tip main", `file ${TIP}`]);
  });
});

describe("tags named like the default branch (NIC-1203)", () => {
  it("never uses a tag: the config is read only at the branch's resolved commit", async () => {
    // A tag `main` points at a commit that lists the author. The branch `main` doesn't.
    const BRANCH_TIP = "1".repeat(40);
    const TAGGED = "9".repeat(40);
    const configs: Record<string, string[]> = {
      main: ["dev"],
      [TAGGED]: ["dev"],
      [BRANCH_TIP]: [],
    };
    const asked: string[] = [];
    const github: DeclineSource = {
      pullBase: async () => ({ baseRef: "main", defaultBranch: "main" }),
      branchTip: async () => BRANCH_TIP,
      declineList: async (_repo, ref) => {
        asked.push(ref);
        return configs[ref] ?? [];
      },
    };
    expect(await authorMayDeclineBlocking(github, "acme/shop", 1, "dev")).toEqual({
      allowed: false,
      reason: "unlisted",
    });
    expect(asked).toEqual([BRANCH_TIP]);
    // A tip that isn't a commit (a name, say) is refused rather than read.
    const named = { ...github, branchTip: async () => "main" };
    expect(await authorMayDeclineBlocking(named, "acme/shop", 1, "dev")).toMatchObject({
      reason: "unread",
    });
    expect(asked).toEqual([BRANCH_TIP]);
  });
});

describe("why a read failed", () => {
  it("says the token can't read the config, or needs SSO, or to try again", async () => {
    const failing = (error: unknown): DeclineSource => ({
      pullBase: async () => ({ baseRef: "main", defaultBranch: "main" }),
      branchTip: async () => "1".repeat(40),
      declineList: async () => {
        throw error;
      },
    });
    const forbidden = await authorMayDeclineBlocking(
      failing(Object.assign(new Error("HTTP 403"), { status: 403 })),
      "acme/shop",
      1,
      "dev",
    );
    expect(forbidden).toEqual({ allowed: false, reason: "unread", cause: "forbidden" });
    expect(declineRefusal(forbidden)).toContain("The token can't read the repository's");
    const sso = await authorMayDeclineBlocking(
      failing(Object.assign(new Error("HTTP 403"), { status: 403, sso: true })),
      "acme/shop",
      1,
      "dev",
    );
    expect(declineRefusal(sso)).toContain("SAML single sign-on");
    const down = await authorMayDeclineBlocking(
      failing(Object.assign(new Error("HTTP 502"), { status: 502 })),
      "acme/shop",
      1,
      "dev",
    );
    expect(declineRefusal(down)).toContain("try again");
  });
});

describe("declineListCache", () => {
  it("keeps a repository's list a minute at most, by commit, and never a failure", async () => {
    let now = 0;
    const cache = declineListCache(120_000, () => now);
    const read = vi.fn(async () => ["dev"]);
    await cache("Acme/Shop", "main", read);
    await cache("acme/shop", "main", read);
    expect(read).toHaveBeenCalledTimes(1);
    // Another commit (a new tip, or a renamed default branch) is read on its own.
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
