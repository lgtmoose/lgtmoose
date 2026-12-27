import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPOSE_RUNNER_UID,
  secretsDirPersonStore,
  type PersonAccountStore,
} from "@lgtmoose/person-credentials";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAuth, type AuthDeps } from "./auth.js";

/** Several accounts for one personal provider with `--mine` (NIC-2618), on a real store. */

const token = (n: string) => `sk-ant-oat01-PERSONAL-SECRET-abcdefghij-${n}`;
const PERSONAL = { credentials: "personal" };
const CLAUDE = { id: "claude", harness: "claude-code", auth: "oauth-token", ...PERSONAL };
const CODEX = { id: "codex", harness: "codex", auth: "api-key", ...PERSONAL };
const ME = 583231;

let dir: string;
let store: PersonAccountStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-cli-accounts-"));
  store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Runs one command, answering its prompts, and keeps all it said. */
async function run(
  argv: string[],
  options: {
    paste?: string;
    confirm?: boolean;
    providers?: Record<string, unknown>[];
    store?: PersonAccountStore;
  } = {},
) {
  const out: string[] = [];
  const asked: string[] = [];
  let pastes = 0;
  const config = () => ({
    region: "eu-west-2",
    allowedOrgs: ["acme"],
    providers: options.providers ?? [CLAUDE],
  });
  const unused = () => {
    throw new Error("unused");
  };
  const deps: AuthDeps = {
    configPath: "/repo/lgtmoose.config.ts",
    compose: { path: "/repo/deploy/compose/lgtmoose.config.json", readJson: async () => config() },
    files: { exists: async () => true, loadConfig: async () => config() },
    prompter: {
      password: async () => {
        pastes += 1;
        return options.paste ?? token("x");
      },
      confirm: async ({ message }) => {
        asked.push(message);
        return options.confirm ?? true;
      },
    },
    credentials: unused,
    bedrock: unused,
    run: async () => 0,
    trapSignals: () => () => {},
    out: (text) => out.push(text),
    readKeyFile: async () => "",
    personCredentials: () => options.store ?? store,
    whoAmI: async () => ({ id: ME, login: "dev" }),
  };
  const result = await runAuth(argv, async () => deps);
  return { ...result, asked, pastes, said: out.join("") };
}

const add = (name: string) =>
  run(["claude", "--mine", "--paste", "--account", name], { paste: token(name) });
const accounts = async (id = "claude") =>
  (await store.list(ME, id)).map((one) => `${one.account}:${one.name ?? ""}`);

describe("auth <method> --mine --account", () => {
  it("adds another account, saying what's there, that it goes last, and that it must be theirs", async () => {
    await run(["claude", "--mine", "--paste"]);
    const result = await add("work");
    expect(result.stderr).toBe("");
    expect(result.said).toContain(
      "You have 1 account for claude: Account 1.\n" +
        'This adds another, "work". Reviews use your accounts in order, moving on to the next when one reaches its limit; a new one goes last.\n' +
        "Every account you store must be your own: never someone else's, or one you share.\n",
    );
    expect(result.said).toContain("auth remove --mine --id claude --account work");
    expect(result.asked).toEqual([
      'This account is your own. Your plan\'s terms allow this use. Add "work"?',
    ]);
    expect(result.stdout).toBe(
      'Stored your claude token ("work") in lgtmoose/person/583231/claude/2 (eu-west-2).\n' +
        "Reviews of the pull requests you open use your accounts in order, moving on to the next when one reaches its limit. See the order with pnpm lgtmoose auth list --mine.\n" +
        "Remove it with pnpm lgtmoose auth remove --mine --id claude --account work.\n",
    );
    expect(await accounts()).toEqual(["1:", "2:work"]);
  });

  it("replaces the account with that name, whatever its case, and says so first", async () => {
    await add("Work");
    await add("home");
    const result = await run(["claude", "--mine", "--paste", "--account", "work"]);
    expect(result.said).toContain('This replaces the credential of "Work".\n');
    expect(result.asked[0]).toContain('Replace "Work"?');
    expect(result.stdout).toContain('Replaced your claude token ("Work")');
    expect(await accounts()).toEqual(["1:Work", "2:home"]);
  });

  it("still stores the first account without --account, and says how to add instead", async () => {
    const first = await run(["claude", "--mine", "--paste"]);
    expect(first.said).not.toContain("account for");
    expect(first.asked).toEqual(["Your plan's terms allow this use. Store your token?"]);
    const again = await run(["claude", "--mine", "--paste"]);
    expect(again.said).toContain(
      "This replaces the credential you have stored for claude. To keep it and add another account, use --account <name>.\n",
    );
    await add("work");
    const several = await run(["claude", "--mine", "--paste"]);
    expect(several.asked[0]).toContain("Replace Account 1?");
    expect(several.stdout).toContain("--account 'Account 1'");
    expect(await accounts()).toEqual(["1:", "2:work"]);
    // With another stored and the first removed, it adds one, last in the order.
    await run(["remove", "--mine", "--id", "claude", "--account", "account 1", "--yes"]);
    const back = await run(["claude", "--mine", "--paste"]);
    expect(back.said).toContain(
      'You have 1 account for claude: "work".\nThis adds another, without a name.',
    );
    expect(await accounts()).toEqual(["2:work", "1:"]);
  });

  it("asks for nothing when it can't store: a key as a name, a sixth, or declined", async () => {
    const key = "sk-ant-api03-ABCDEF";
    const refused = await run(["claude", "--mine", "--paste", "--account", key]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("looks like a key");
    expect(refused.stderr + refused.said).not.toContain(key);
    for (const name of ["a", "b", "c", "d", "e"]) await add(name);
    const sixth = await add("f");
    expect(sixth.exitCode).toBe(1);
    expect(sixth.stderr).toContain(
      "You have 5 accounts stored for this provider: the most it takes is 5. You can replace an account you have at any time.\n" +
        'Yours for claude: "a", "b", "c", "d", "e". Replace one with --account <its name>. Nothing stored.',
    );
    expect(refused.pastes + sixth.pastes).toBe(0);
    const declined = await run(["claude", "--mine", "--account", "a"], { confirm: false });
    expect(declined.stderr).toContain("Nothing stored.");
    expect(await accounts()).toHaveLength(5);
  });

  it("stores an API key as another account of a second provider, apart from the first's", async () => {
    await add("work");
    const providers = [CLAUDE, CODEX];
    const result = await run(
      ["api-key", "--provider", "openai", "--mine", "--account", "my own", "--accept-vendor-terms"],
      { providers, paste: "sk-proj-abcdef" },
    );
    expect(result.stdout).toContain('Stored your codex credential ("my own")');
    expect(result.stdout).toContain("--account 'my own'");
    expect(result.asked).toEqual([]);
    // Said with no question to answer, too.
    expect(result.said).toContain("must be your own");
    expect(await accounts("codex")).toEqual(["1:my own"]);
    expect(await accounts()).toEqual(["1:work"]);
  });
});

describe("removed accounts on AWS, which hold their numbers for 7 days", () => {
  it("counts them, says when there's room, and still replaces", async () => {
    for (const name of ["a", "b", "c"]) await add(name);
    const holding: PersonAccountStore = {
      ...store,
      overview: async (userId, providerId) => ({
        accounts: await store.list(userId, providerId),
        removed: [
          { account: 4, freeAt: new Date("2027-01-03T10:00:00Z") },
          { account: 5, freeAt: new Date("2027-01-02T09:30:00Z") },
        ],
      }),
    };
    const paste = ["claude", "--mine", "--paste", "--account"];
    const refused = await run([...paste, "d"], { store: holding });
    expect(refused.exitCode).toBe(1);
    expect(refused.pastes).toBe(0);
    expect(refused.stderr).toContain(
      "You have 3 accounts stored for this provider, and 2 you removed still count until deleted: the most it takes is 5. The first is free again on 2027-01-02 09:30 UTC, or soon after. You can replace an account you have at any time.",
    );
    expect((await run([...paste, "b"], { store: holding })).exitCode).toBe(0);
  });

  it("says so when one is removed", async () => {
    await add("a");
    await add("b");
    const result = await run(["remove", "--mine", "--account", "b", "--yes"]);
    expect(result.stdout).toContain(
      "Until it's deleted, it still counts toward the 5 accounts a provider takes.",
    );
    // The last one's secret is taken back by a new one instead.
    const last = await run(["remove", "--mine", "--yes"]);
    expect(last.stdout).toContain("If you store a new credential before then");
  });
});

describe("an account that changes while the command runs", () => {
  it("isn't stored anew when it was one of several, and is when it was the only one", async () => {
    await run(["claude", "--mine", "--paste"]);
    await add("work");
    const during = (account: number): PersonAccountStore => ({
      ...store,
      store: async (...args) => {
        await store.remove(ME, "claude", { account });
        return store.store(...args);
      },
    });
    const several = await run(["claude", "--mine", "--paste", "--account", "work"], {
      store: during(2),
    });
    expect(several.exitCode).toBe(1);
    expect(several.stderr).toContain("That account isn't stored any more. Nothing changed.");
    expect(await accounts()).toEqual(["1:"]);
    const only = await run(["claude", "--mine", "--paste"], { store: during(1) });
    expect(only.exitCode).toBe(0);
    expect(await accounts()).toEqual(["1:"]);
  });

  it("removes a lone account that isn't the first, saying it counts until it's deleted", async () => {
    const credential = {
      providerId: "claude",
      harness: "claude-code",
      auth: "oauth-token",
    } as const;
    await store.store(ME, "dev", credential, token("x"), { account: 2 });
    const removed = await run(["remove", "--mine", "--id", "claude", "--yes"]);
    expect(removed.stdout).toContain("lgtmoose/person/583231/claude/2, with every version");
    expect(removed.stdout).toContain("claude credential (Account 2)");
    expect(removed.stdout).toContain("Until it's deleted, it still counts toward the 5 accounts");
    expect(removed.stdout).not.toContain("the secret is kept");
  });
});

describe("auth list --mine with several accounts", () => {
  it("lists them in the order reviews use them", async () => {
    await run(["claude", "--mine", "--paste"]);
    await add("work");
    await store.reorder(ME, "claude", [2, 1]);
    const today = new Date().toISOString().slice(0, 10);
    expect((await run(["list", "--mine"])).stdout).toBe(
      "Your credentials (GitHub user dev, 583231):\n" +
        "  claude  2 accounts, used in this order:\n" +
        `    1. work (Account 2): claude-code/oauth-token, stored ${today}\n` +
        `    2. Account 1: claude-code/oauth-token, stored ${today}\n`,
    );
  });
});

describe("auth order and auth rename", () => {
  beforeEach(async () => {
    for (const name of ["a", "b", "c"]) await add(name);
  });

  it("sets the order, and refuses one that isn't every account once", async () => {
    const result = await run(["order", "--mine", "--id", "claude", "C", "a", "Account 2"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      "Reviews of the pull requests you open use your claude accounts in this order from now on:\n  1. c\n  2. a\n  3. b\n",
    );
    for (const [names, why] of [
      [["a", "b"], 'Name every account: "c" is missing. Nothing changed.'],
      [["a", "b", "b", "c"], "Name each account once. Nothing changed."],
      [["a", "b", "z"], 'You have no account with that name for claude. Yours: "c", "a", "b".'],
    ] as const) {
      const refused = await run(["order", "--mine", ...names]);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(why);
    }
    expect(await accounts()).toEqual(["3:c", "1:a", "2:b"]);
  });

  it("says what the order is when only part of it was written", async () => {
    const failing: PersonAccountStore = {
      ...store,
      reorder: async (userId, providerId) => ({
        accounts: await store.list(userId, providerId),
        failed: new Error("Rate exceeded"),
      }),
    };
    const result = await run(["order", "--mine", "c", "b", "a"], { store: failing });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(
      "Your claude accounts are now in this order:\n  1. a\n  2. b\n  3. c\n",
    );
    expect(result.stderr).toBe(
      "The order was only partly changed: Rate exceeded\nRun the same command again to finish it.\n",
    );
  });

  it("renames one, and refuses a name in use", async () => {
    const result = await run(["rename", "--mine", "--account", "b", "--name", "Büro"]);
    expect(result.stdout).toBe('Your claude account "b" is now called "Büro".\n');
    const taken = await run(["rename", "--mine", "--account", "a", "--name", "C"]);
    expect(taken.stderr).toContain("already have an account with that name");
    expect(await accounts()).toEqual(["1:a", "2:Büro", "3:c"]);
  });

  it("needs --id with several personal providers", async () => {
    const result = await run(["order", "--mine", "a", "b", "c"], { providers: [CLAUDE, CODEX] });
    expect(result.stderr).toContain(
      "several personal providers: claude, codex. Pick one with --id",
    );
  });
});

describe("auth remove --mine with several accounts", () => {
  beforeEach(async () => {
    await run(["claude", "--mine", "--paste"]);
    await add("work");
  });

  it("removes nothing until it's told which", async () => {
    for (const argv of [["--id", "claude"], []]) {
      const result = await run(["remove", "--mine", "--yes", ...argv]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        'You have 2 accounts for claude: Account 1, "work".\nNothing removed. Say which with ',
      );
      expect(result.stderr).toContain("--account <name>, or remove every one with --all.");
      expect(result.stdout).toBe("");
    }
    // Nor another provider's one credential, with no --id.
    await store.store(ME, "dev", { ...CODEX, providerId: "codex" } as never, "sk-proj-abcdef");
    const every = await run(["remove", "--mine", "--yes"], { providers: [CODEX, CLAUDE] });
    expect(every.exitCode).toBe(1);
    expect(await accounts("codex")).toEqual(["1:"]);
    expect(await accounts()).toEqual(["1:", "2:work"]);
  });

  it("removes the one named, then the last as before", async () => {
    const result = await run(["remove", "--mine", "--id", "claude", "--account", "WORK"]);
    expect(result.asked).toEqual([
      'Delete your claude credential ("work") (lgtmoose/person/583231/claude/2, GitHub user dev)?',
    ]);
    expect(result.stdout).toContain('LGTMoose no longer uses your claude credential ("work")');
    expect(await accounts()).toEqual(["1:"]);
    const wrong = await run(["remove", "--mine", "--account", "work", "--yes"]);
    expect(wrong.stderr).toContain(
      "You have no account with that name for claude. Yours: Account 1. Nothing removed.",
    );
    expect((await run(["remove", "--mine", "--id", "claude", "--yes"])).exitCode).toBe(0);
    expect(await accounts()).toEqual([]);
  });

  it("removes every one with --all, going on past one that fails", async () => {
    const failing: PersonAccountStore = {
      ...store,
      remove: async (userId, providerId, options) => {
        if (options?.account === 1) throw new Error("Rate exceeded");
        return store.remove(userId, providerId, options);
      },
    };
    const partly = await run(["remove", "--mine", "--id", "claude", "--all", "--yes"], {
      store: failing,
    });
    expect(partly.exitCode).toBe(1);
    expect(partly.stderr).toContain("lgtmoose/person/583231/claude wasn't removed: Rate exceeded");
    expect(partly.stderr).toContain("auth remove --mine --id claude --all again to retry");
    expect(await accounts()).toEqual(["1:"]);
    await add("work");
    const all = await run(["remove", "--mine", "--all", "--yes", "--secrets-dir", dir]);
    expect(all.stdout).toContain('Deleted your claude credential ("work") from the secrets');
    expect(await readdir(dir)).toEqual([]);
  });

  it("names an unscheduled one by its number, which still removes it once it's not listed", async () => {
    const unscheduled: PersonAccountStore = {
      ...store,
      remove: async (...args) => {
        await store.remove(...args);
        return { status: "removed", scheduled: false };
      },
    };
    const first = await run(["remove", "--mine", "--account", "work", "--yes"], {
      store: unscheduled,
    });
    expect(first.stdout).toContain(
      "run pnpm lgtmoose auth remove --mine --id claude --account 'Account 2' again",
    );
    const removed: unknown[] = [];
    const again = await run(
      ["remove", "--mine", "--id", "claude", "--account", "Account 2", "-y"],
      {
        store: {
          ...store,
          remove: async (_userId, _id, options) => {
            removed.push(options?.account);
            return { status: "already-removed" };
          },
        },
      },
    );
    expect(again.exitCode).toBe(0);
    expect(removed).toEqual([2]);
  });
});

describe("accounts for a provider the config no longer has", () => {
  it("are still listed, renamed and removed with --id", async () => {
    await add("work");
    await add("home");
    const gone = { providers: [CODEX] };
    const listed = await run(["list", "--mine", "--id", "claude"], gone);
    expect(listed.stdout).toContain("1. work (Account 1): oauth-token");
    expect(listed.stdout).toContain(
      'lgtmoose.config.ts has no personal provider "claude", so nothing uses these.',
    );
    const rename = ["rename", "--mine", "--id", "claude", "--account", "home", "--name", "h"];
    expect((await run(rename, gone)).exitCode).toBe(0);
    const which = await run(["remove", "--mine", "--id", "claude", "--yes"], gone);
    expect(which.stderr).toContain('You have 2 accounts for claude: "work", "h".');
    const all = await run(["remove", "--mine", "--id", "claude", "--all", "--yes"], gone);
    expect(all.exitCode).toBe(0);
    for (const argv of [["list"], ["remove", "--yes"], ["order", "work"]]) {
      const none = await run([argv[0]!, "--mine", "--id", "claude", ...argv.slice(1)], gone);
      expect(none.exitCode).toBe(1);
      expect(none.stderr).toContain("and you have nothing stored for it");
    }
  });
});

it("refuses the new flags where they mean nothing", async () => {
  for (const [argv, why] of [
    [["claude", "--account", "work"], "--account goes with --mine"],
    [["remove", "claude", "--all"], "--all goes with --mine"],
    [["remove", "--mine", "--all", "--account", "x"], "Pick one"],
    [["order", "a", "b"], "add --mine"],
    [["order", "--mine"], "needs your accounts' names"],
    [["rename", "--mine", "--account", "a"], "needs --account <name> and --name"],
    [["list", "--id", "claude"], "--id only with --mine"],
    [["claude", "--mine", "--all"], "doesn't take --all"],
    [["bedrock", "--account", "x"], "doesn't take --account"],
  ] as const) {
    const result = await run([...argv]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(why);
  }
});
