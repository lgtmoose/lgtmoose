import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/queue/schema.ts", "./src/model/spend-schema.ts"],
  out: "./migrations",
  casing: "snake_case",
});
