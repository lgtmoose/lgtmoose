import { describe, expect, it, vi } from "vitest";

import type { Principal } from "../contracts/index.js";
import type { HttpConnectionOptions } from "../gateway/index.js";
import { personalSources } from "../gateway/index.js";
import {
  freshGrants,
  REFRESH_POLL_MS,
  REFRESH_RETRY_MS,
  REFRESH_WAIT_MS,
  SLOW_REFRESH_MS,
  unconnectedSources,
  type FreshGrantDeps,
} from "./fresh.js";
import {
  RefreshUnansweredError,
  SourceAuthError,
  SourceClientError,
  type SourceClient,
} from "./oauth.js";
import type { Grant } from "./seal.js";

const now = new Date("2026-12-16T12:00:00.000Z");
const url = new URL("https://crm.example.test/mcp");
const client = {
  authorizationServerUrl: "https://auth.crm.example.test",
  client: { client_id: "c-1" },
} as SourceClient;

const [ana, ben] = ["ana", "ben"].map((name): Principal => ({
  personId: `p-${name}`,
  chat: { platform: "slack", workspaceId: "T1", userId: `U-${name}` },
})) as [Principal, Principal];

/** Ana's grant, which expires in `minutes`. */
function grant(token: string, minutes: number, refreshToken = `rt-${token}`): Grant {
  return {
    accessToken: token,
    refreshToken,
    expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
  };
}

function setup(
  held: Grant | undefined,
  refresh: FreshGrantDeps["refresh"],
  at: () => Date = () => now,
) {
  const store = new Map<string, Grant>(held === undefined ? [] : [["p-ana/crm", held]]);
  const puts: string[] = [];
  const refreshes: string[] = [];
  const registration = { stored: client, fails: false, storeFails: false, readFails: false };
  /** `other`: another worker has the refresh to itself. `held`: claims this one hasn't ended. */
  const claims: { other: boolean; held: number; waits: number; onWait?: () => void } = {
    other: false,
    held: 0,
    waits: 0,
  };
  const deps: FreshGrantDeps = {
    grants: {
      get: async (personId, source) => {
        if (registration.readFails) throw new Error("database down");
        return store.get(`${personId}/${source}`);
      },
      replace: async (personId, source, before, after) => {
        const key = `${personId}/${source}`;
        if (registration.storeFails) throw new Error("database down");
        if (store.get(key) !== before) return false;
        puts.push(`${key} ${after.accessToken}`);
        store.set(key, after);
        return true;
      },
      claimRefresh: async (personId, source, before) => {
        if (claims.other || store.get(`${personId}/${source}`) !== before) return undefined;
        claims.held += 1;
        return "claim-1";
      },
      releaseRefresh: async () => {
        claims.held -= 1;
      },
    },
    clients: {
      get: async (source, server) =>
        source === "crm" && server === url.href ? registration.stored : undefined,
      put: async (_source, _server, value) => {
        if (registration.fails) throw new Error("database down");
        registration.stored = value;
      },
    },
    servers: new Map([["crm", url]]),
    refresh: async (source, value, at) => {
      refreshes.push(value.refreshToken ?? "");
      return refresh(source, value, at);
    },
    now: at,
    wait: async () => {
      claims.waits += 1;
      claims.onWait?.();
    },
  };
  return { claims, store, puts, refreshes, registration, grants: freshGrants(deps) };
}

describe("freshGrants (NIC-1871)", () => {
  it("returns a grant that isn't about to expire as it is, refreshing nothing", async () => {
    const { grants, refreshes } = setup(grant("at-1", 30), async () => grant("at-2", 60));
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-1",
    });
    expect(refreshes).toEqual([]);
  });

  it("refreshes a grant about to expire with the source's client, and stores it", async () => {
    let usedClient: SourceClient | undefined;
    const { grants, puts, refreshes } = setup(grant("at-1", 0.5), async (source) => {
      usedClient = source;
      return grant("at-2", 60);
    });
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-2",
    });
    expect(usedClient).toBe(client);
    expect(refreshes).toEqual(["rt-at-1"]);
    expect(puts).toEqual(["p-ana/crm at-2"]);
  });

  it("shares one refresh between calls for the same grant at once", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { grants, refreshes } = setup(grant("at-1", -5), async () => {
      await gate;
      return grant("at-2", 60);
    });
    const both = Promise.all([
      grants.get("p-ana", "crm", "U-ana"),
      grants.get("p-ana", "crm", "U-ana"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [first, second] = await both;
    expect(first?.accessToken).toBe("at-2");
    expect(second?.accessToken).toBe("at-2");
    expect(refreshes).toEqual(["rt-at-1"]);
  });

  it("counts the person as not connected when the source refuses, deleting nothing", async () => {
    const { grants, store, puts } = setup(grant("at-1", -5), async () => {
      throw new SourceAuthError("refused");
    });
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(puts).toEqual([]);
    expect(store.get("p-ana/crm")?.accessToken).toBe("at-1");
  });

  it("marks a registration the source no longer knows, so the next connect registers again (NIC-2148)", async () => {
    const forgotten = setup(grant("at-1", -5), async () => {
      throw new SourceClientError();
    });
    await expect(forgotten.grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(forgotten.registration.stored).toEqual({ ...client, refused: true });

    const refused = setup(grant("at-1", -5), async () => {
      throw new SourceAuthError("refused");
    });
    await refused.grants.get("p-ana", "crm", "U-ana");
    expect(refused.registration.stored).toBe(client);

    const next = { ...client, client: { client_id: "c-2" } } as SourceClient;
    const replaced = setup(grant("at-1", -5), async () => {
      replaced.registration.stored = next;
      throw new SourceClientError();
    });
    await replaced.grants.get("p-ana", "crm", "U-ana");
    expect(replaced.registration.stored).toBe(next);
  });

  it("still counts the person as not connected when the mark can't be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const forgotten = setup(grant("at-1", -5), async () => {
      forgotten.registration.fails = true;
      throw new SourceClientError();
    });
    await expect(forgotten.grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(forgotten.registration.stored).toBe(client);
    warn.mockRestore();
  });

  it("uses the grant another worker refreshed meanwhile", async () => {
    const setupResult = setup(grant("at-1", -5), async () => {
      // The other worker's refresh lands first and spends this refresh token.
      setupResult.store.set("p-ana/crm", grant("at-other", 60));
      throw new SourceAuthError("refused");
    });
    await expect(setupResult.grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-other",
    });
    expect(setupResult.puts).toEqual([]);
  });

  it("doesn't take a grant that changed but is itself about to expire", async () => {
    const setupResult = setup(grant("at-1", -5), async () => {
      setupResult.store.set("p-ana/crm", grant("at-other", -1));
      throw new SourceAuthError("refused");
    });
    await expect(setupResult.grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
  });

  it("counts the person as not connected when the source has no client to refresh with", async () => {
    const { grants, store, refreshes } = setup(undefined, async () => grant("at-2", 60));
    // Billing isn't a configured server, so no client is stored for it.
    store.set("p-ana/billing", grant("at-1", -5));
    await expect(grants.get("p-ana", "billing", "U-ana")).resolves.toBeUndefined();
    expect(refreshes).toEqual([]);
  });

  it("passes a failure other than a refusal on", async () => {
    const { grants } = setup(grant("at-1", -5), async () => {
      throw new Error("database down");
    });
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
  });

  it("doesn't try a slow failed refresh of the same grant again for a while (NIC-2288)", async () => {
    let clock = 0;
    let took = SLOW_REFRESH_MS;
    const { grants, refreshes, store } = setup(
      grant("at-1", -5),
      async () => {
        clock += took;
        throw new Error("timed out");
      },
      () => new Date(now.getTime() + clock),
    );
    const read = () => expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("timed out");
    await read();
    clock += REFRESH_RETRY_MS - 1;
    await read();
    expect(refreshes).toHaveLength(1);
    // Connecting again gives a grant that is tried at once, even one about to expire.
    store.set("p-ana/crm", grant("at-2", 0.5));
    await read();
    expect(refreshes).toHaveLength(2);
    clock += REFRESH_RETRY_MS;
    // A quick failure isn't remembered.
    took = SLOW_REFRESH_MS - 1;
    await read();
    await read();
    expect(refreshes).toHaveLength(4);
  });

  it("remembers a slow failure also when the database fails right after it", async () => {
    let clock = 0;
    const { grants, refreshes, registration } = setup(
      grant("at-1", -5),
      async () => {
        clock += SLOW_REFRESH_MS;
        registration.readFails = true;
        throw new Error("timed out");
      },
      () => new Date(now.getTime() + clock),
    );
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    registration.readFails = false;
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("timed out");
    expect(refreshes).toHaveLength(1);
  });

  it("stores the new grant once the database is back, and never sends the refresh token twice (NIC-2600)", async () => {
    const { claims, grants, puts, refreshes, registration } = setup(grant("at-1", -5), async () => {
      registration.storeFails = true;
      return grant("at-2", 60);
    });
    claims.onWait = () => {
      if (claims.waits === 3) registration.storeFails = false;
    };
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-2",
    });
    expect(puts).toEqual(["p-ana/crm at-2"]);
    expect(refreshes).toEqual(["rt-at-1"]);
  });

  it("uses the new grant when only the answer to storing it was lost (NIC-2600)", async () => {
    const setupResult = setup(grant("at-1", -5), async () => {
      setupResult.registration.storeFails = true;
      // Its access tokens last a minute, so it already needs a refresh again.
      return grant("at-2", 1);
    });
    setupResult.claims.onWait = () => {
      setupResult.store.set("p-ana/crm", grant("at-2", 1));
      setupResult.registration.storeFails = false;
    };
    await expect(setupResult.grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-2",
    });
    expect(setupResult.puts).toEqual([]);
  });

  it("stops trying to store in time for its claim (NIC-2600)", async () => {
    let clock = 0;
    const { claims, grants, registration } = setup(
      grant("at-1", -5),
      async () => {
        clock += 10_000;
        return grant("at-2", 60);
      },
      () => new Date(now.getTime() + clock),
    );
    registration.storeFails = true;
    // Each wait, and the try after it, take 1.5 seconds: no try starts after the 12th.
    claims.onWait = () => (clock += 1_500);
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    expect(claims.waits).toBe(1);
    expect(clock).toBeLessThanOrEqual(12_000);
    expect(claims.held).toBe(0);
  });

  it("doesn't refresh again at once when storing the new grant failed slowly", async () => {
    let clock = 0;
    const { grants, refreshes, registration } = setup(
      grant("at-1", -5),
      async () => {
        clock += SLOW_REFRESH_MS;
        return grant("at-2", 60);
      },
      () => new Date(now.getTime() + clock),
    );
    registration.storeFails = true;
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    expect(refreshes).toHaveLength(1);
  });

  it("returns an unexpired grant with no refresh token as it is, and a missing one as missing", async () => {
    const held: Grant = { accessToken: "at-1", expiresAt: grant("x", 0.5).expiresAt };
    const { grants, refreshes } = setup(held, async () => grant("at-2", 60));
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toEqual(held);
    await expect(grants.get("p-ben", "crm", "U-ben")).resolves.toBeUndefined();
    expect(refreshes).toEqual([]);
  });

  it("keeps a grant deleted while the refresh ran deleted (a disconnect)", async () => {
    const setupResult = setup(grant("at-1", -5), async () => {
      setupResult.store.delete("p-ana/crm");
      return grant("at-2", 60);
    });
    await expect(setupResult.grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(setupResult.store.has("p-ana/crm")).toBe(false);
    expect(setupResult.puts).toEqual([]);
  });

  it("keeps the grant from connecting again while the refresh ran, and uses it", async () => {
    const setupResult = setup(grant("at-1", -5), async () => {
      setupResult.store.set("p-ana/crm", grant("at-reconnected", 60));
      return grant("at-2", 60);
    });
    await expect(setupResult.grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-reconnected",
    });
    expect(setupResult.store.get("p-ana/crm")?.accessToken).toBe("at-reconnected");
    expect(setupResult.puts).toEqual([]);
  });
});

/** Ana's grant with no refresh token, which expires in `minutes`, or never when that is unset. */
function lasting(token: string, minutes?: number): Grant {
  return {
    accessToken: token,
    ...(minutes === undefined
      ? {}
      : { expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString() }),
  };
}

describe("a grant with no refresh token (NIC-1879)", () => {
  const noRefresh = async (): Promise<Grant> => {
    throw new Error("nothing to refresh");
  };

  it("counts one whose access token has expired as not connected, keeping it", async () => {
    const held = lasting("at-1", -5);
    const { grants, store, puts, refreshes } = setup(held, noRefresh);
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(refreshes).toEqual([]);
    expect(puts).toEqual([]);
    expect(store.get("p-ana/crm")).toBe(held);
  });

  it("counts one expiring this instant, or with an expiry it can't read, as not connected", async () => {
    await expect(
      setup(lasting("at-1", 0), noRefresh).grants.get("p-ana", "crm", "U-ana"),
    ).resolves.toBe(undefined);
    const odd = { accessToken: "at-1", expiresAt: "soon" };
    await expect(
      setup(odd, noRefresh).grants.get("p-ana", "crm", "U-ana"),
    ).resolves.toBeUndefined();
  });

  it("uses one that hasn't expired, or has no expiry, as it is", async () => {
    await expect(
      setup(lasting("at-1", 0.5), noRefresh).grants.get("p-ana", "crm", "U-ana"),
    ).resolves.toMatchObject({ accessToken: "at-1" });
    await expect(
      setup(lasting("at-1"), noRefresh).grants.get("p-ana", "crm", "U-ana"),
    ).resolves.toMatchObject({ accessToken: "at-1" });
  });

  it("doesn't use an expired one stored while a refresh ran", async () => {
    const { grants, store } = setup(grant("at-1", 0.5), async () => {
      store.set("p-ana/crm", lasting("at-new", -1));
      throw new SourceAuthError("refused");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("tells the person to connect again, and offers them none of the source's tools", async () => {
    const { grants } = setup(lasting("at-1", -5), noRefresh);
    expect(await unconnectedSources(grants, ana, ["crm"])).toEqual(["crm"]);

    const connections: HttpConnectionOptions[] = [];
    const [crm] = personalSources([{ name: "crm", url }], grants, async (options) => {
      connections.push(options);
      throw new Error("nothing may reach the source");
    });
    await expect(crm?.listTools(ana)).rejects.toMatchObject({ name: "NotConnectedError" });
    await expect(crm?.call(ana, "find", {})).rejects.toMatchObject({ name: "NotConnectedError" });
    expect(connections).toEqual([]);
  });
});

it("never gives one account's refresh to another under the same person entry (NIC-2534)", async () => {
  let finish: (() => void) | undefined;
  const held = new Map([
    ["U-ana", grant("at-ana", 1)],
    ["U-ben", grant("at-ben", 1)],
  ]);
  const grants = freshGrants({
    grants: {
      get: async (_personId, _source, slackUserId) => held.get(slackUserId),
      replace: async () => true,
      claimRefresh: async () => "claim-1",
      releaseRefresh: async () => undefined,
    },
    clients: { get: async () => client, put: async () => undefined },
    servers: new Map([["crm", url]]),
    refresh: async (_client, old) => {
      // Ana's refresh is still going when Ben asks.
      if (old.accessToken === "at-ana") await new Promise<void>((done) => (finish = done));
      return grant(`${old.accessToken}-new`, 60);
    },
    now: () => now,
  });
  const first = grants.get("p-sales", "crm", "U-ana");
  await vi.waitFor(() => expect(finish).toBeDefined());
  await expect(grants.get("p-sales", "crm", "U-ben")).resolves.toMatchObject({
    accessToken: "at-ben-new",
  });
  finish?.();
  await expect(first).resolves.toMatchObject({ accessToken: "at-ana-new" });
});

describe("a refresh another worker has claimed (NIC-2356)", () => {
  /** Another worker has the refresh of Ana's grant, and each wait takes its time. */
  function claimed(refresh: FreshGrantDeps["refresh"]) {
    let clock = 0;
    const setUp = setup(grant("at-1", 0.5), refresh, () => new Date(now.getTime() + clock));
    setUp.claims.other = true;
    const onWait = (then: () => unknown) => {
      setUp.claims.onWait = () => {
        clock += REFRESH_POLL_MS;
        then();
      };
    };
    onWait(() => undefined);
    return { ...setUp, onWait, pass: (ms: number) => (clock += ms) };
  }

  it.each([grant("at-2", 60), grant("at-1", 60, "rt-2")])(
    "waits for the refreshed grant and sends nothing, also when it keeps its access token",
    async (refreshed) => {
      const { claims, grants, onWait, refreshes, store } = claimed(async () => grant("no", 60));
      onWait(() => {
        if (claims.waits === 3) store.set("p-ana/crm", refreshed);
      });
      await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toEqual(refreshed);
      expect(refreshes).toEqual([]);
    },
  );

  it("tries itself once the other worker's try has failed", async () => {
    const { claims, grants, onWait, refreshes } = claimed(async () => grant("at-2", 60));
    onWait(() => {
      claims.other = claims.waits < 8;
    });
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-2",
    });
    expect(refreshes).toEqual(["rt-at-1"]);
  });

  it("doesn't remember a quick failure after a long wait, its own or the database's", async () => {
    const { claims, grants, onWait, refreshes } = claimed(async () => {
      throw new Error("busy");
    });
    onWait(() => {
      if (claims.waits === 8) throw new Error("database down");
      claims.other = claims.waits < 16;
    });
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("busy");
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("busy");
    expect(refreshes).toHaveLength(2);
  });

  it("throws when the wait is over, and waits no more for a while, then tries", async () => {
    const { claims, grants, pass, refreshes } = claimed(async () => grant("at-2", 60));
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("still refreshing");
    const { waits } = claims;
    expect(waits * REFRESH_POLL_MS).toBe(REFRESH_WAIT_MS);
    await expect(grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("still refreshing");
    expect(claims.waits).toBe(waits);
    // The other worker crashed, so its claim has run out.
    pass(REFRESH_RETRY_MS);
    claims.other = false;
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toMatchObject({
      accessToken: "at-2",
    });
    expect(refreshes).toEqual(["rt-at-1"]);
  });

  it("counts as not connected when the grant is deleted meanwhile", async () => {
    const { grants, onWait, refreshes, store } = claimed(async () => grant("at-2", 60));
    onWait(() => store.delete("p-ana/crm"));
    await expect(grants.get("p-ana", "crm", "U-ana")).resolves.toBeUndefined();
    expect(refreshes).toEqual([]);
  });

  it("ends its claim when its own refresh fails or can't be stored", async () => {
    const failing = setup(grant("at-1", 0.5), async () => {
      throw new Error("busy");
    });
    await expect(failing.grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("busy");
    expect(failing.claims.held).toBe(0);
    const unstored = setup(grant("at-1", 0.5), async () => grant("at-2", 60));
    unstored.registration.storeFails = true;
    await expect(unstored.grants.get("p-ana", "crm", "U-ana")).rejects.toThrow("database down");
    expect(unstored.claims.held).toBe(0);
  });
});

describe("unconnectedSources (NIC-1871)", () => {
  it("names the sources this person has no usable grant for, in order", async () => {
    const reads: string[] = [];
    const lookup = {
      get: async (personId: string, source: string) => {
        reads.push(`${personId}/${source}`);
        return personId === "p-ana" && source === "crm" ? grant("at-1", 30) : undefined;
      },
    };
    expect(await unconnectedSources(lookup, ana, ["billing", "crm", "wiki"])).toEqual([
      "billing",
      "wiki",
    ]);
    expect(await unconnectedSources(lookup, ben, ["crm"])).toEqual(["crm"]);
    expect(await unconnectedSources(lookup, ana, [])).toEqual([]);
    expect(reads).toEqual(["p-ana/billing", "p-ana/crm", "p-ana/wiki", "p-ben/crm"]);
  });

  it("counts a grant the source refused to refresh as unconnected", async () => {
    const { grants } = setup(grant("at-1", -5), async () => {
      throw new SourceAuthError("refused");
    });
    expect(await unconnectedSources(grants, ana, ["crm"])).toEqual(["crm"]);
  });

  it("logs why a sign-in server couldn't refresh a grant (NIC-2643)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const lookup = { get: () => Promise.reject(new RefreshUnansweredError(503, undefined)) };
      await unconnectedSources(lookup, ana, ["crm"]);
      expect(warn).toHaveBeenCalledWith("coworker: couldn't read a grant to check it", {
        source: "crm",
        error: "RefreshUnansweredError",
        status: 503,
        code: undefined,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves out a source whose grant can't be read now, and checks the rest", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const lookup = {
        get: async (_personId: string, source: string) => {
          if (source === "crm") throw new Error("token endpoint said: secret-ish body");
          return undefined;
        },
      };
      expect(await unconnectedSources(lookup, ana, ["crm", "wiki"])).toEqual(["wiki"]);
      expect(warn).toHaveBeenCalledWith("coworker: couldn't read a grant to check it", {
        source: "crm",
        error: "Error",
      });
    } finally {
      warn.mockRestore();
    }
  });
});
