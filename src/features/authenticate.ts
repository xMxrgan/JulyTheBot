/**
 * authenticate.ts — the bouncer: decides who may talk to July. — NOT ACTIVE
 *
 * The idea: put it FIRST in index.ts (bot.use(authenticate)). For every message:
 *   - unknown person → tell the owner "new user request" and stop
 *   - owner or admin → next(): let the message through to the other features
 *   - anyone else (standard, reported, blocked) → stop silently
 *
 * ⚠️ Doesn't compile right now: it imports findOwner and bot from "../.."
 * (that's index.ts), but findOwner is commented out there. The real
 * findOwner lives in src/core/db/schema/users.schema.ts: import it from there.
 * `bot` isn't used here, so drop it too (importing index.ts from a feature
 * that index.ts imports creates a circular import).
 */
import { Composer } from "grammy";
import { findOwner, bot } from "../..";
import { findUser } from "../core/users/user.service";

export const authenticate = new Composer();

// Runs on every message (text, photo, file, ...).
authenticate.on("message", async (ctx, next) => {
  // No sender (e.g. a post in a channel): nothing to check, stop here.
  if (!ctx.from) return;

  // Look the sender up in the database.
  const user = await findUser(ctx.from.id);

  // Case 1: never seen before.
  if (!user) {
    const owner = await findOwner();

    // Nobody is owner yet: we can't ask anyone, so just log it.
    if (!owner) {
      console.warn(`Utente sconosciuto ${ctx.from.id}, ma nessun owner nel DB`);
      return;
    }

    // Send the owner a message about the stranger: name, @username, id and
    // what they wrote. `??` = use the right side if the left is missing.
    await ctx.api.sendMessage(
      owner.telegramId,
      `New user request: ${ctx.from.first_name} (@${ctx.from.username ?? "No username"}), id ${ctx.from.id}\n` +
        `: ${ctx.msg.text ?? "(non testo)"}`,
    );
    return; // the stranger's message goes no further
  }

  // Case 2: known person. Only owner and admin get through.
  // Two `case` lines in a row = both lead to the same code.
  switch (user.role) {
    case "owner":
    case "admin":
      return next();
    default: {
      return;
    }
  }
});
