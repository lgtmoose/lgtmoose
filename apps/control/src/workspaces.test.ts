import { describe, expect, it } from "vitest";
import {
  NO_WORKSPACES,
  globRegex,
  packageJsonWorkspaces,
  pnpmWorkspaceGlobs,
  readWorkspaces,
  workspaceLayout,
} from "./workspaces.js";

describe("globRegex", () => {
  it("matches one segment with *, any number with **", () => {
    expect(globRegex("packages/*").test("packages/schemas")).toBe(true);
    expect(globRegex("packages/*").test("packages/a/b")).toBe(false);
    expect(globRegex("packages/**").test("packages/a/b")).toBe(true);
    // A trailing ** is at least one folder: never the parent itself (its package.json).
    expect(globRegex("packages/**").test("packages")).toBe(false);
    expect(globRegex("**/fixtures/**").test("apps/web/fixtures/x")).toBe(true);
    expect(globRegex("./apps/*/").test("apps/web")).toBe(true);
    expect(globRegex("apps/web-*").test("apps/web-admin")).toBe(true);
    expect(globRegex("apps/web.*").test("apps/webx")).toBe(false);
    // `?` is one character of a segment.
    expect(globRegex("apps/v?").test("apps/v2")).toBe(true);
    expect(globRegex("apps/v?").test("apps/v?")).toBe(true);
    expect(globRegex("apps/v?").test("apps/v")).toBe(false);
    expect(globRegex("apps/v?").test("apps/v/x")).toBe(false);
  });
});

describe("pnpmWorkspaceGlobs", () => {
  it("reads the packages list, quoted or not, and stops at the next key", () => {
    const text = [
      "# workspace",
      "packages:",
      "  - 'packages/*'",
      '  - "apps/*" # the apps',
      "  - '!**/test/**'",
      "",
      "catalog:",
      "  typescript: 7.0.2",
    ].join("\n");
    expect(pnpmWorkspaceGlobs(text)).toEqual(["packages/*", "apps/*", "!**/test/**"]);
  });

  it("reads items at the key's own indentation", () => {
    expect(pnpmWorkspaceGlobs("packages:\n- packages/*\n- 'apps/*'\nonlyBuilt: []\n")).toEqual([
      "packages/*",
      "apps/*",
    ]);
  });

  it("reads a flow list, and nothing when there's no packages key", () => {
    expect(pnpmWorkspaceGlobs("packages: ['a/*', \"b/*\"]\n")).toEqual(["a/*", "b/*"]);
    expect(pnpmWorkspaceGlobs("catalog:\n  x: 1\n")).toEqual([]);
  });
});

describe("packageJsonWorkspaces", () => {
  it("reads an array or a packages object, and nothing from bad JSON", () => {
    expect(packageJsonWorkspaces('{"workspaces":["packages/*"]}')).toEqual(["packages/*"]);
    expect(packageJsonWorkspaces('{"workspaces":{"packages":["libs/*"]}}')).toEqual(["libs/*"]);
    expect(packageJsonWorkspaces('{"name":"x"}')).toEqual([]);
    expect(packageJsonWorkspaces("{")).toEqual([]);
  });
});

describe("workspaceLayout", () => {
  const layout = workspaceLayout(
    ["packages/*", "packages/nested/*", "!packages/excluded"],
    [
      { dir: "packages/schemas", name: "@acme/schemas" },
      { dir: "packages/nested", name: "nested" },
      { dir: "packages/nested/inner", name: "inner" },
      { dir: "packages/excluded", name: "excluded" },
      { dir: "tools/script", name: "script" },
    ],
  );

  it("maps a package name, scoped or not, with or without a subpath, to its folder", () => {
    expect(layout.packageOf("@acme/schemas")).toBe("packages/schemas");
    expect(layout.packageOf("@acme/schemas/operations/day-part")).toBe("packages/schemas");
    expect(layout.packageOf("nested")).toBe("packages/nested");
    expect(layout.packageOf("zod")).toBeUndefined();
  });

  it("doesn't take the folder a trailing ** is under as a package", () => {
    const deep = workspaceLayout(
      ["packages/**"],
      [
        { dir: "packages", name: "packages-root" },
        { dir: "packages/a", name: "a" },
      ],
    );
    expect(deep.packageOf("packages-root")).toBeUndefined();
    expect(deep.packageOf("a")).toBe("packages/a");
  });

  it("leaves out excluded folders and those no glob names", () => {
    expect(layout.packageOf("excluded")).toBeUndefined();
    expect(layout.packageOf("script")).toBeUndefined();
  });

  it("puts a file only in a named package", () => {
    const unnamed = workspaceLayout(
      ["packages/*", "packages/*/*"],
      [
        { dir: "packages/a", name: "a" },
        { dir: "packages/a/fixture", name: undefined },
      ],
    );
    expect(unnamed.dirOf("packages/a/fixture/x.ts")).toBe("packages/a");
  });

  it("puts a file in its deepest package", () => {
    expect(layout.dirOf("packages/nested/inner/src/a.ts")).toBe("packages/nested/inner");
    expect(layout.dirOf("packages/nested/src/a.ts")).toBe("packages/nested");
    expect(layout.dirOf("README.md")).toBeUndefined();
  });
});

describe("readWorkspaces", () => {
  it("is no workspaces when the layout can't be read", async () => {
    const repo = {
      git: async () => {
        throw new Error("no such path");
      },
      readBlobs: async () => new Map(),
    };
    expect(await readWorkspaces(repo, "h".repeat(40))).toBe(NO_WORKSPACES);
  });

  it("falls back to package.json workspaces when pnpm-workspace.yaml has no packages key", async () => {
    const files: Record<string, string> = {
      "pnpm-workspace.yaml": "onlyBuiltDependencies:\n  - esbuild\n",
      "package.json": '{"workspaces":["libs/*"]}',
    };
    const repo = {
      git: async (args: string[]) => {
        if (args[0] === "ls-tree") return `100644 blob ${"1".repeat(40)}\tlibs/a/package.json`;
        const text = files[(args[1] ?? "").split(":").slice(1).join(":")];
        if (text === undefined) throw new Error("missing");
        return text;
      },
      readBlobs: async (shas: string[]) =>
        new Map(shas.map((sha) => [sha, Buffer.from('{"name":"a"}')])),
    };
    expect((await readWorkspaces(repo, "h".repeat(40))).packageOf("a")).toBe("libs/a");
  });

  it("falls back to package.json workspaces, and skips node_modules", async () => {
    const files: Record<string, string> = {
      "package.json": '{"workspaces":["packages/*"]}',
    };
    const listing = [
      `100644 blob ${"1".repeat(40)}\tpackages/a/package.json`,
      `100644 blob ${"2".repeat(40)}\tpackages/a/node_modules/x/package.json`,
    ].join("\0");
    const repo = {
      git: async (args: string[]) => {
        if (args[0] === "ls-tree") return listing;
        const path = (args[1] ?? "").split(":").slice(1).join(":");
        const text = files[path];
        if (text === undefined) throw new Error("missing");
        return text;
      },
      readBlobs: async (shas: string[]) =>
        new Map(
          shas.map((sha) => [
            sha,
            Buffer.from(sha.startsWith("1") ? '{"name":"a"}' : '{"name":"x"}'),
          ]),
        ),
    };
    const layout = await readWorkspaces(repo, "h".repeat(40));
    expect(layout.packageOf("a")).toBe("packages/a");
    expect(layout.packageOf("x")).toBeUndefined();
  });
});
