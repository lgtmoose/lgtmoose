import type { FileDiff } from "@lgtmoose/git";
import { describe, expect, it } from "vitest";
import { SCRIPT_OUTPUT, skipClassifier } from "./classify.js";
import { parseGitattributes } from "./gitattributes.js";
import { programOf, scriptOutputMatcher, scriptOutputs } from "./script-outputs.js";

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

/** A private repository's `packages/api-types/package.json` scripts (NIC-1201). */
const API_TYPES = {
  codegen: "openapi-typescript ./openapi.json -o ./src/generated.d.ts",
  "codegen:fetch":
    "curl -fsSL ${API_URL:-http://localhost:3000}/v2/openapi.json -o ./openapi.json && npm run codegen",
};

describe("scriptOutputs (NIC-1201)", () => {
  it("takes the output file of every command in a script, as repository paths", () => {
    expect(scriptOutputs("packages/api-types", API_TYPES)).toEqual([
      "packages/api-types/src/generated.d.ts",
      "packages/api-types/openapi.json",
    ]);
  });

  it("reads --output=, --outfile and --out-file, across ; and |", () => {
    expect(
      scriptOutputs("pkg", {
        a: "gen --output=out/a.ts; gen2 --outfile 'b.js' | tee x",
        b: "esbuild src/index.ts --out-file=c.js",
      }),
    ).toEqual(["pkg/out/a.ts", "pkg/b.js", "pkg/c.js"]);
  });

  it("never takes a folder: directory outputs need skip: or linguist-generated", () => {
    expect(
      scriptOutputs("pkg", {
        tsc: "tsc --outDir dist",
        babel: "babel src --out-dir lib",
        esbuild: "esbuild src/index.ts --outdir=public",
        generator: "openapi-generator-cli generate -i spec.yaml -o generated/",
        flatc: "flatc -o out schema.fbs",
      }),
    ).toEqual([]);
    const matcher = scriptOutputMatcher([{ dir: "pkg", scripts: { b: "vite build --outDir ." } }]);
    expect(matcher("pkg/public/index.html")).toBe(false);
  });

  it("counts -o only for programs where it names the output file", () => {
    expect(
      scriptOutputs("pkg", {
        jest: "jest -o src/a.test.ts",
        grep: "grep -o 'x' src/index.ts",
        sort: "sort -o src/list.txt src/list.txt",
        inPlace: "curl -o data.json data.json",
        protoc: "npx protoc api.proto -o gen/api.pb",
        env: "API=1 pnpm exec openapi-typescript spec.json -o types.d.ts",
        versioned: "npx openapi-typescript@7 spec.json -o v7.d.ts",
        crossEnv: "cross-env FOO=1 openapi-typescript spec.json -o cross.d.ts",
        dotenv: "dotenv -e .env -- curl https://x.test/a.json -o fetched.json",
      }),
    ).toEqual([
      "pkg/gen/api.pb",
      "pkg/types.d.ts",
      "pkg/v7.d.ts",
      "pkg/cross.d.ts",
      "pkg/fetched.json",
    ]);
  });

  it("ignores values that aren't a file inside the package", () => {
    expect(
      scriptOutputs("pkg", {
        zip: "zip -o ../dist.zip .",
        grep: "grep -o TODO src",
        variable: "curl -o $OUT/a.ts https://x.test",
        absolute: "curl -o /tmp/a.ts https://x.test",
        url: "curl -o https://example.com/a.json",
        escape: "curl -o ../other/src/index.ts https://x.test",
        bare: "curl -o output https://x.test",
        missing: "curl -o",
        flag: "curl -o --verbose",
      }),
    ).toEqual([]);
  });
});

describe("programOf (NIC-1201)", () => {
  it("finds the program past runners, env wrappers and versions", () => {
    expect(programOf(["npx", "openapi-typescript@7", "a.json"])).toBe("openapi-typescript");
    expect(programOf(["npx", "@acme/codegen@1.2.0", "x"])).toBe("codegen");
    expect(programOf(["cross-env", "FOO=1", "curl", "-o", "x.json"])).toBe("curl");
    expect(programOf(["env", "-i", "A=1", "wget", "x"])).toBe("wget");
    expect(programOf(["./node_modules/.bin/quicktype"])).toBe("quicktype");
    // Runner flags that take a value, by runner.
    for (const flag of ["--filter", "-F", "-C", "--dir"]) {
      expect(programOf(["pnpm", flag, "api", "exec", "openapi-typescript", "a.json"])).toBe(
        "openapi-typescript",
      );
    }
    expect(programOf(["pnpm", "--filter=api", "exec", "curl"])).toBe("curl");
    expect(programOf(["npm", "-w", "api", "exec", "curl"])).toBe("curl");
    expect(programOf(["npm", "--workspace", "api", "exec", "curl"])).toBe("curl");
    expect(programOf(["npm", "--prefix", "api", "exec", "curl"])).toBe("curl");
    expect(programOf(["yarn", "--cwd", "api", "curl"])).toBe("curl");
    expect(programOf(["npx", "-p", "openapi-typescript", "openapi-typescript"])).toBe(
      "openapi-typescript",
    );
    expect(programOf(["bun", "--cwd", "api", "curl", "-o", "x.json"])).toBe("curl");
    expect(programOf(["bun", "--filter", "api", "curl"])).toBe("curl");
    expect(programOf(["bunx", "-p", "openapi-typescript", "openapi-typescript"])).toBe(
      "openapi-typescript",
    );
    expect(programOf(["pnpx", "--package", "quicktype", "quicktype"])).toBe("quicktype");
    expect(programOf(["npm", "exec", "-p", "@redocly/cli", "redocly", "x"])).toBe("redocly");
    expect(programOf(["npm", "exec", "--package", "@redocly/cli", "redocly"])).toBe("redocly");
    expect(programOf(["pnpm", "--package", "quicktype", "dlx", "quicktype"])).toBe("quicktype");
    expect(programOf(["bun", "x", "openapi-typescript", "a.json"])).toBe("openapi-typescript");
    expect(programOf(["npm", "x", "curl"])).toBe("curl");
    // A program named like a subcommand, with no runner before it, or after one that has none.
    expect(programOf(["x", "-o", "a.json"])).toBe("x");
    expect(programOf(["npx", "x", "-o", "a.json"])).toBe("x");
    expect(programOf(["bunx", "x", "a.json"])).toBe("x");
    expect(programOf(["pnpm", "x", "a.json"])).toBe("x");
    expect(programOf(["bun", "-p", "openapi-typescript", "x", "openapi-typescript"])).toBe(
      "openapi-typescript",
    );
    expect(programOf(["yarn", "dlx", "-p", "@redocly/cli", "redocly"])).toBe("redocly");
    expect(programOf(["yarn", "dlx", "--package", "@redocly/cli", "redocly"])).toBe("redocly");
    // pnpm's -w is --workspace-root, a switch: what follows is the program.
    expect(programOf(["pnpm", "-w", "curl", "-o", "openapi.json"])).toBe("curl");
  });
});

describe("skipClassifier with script outputs (NIC-1201)", () => {
  const scriptOutput = scriptOutputMatcher([
    { dir: "packages/api-types", scripts: API_TYPES },
    { dir: "packages/tools", scripts: { bad: "curl -o ../schemas/src/day-part.ts https://x" } },
  ]);
  const skip = skipClassifier([], { scriptOutput });

  it("skips what a package script writes, the codegen input it fetches included", () => {
    const generated = { reason: "generated", glob: SCRIPT_OUTPUT };
    expect(skip(diff("packages/api-types/src/generated.d.ts"))).toEqual(generated);
    expect(skip(diff("packages/api-types/openapi.json"))).toEqual(generated);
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
