import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Stack } from "aws-cdk-lib";
import {
  Architecture,
  Function as LambdaFunction,
  Runtime,
  type CfnFunction,
  type Code,
} from "aws-cdk-lib/aws-lambda";
import {
  NodejsFunction,
  OutputFormat,
  type BundlingOptions,
  type NodejsFunctionProps,
} from "aws-cdk-lib/aws-lambda-nodejs";
import type { Construct } from "constructs";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Modules the Node.js Lambda runtime already provides. */
const RUNTIME_MODULES = ["@aws-sdk/*"];

/**
 * Where a Lambda's code comes from:
 * - `string`: entry `.ts`/`.js` path bundled by `NodejsFunction` from the workspace root;
 * - `{ entry, projectRoot?, depsLockFilePath? }`: custom `NodejsFunction` bundling root;
 * - `{ code, handler? }`: prebuilt Lambda asset (`Code.fromAsset(...)`) that skips esbuild.
 */
export type LambdaEntry =
  | string
  | { entry: string; projectRoot?: string; depsLockFilePath?: string }
  | { code: Code; handler?: string };

export interface LgtmooseFunctionProps extends Omit<
  NodejsFunctionProps,
  "bundling" | "entry" | "code"
> {
  entry: LambdaEntry;
  /** Merged over the shared bundling defaults; `externalModules` are added to the defaults. */
  bundling?: BundlingOptions;
}

/**
 * Every LGTMoose Lambda: Node 24 on arm64, bundled by esbuild as ESM from the workspace root or
 * created directly from a prebuilt `Code` asset. Stacks pass only what differs.
 */
export function lgtmooseFunction(
  scope: Construct,
  id: string,
  props: LgtmooseFunctionProps,
): LambdaFunction {
  const { bundling = {}, entry, handler, ...rest } = props;
  if (typeof entry === "object" && "code" in entry) {
    return new LambdaFunction(scope, id, {
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      ...rest,
      code: entry.code,
      handler: entry.handler ?? handler ?? "index.handler",
    });
  }
  const entryPath = typeof entry === "string" ? entry : entry.entry;
  const projectRoot = typeof entry === "string" ? REPO_ROOT : (entry.projectRoot ?? REPO_ROOT);
  const depsLockFilePath =
    typeof entry === "string"
      ? join(REPO_ROOT, "pnpm-lock.yaml")
      : (entry.depsLockFilePath ?? join(projectRoot, "pnpm-lock.yaml"));
  return new NodejsFunction(scope, id, {
    runtime: Runtime.NODEJS_24_X,
    architecture: Architecture.ARM_64,
    handler: handler ?? "handler",
    // CDK bundles by running `pnpm exec esbuild` in projectRoot, so esbuild is a devDependency of
    // the workspace root, not of the CDK package.
    depsLockFilePath,
    projectRoot,
    ...rest,
    entry: entryPath,
    bundling: {
      format: OutputFormat.ESM,
      mainFields: ["module", "main"],
      // Dependencies such as Express and pg are CommonJS and require Node built-ins; give the
      // ESM bundle a real `require`.
      banner:
        "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      ...bundling,
      externalModules: [...RUNTIME_MODULES, ...(bundling.externalModules ?? [])],
    },
  });
}

/** Lambda's limit on a function's environment: every key and value, in bytes. */
export const LAMBDA_ENVIRONMENT_LIMIT_BYTES = 4096;

/**
 * What a value not known until deploy (a bucket name, an ARN) is counted as: more than any of
 * the names and ARNs a stack passes, so the estimate only errs high.
 */
const UNRESOLVED_BYTES = 256;

/** The bytes a resolved environment value takes, counting each part known only at deploy high. */
function valueBytes(value: unknown, unresolvedBytes: number): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (value !== null && typeof value === "object" && "Fn::Join" in value) {
    const [separator, parts] = (value as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
    return (
      parts.reduce<number>((sum, part) => sum + valueBytes(part, unresolvedBytes), 0) +
      Buffer.byteLength(separator, "utf8") * Math.max(0, parts.length - 1)
    );
  }
  return unresolvedBytes;
}

/** The bytes a function's environment variables take, as Lambda counts them (keys and values). */
export function environmentBytes(
  variables: Record<string, unknown>,
  unresolvedBytes = UNRESOLVED_BYTES,
): number {
  return Object.entries(variables).reduce(
    (sum, [key, value]) =>
      sum + Buffer.byteLength(key, "utf8") + valueBytes(value, unresolvedBytes),
    0,
  );
}

/** What brings a function that reads the providers under 4 KB: the default advice. */
const PROVIDERS_ENVIRONMENT_ADVICE =
  "Fewer providers or shorter ids and models in lgtmoose.config.ts bring it under.";

/**
 * Fails synth when `fn`'s whole environment may pass Lambda's 4 KB, naming the function and the
 * largest variables, and saying what in the config brings it under (`advice`, for what this
 * function's variables come from), rather than leaving it to the deploy to fail. A stack that knows
 * its names and ARNs are shorter than `UNRESOLVED_BYTES` says so with `unresolvedBytes`.
 */
export function checkEnvironmentSize(
  fn: LambdaFunction,
  name: string,
  advice: string = PROVIDERS_ENVIRONMENT_ADVICE,
  unresolvedBytes = UNRESOLVED_BYTES,
): void {
  fn.node.addValidation({
    validate: () => {
      const cfn = fn.node.defaultChild as CfnFunction;
      const resolved = Stack.of(fn).resolve(cfn.environment) as
        { variables?: Record<string, unknown> } | undefined;
      const variables = resolved?.variables ?? {};
      const bytes = environmentBytes(variables, unresolvedBytes);
      if (bytes <= LAMBDA_ENVIRONMENT_LIMIT_BYTES) return [];
      const largest = Object.entries(variables)
        .map(([key, value]) => ({
          key,
          bytes: Buffer.byteLength(key, "utf8") + valueBytes(value, unresolvedBytes),
        }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 3)
        .map((entry) => `${entry.key} (${entry.bytes} bytes)`);
      return [
        `The ${name}'s environment would be about ${bytes} bytes, past Lambda's ` +
          `${LAMBDA_ENVIRONMENT_LIMIT_BYTES}. Largest: ${largest.join(", ")}. ${advice}`,
      ];
    },
  });
}
