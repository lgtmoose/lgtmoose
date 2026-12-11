import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/queue/schema.ts",
  out: "./migrations",
  casing: "snake_case",
});
