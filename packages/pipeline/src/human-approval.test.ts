import { parseRepoConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { humanApprovalMatch } from "./human-approval.js";
import type { PreparedReview, PrFile } from "./pipeline.js";

function file(path: string, rest: Partial<PrFile> = {}): PrFile {
  return { path, status: "modified", submodule: false, ...rest };
}

function prepared(
  rule: { paths?: string[]; over_lines?: number } | undefined,
  rest: { prFiles?: PrFile[]; changedLines?: number } = {},
): Parameters<typeof humanApprovalMatch>[0] {
  return {
    config: parseRepoConfig(rule === undefined ? {} : { gate: { human_approval: rule } }),
    pr: rest.changedLines === undefined ? {} : { changedLines: rest.changedLines },
    // What an incremental run read: not the whole PR, so it never stands in for `prFiles`.
    kind: "incremental",
    files: [] as PreparedReview["files"],
    ...(rest.prFiles === undefined ? {} : { prFiles: rest.prFiles }),
  };
}

describe("humanApprovalMatch (NIC-1983)", () => {
  it("matches nothing when it's unset, whatever isn't known", () => {
    expect(humanApprovalMatch(prepared(undefined))).toBeUndefined();
    expect(humanApprovalMatch(prepared({}))).toBeUndefined();
    expect(humanApprovalMatch(prepared({ paths: [] }))).toBeUndefined();
  });

  it("matches any file the PR changes: skipped, deleted, hidden, and either name of a rename", () => {
    const prFiles = [
      file("infra/pnpm-lock.yaml"),
      file("infra/gone.ts", { status: "deleted" }),
      file("infra/.env.example", { status: "added" }),
      file("src/moved.ts", { status: "renamed", oldPath: "infra/moved.ts" }),
      file("infra/in.ts", { status: "renamed", oldPath: "src/in.ts" }),
      file("src/infra/other.ts"),
    ];
    expect(humanApprovalMatch(prepared({ paths: ["docs/**", "infra/**"] }, { prFiles }))).toEqual({
      paths: [
        "infra/pnpm-lock.yaml",
        "infra/gone.ts",
        "infra/.env.example",
        "infra/moved.ts",
        "infra/in.ts",
      ],
    });
    expect(humanApprovalMatch(prepared({ paths: ["docs/**"] }, { prFiles }))).toBeUndefined();
  });

  it("matches a size over the limit, not at it", () => {
    const at = (changedLines: number) =>
      humanApprovalMatch(prepared({ over_lines: 300 }, { prFiles: [], changedLines }));
    expect(at(300)).toBeUndefined();
    expect(at(301)).toEqual({ paths: [], lines: { over: 300 } });
  });

  it("matches when the file list or the size it needs isn't known", () => {
    expect(humanApprovalMatch(prepared({ paths: ["infra/**"] }))).toEqual({
      paths: [],
      pathsUnknown: true,
    });
    expect(humanApprovalMatch(prepared({ over_lines: 300 }, { prFiles: [] }))).toEqual({
      paths: [],
      lines: { over: 300, unknown: true },
    });
    // Neither is needed by the other's key.
    expect(
      humanApprovalMatch(prepared({ paths: ["infra/**"] }, { prFiles: [file("a.ts")] })),
    ).toBeUndefined();
    expect(humanApprovalMatch(prepared({ over_lines: 300 }, { changedLines: 1 }))).toBeUndefined();
  });
});
