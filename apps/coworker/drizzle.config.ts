import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: [
    "./src/queue/schema.ts",
    "./src/model/spend-schema.ts",
    "./src/identity/people-schema.ts",
    "./src/gateway/runs-schema.ts",
    "./src/pause/schema.ts",
    "./src/privacy/schema.ts",
    "./src/grants/schema.ts",
    "./src/approvals/schema.ts",
    "./src/routines/schema.ts",
    "./src/followups/schema.ts",
  ],
  out: "./migrations",
  casing: "snake_case",
});
