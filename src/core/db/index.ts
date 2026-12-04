/**
 * The one shared database connection. Every file that needs the database does:
 *   import { db } from "../db";      (path depends on where the file is)
 *   await db.select().from(users);
 */

import "dotenv/config"; // loads DATABASE_URL from the .env file
// drizzle: the ORM (the library that turns TypeScript calls into SQL).
// "node-postgres" = it talks to Postgres through the `pg` driver.
import { drizzle } from "drizzle-orm/node-postgres";

// If DATABASE_URL is missing, we use a fake address on port 1, where nothing
// answers. That way the bot still STARTS without a database (the DB isn't used
// yet by the active features); only an actual query would fail.
export const db = drizzle((process.env.DATABASE_URL ?? "postgres://disabled@127.0.0.1:1/disabled"));
