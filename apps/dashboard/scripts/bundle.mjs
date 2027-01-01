import { fileURLToPath } from "node:url";

/** How esbuild bundles app.js, for the build and for the test of what's in it. */
export const BUNDLE = {
  entryPoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  // React's JSX runtime, and its production build: no development checks, no eval.
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
};
