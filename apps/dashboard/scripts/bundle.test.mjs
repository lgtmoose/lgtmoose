import { build } from "esbuild";
import { expect, it } from "vitest";
import { BUNDLE } from "./bundle.mjs";

/** An esbuild input's path in zod's package, wherever pnpm puts it. */
const inZod = (path) => path.includes("/node_modules/zod/");

it("keeps zod out of app.js: import values from a module without schemas, such as @lgtmoose/config/browser", async () => {
  const { metafile } = await build({ ...BUNDLE, outfile: "app.js", write: false, metafile: true });
  const [output] = Object.values(metafile.outputs);
  const shipped = Object.keys(output.inputs).filter(
    (path) => output.inputs[path].bytesInOutput > 0,
  );
  // The paths are the ones looked for: React's are there.
  expect(shipped.some((path) => path.includes("/node_modules/react-dom/"))).toBe(true);
  // The modules that bring it in, when it fails.
  const importers = Object.entries(metafile.inputs)
    .filter(([path, input]) => !inZod(path) && input.imports.some(({ path: to }) => inZod(to)))
    .map(([path]) => path);
  expect(shipped.filter(inZod), `zod is imported by ${importers.join(", ")}`).toEqual([]);
});
