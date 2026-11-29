import type { FileDiff } from "@lgtmoose/git";
import { describe, expect, it } from "vitest";
import { SCRIPT_OUTPUT, skipClassifier } from "./classify.js";
import { parseGitattributes } from "./gitattributes.js";
import { scriptOutputMatcher, scriptOutputs } from "./script-outputs.js";

function diff(path: string): FileDiff {
  return {
    path,
    status: "modified",
    oldBlob: "a".repeat(40),
    newBlob: "b".repeat(40),
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: [],
  };
}

/** partake-app's `packages/api-types/package.json` scripts (partake-app#282). */
const API_TYPES = {
  codegen: "openapi-typescript ./openapi.json -o ./src/generated.d.ts",
  "codegen:fetch":
    "curl -fsSL ${API_URL:-http://localhost:3000}/v2/openapi.json -o ./openapi.json && npm run codegen",
};

describe("scriptOutputs (NIC-1201)", () => {
  it("takes the output of every command in a script, as repository paths", () => {
    expect(scriptOutputs("packages/api-types", API_TYPES)).toEqual({
      files: ["packages/api-types/src/generated.d.ts", "packages/api-types/openapi.json"],
      dirs: [],
    });
  });

  it("reads --output=, --outfile, --out-file and --outdir, across ; and |", () => {
    expect(
      scriptOutputs("pkg", {
        a: "gen --output=out/a.ts; gen2 --outfile 'b.js' | tee x",
        b: "esbuild src/index.ts --out-file=c.js && tsc --outDir types",
      }),
    ).toEqual({ files: ["pkg/out/a.ts", "pkg/b.js", "pkg/c.js"], dirs: ["pkg/types"] });
  });

  it("never takes the package itself, or a folder holding its sources, as all output", () => {
    expect(
      scriptOutputs(
        "pkg",
        {
          root: "tsc --outDir .",
          parent: "tsc --outDir ./",
          sources: "babel lib --out-dir src",
          aroundSrc: "gen --outdir ./src/..",
          entry: "gen --outdir lib",
          fine: "tsc --outDir dist",
        },
        ["pkg/lib/index.ts"],
      ),
    ).toEqual({ files: [], dirs: ["pkg/dist"] });
    const matcher = scriptOutputMatcher([{ dir: "pkg", scripts: { build: "tsc --outDir ." } }]);
    expect(matcher("pkg/src/index.ts")).toBe(false);
  });

  it("counts -o only for programs where it means the output file", () => {
    expect(
      scriptOutputs("pkg", {
        jest: "jest -o src/a.test.ts",
        grep: "grep -o 'x' src/index.ts",
        sort: "sort -o src/list.txt src/list.txt",
        inPlace: "curl -o data.json data.json",
        protoc: "npx protoc api.proto -o gen/api.pb",
        env: "API=1 pnpm exec openapi-typescript spec.json -o types.d.ts",
      }),
    ).toEqual({ files: ["pkg/gen/api.pb", "pkg/types.d.ts"], dirs: [] });
  });

  it("ignores values that aren't a path inside the package", () => {
    expect(
      scriptOutputs("pkg", {
        zip: "zip -o ../dist.zip .",
        grep: "grep -o TODO src",
        variable: "gen -o $OUT/a.ts",
        absolute: "gen -o /tmp/a.ts",
        url: "upload -o https://example.com/a.json",
        escape: "gen -o ../other/src/index.ts",
        glob: "gen --outdir 'dist/*'",
        missing: "gen -o",
        flag: "gen -o --verbose",
      }),
    ).toEqual({ files: [], dirs: [] });
  });
});

describe("skipClassifier with script outputs (NIC-1201)", () => {
  const scriptOutput = scriptOutputMatcher([
    { dir: "packages/api-types", scripts: API_TYPES },
    { dir: "packages/tools", scripts: { bad: "gen -o ../schemas/src/day-part.ts", z: "zip -o" } },
    { dir: ".", scripts: { docs: "typedoc --out-dir site" } },
  ]);
  const skip = skipClassifier([], { scriptOutput });

  it("skips what a package script writes, the codegen input it fetches included", () => {
    const generated = { reason: "generated", glob: SCRIPT_OUTPUT };
    expect(skip(diff("packages/api-types/src/generated.d.ts"))).toEqual(generated);
    expect(skip(diff("packages/api-types/openapi.json"))).toEqual(generated);
    expect(skip(diff("site/index.html"))).toEqual(generated);
  });

  it("doesn't skip a source file a script would write outside its package", () => {
    expect(skip(diff("packages/schemas/src/day-part.ts"))).toBeUndefined();
    expect(skip(diff("packages/tools/src/index.ts"))).toBeUndefined();
  });

  it("lets .gitattributes say a script output isn't generated", () => {
    const kept = skipClassifier([], {
      scriptOutput,
      generatedAttribute: parseGitattributes("openapi.json -linguist-generated\n"),
    });
    expect(kept(diff("packages/api-types/openapi.json"))).toBeUndefined();
  });
});
