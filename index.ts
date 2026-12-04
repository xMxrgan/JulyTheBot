import { Bot } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { upload } from "./src/features/upload/upload";
import { link } from "./src/features/link";

// import { saveUser } from "./src/features/upload/destinations";
// import { authenticate } from "./src/features/authenticate";
// import { db } from "./src/core/db";
// import { users } from "./src/core/db/schema/users.schema";
// import { eq } from "drizzle-orm";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("Missing Bot Token");

export const bot = new Bot(token, {
  client: {
    apiRoot: "http://localhost:8081", // server Bot API locale (container july-api)
    timeoutSeconds: 3600, // file grandi: lasciamo tempo al download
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

// /** L'utente con ruolo "owner", oppure undefined se non esiste ancora. */
// export async function findOwner() {
//   const [owner] = await db
//     .select()
//     .from(users)
//     .where(eq(users.role, "owner"))
//     .limit(1); // ci aspettiamo un solo owner
//   return owner;
// }

// // Dentro un handler, quando serve:
// const owner = await findOwner();

// ─── 1. Creazione del bot ───────────────────────────────────────────────

// ─── 2. Feature specifiche ───────────────────────────────────────────────

// bot.use(authenticate);
bot.use(link);
bot.use(upload);

// ─── 3. Comandi ──────────────────────────────────────────────────────────

// bot.command("start", async (ctx) => {
//   authenticate;
//   saveUser(ctx.from);
// });

// ─── Errori ──────────────────────────────────────────────────────────────

bot.catch((err) => {
  console.error(`Error while handling update ${err.ctx.update.update_id}:`);
  console.error(err.error);
});

// ─── Avvio ───────────────────────────────────────────────────────────────

bot.start({
  onStart: (me) => {
    console.log(`--- BOT STATUS ---`);
    console.log(`User: @${me.username}`);
    console.log(`ID: ${me.id}`);
    console.log(`Status: Running`);
  },
});
