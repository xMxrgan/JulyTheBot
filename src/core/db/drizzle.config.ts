/**
 * drizzle-kit configuration: tells the `drizzle-kit` command-line tool where things are.
 *
 * Used by the two scripts in package.json:
 *   bun run generate → reads the schema files and writes a new SQL migration
 *   bun run migrate  → applies the migrations to the database
 */

// Loads DATABASE_URL from .env into process.env.
import "dotenv/config";
// defineConfig: only there for autocompletion and type-checking of this object.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  // Where generated migrations go.
  out: "./src/core/db/migrations",
  // Every .ts file inside schema/, subfolders included:
  // a new table is picked up automatically, without listing it here.
  schema: "./src/core/db/schema/**/*.ts",
  // Which database engine: PostgreSQL.
  dialect: "postgresql",
  dbCredentials: {
    // "!" = "trust me, it's not undefined". If .env is missing it, commands fail to connect.
    url: process.env.DATABASE_URL!,
  },
});
