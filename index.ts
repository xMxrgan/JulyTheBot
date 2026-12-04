/**
 * index.ts — July's starting point. `bun index.ts` (or `bun run dev`) runs this file.
 *
 * What it does, top to bottom:
 *   1. creates the bot with the token from .env
 *   2. plugs in the features (each feature is a "Composer" from src/features/)
 *   3. sets up a last-resort error handler
 *   4. starts listening for messages
 *
 * How a message travels: grammY hands every update to the features in the
 * order they're registered with bot.use(...). A feature either handles it and
 * stops there, or calls next() to pass it to the next feature.
 *
 * ⚠️ Only `link` and `upload` are plugged in right now. admin.ts, ai.ts,
 * memory.ts, home.ts and authenticate.ts exist but are NOT registered below,
 * so their commands (/status, /home, /ricorda, ...) do nothing yet.
 * ⚠️ upload.ts doesn't compile at the moment (see the ⚠️ notes inside it),
 * and since this file imports it, the bot won't start until that's fixed.
 */

// Bot: the grammY class that talks to Telegram.
import { Bot } from "grammy";
// A plugin that automatically retries calls Telegram asks us to slow down on.
import { autoRetry } from "@grammyjs/auto-retry";
// The two features in use: receiving files, and downloading media from links.
import { upload } from "./src/features/upload/upload";
import { link } from "./src/features/link";

// Old imports, kept for when authentication comes back:
// import { saveUser } from "./src/features/upload/destinations";
// import { authenticate } from "./src/features/authenticate";
// import { db } from "./src/core/db";
// import { users } from "./src/core/db/schema/users.schema";
// import { eq } from "drizzle-orm";

// The bot's secret token (from @BotFather), read from .env.
// Without it the bot can't log in, so we stop immediately with a clear error.
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("Missing Bot Token");

// Create the bot. `export` lets other files import it (authenticate.ts tries to).
export const bot = new Bot(token, {
  client: {
    apiRoot: "http://localhost:8081", // local Bot API server (the july-api container): allows files up to 2 GB instead of 20 MB
    timeoutSeconds: 3600, // big files: give the download up to an hour
  },
});

// When Telegram answers "429 Too Many Requests, retry after N",
// this plugin waits N seconds and repeats the same API call,
// instead of throwing an error and losing the file.
bot.api.config.use(
  autoRetry({
    maxRetryAttempts: 5,  // give up after 5 attempts for one call
    maxDelaySeconds: 60,  // if Telegram asks to wait more than 60s, fail instead of hanging
  })
)

// Old version of findOwner, now living in src/core/db/schema/users.schema.ts:
// /** The user with role "owner", or undefined if there isn't one yet. */
// export async function findOwner() {
//   const [owner] = await db
//     .select()
//     .from(users)
//     .where(eq(users.role, "owner"))
//     .limit(1); // we expect a single owner
//   return owner;
// }

// // Inside a handler, when needed:
// const owner = await findOwner();

// ─── 1. Creating the bot ────────────────────────────────────────────────
// (done above)

// ─── 2. Features ─────────────────────────────────────────────────────────
// The ORDER matters: link sees every message first, then upload.

// bot.use(authenticate);
bot.use(link);
bot.use(upload);

// ─── 3. Commands ─────────────────────────────────────────────────────────

// bot.command("start", async (ctx) => {
//   authenticate;
//   saveUser(ctx.from);
// });

// ─── Errors ──────────────────────────────────────────────────────────────

// If any feature throws an error that nobody caught, grammY calls this
// instead of crashing the whole bot. It prints which update failed and why.
bot.catch((err) => {
  console.error(`Error while handling update ${err.ctx.update.update_id}:`);
  console.error(err.error);
});

// ─── Start ───────────────────────────────────────────────────────────────

// Start "long polling": the bot keeps asking Telegram "any new messages?".
// onStart runs once, when the connection works, and prints who the bot is.
bot.start({
  onStart: (me) => {
    console.log(`--- BOT STATUS ---`);
    console.log(`User: @${me.username}`);
    console.log(`ID: ${me.id}`);
    console.log(`Status: Running`);
  },
});
