import { defineConfig } from "drizzle-kit";

// npm run db:generate compares src/storage/schema.ts with the last migration and writes the next one.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/storage/schema.ts",
  out: "./src/storage/migrations",
});
