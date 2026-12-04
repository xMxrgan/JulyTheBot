/**
 * admin.ts — server commands, only for you.
 *
 *   /status          list every Docker container and whether it's running
 *   /disk            free space on the SSD
 *   /import          start the beets (music) and mnamer (movies) import jobs now
 *   /restart <name>  restart one Docker container
 *
 * ⚠️ Not plugged in: index.ts doesn't have bot.use(admin), so these commands
 * don't answer yet.
 */

// Composer: a "piece" of bot that index.ts plugs in with bot.use(...).
import { Composer } from "grammy";
// Bun's shell: $`command` runs a terminal command on the Pi and gives back
// what it printed. Values inside ${...} are escaped automatically, so they
// can't inject extra commands.
import { $ } from "bun";

// Your Telegram ID. Hardcoded here; other files read MORGAN_ID from .env instead.
const ME = 120075267;

// Make every $`...` command NOT throw an error when it fails (non-zero exit code):
// we still want to show you its output, error messages included.
$.nothrow();
export const admin = new Composer();
// `me` = the same Composer, but only for messages coming from you.
// Everyone else's messages skip everything registered on `me`.
const me = admin.filter((ctx) => ctx.from?.id === ME);

// Reply options: parse the message as HTML (so <pre> shows as a code block).
const html = { parse_mode: "HTML" as const };

// Turns a command's result into a Telegram code block:
//   - joins what the command printed (stdout) and its errors (stderr)
//   - "ok" if it printed nothing
//   - keeps only the last 3500 characters (Telegram's limit is 4096 per message)
//   - escapes &, < and > so Telegram doesn't read them as HTML
// The type `Awaited<ReturnType<typeof $>>` = "whatever a finished $ command gives back".
const pre = (r: Awaited<ReturnType<typeof $>>) => {
  const text = (r.stdout.toString() + r.stderr.toString()).trim() || "ok";
  return `<pre>${text.slice(-3500).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
};

// /status — every container (-a = stopped ones too), as "name: status".
// .quiet() = don't also print the output in July's own log.
me.command("status", async (ctx) =>
  ctx.reply(
    pre(await $`docker ps -a --format '{{.Names}}: {{.Status}}'`.quiet()),
    html,
  ),
);
// /disk — free space on the SSD, in human-readable units (-h).
me.command("disk", async (ctx) =>
  ctx.reply(pre(await $`df -h /mnt/storage`.quiet()), html),
);
// /import — start the two systemd import services.
// --no-block = don't wait for them to finish (they can take minutes).
me.command("import", async (ctx) =>
  ctx.reply(
    pre(
      await $`systemctl start --no-block beets-import.service mnamer-import.service`.quiet(),
    ),
    html,
  ),
);
// /restart <name> — restart one container.
// ctx.match = the text after the command ("/restart jellyfin" → "jellyfin").
// The name is checked against the real container list first: if it's not
// there, July answers with the list of valid names instead.
me.command("restart", async (ctx) => {
  const name = ctx.match.trim();
  const names = (await $`docker ps -a --format '{{.Names}}'`.text())
    .trim()
    .split("\n");
  if (!names.includes(name))
    return ctx.reply(`Use: /restart <name>\n\n${names.join("\n")}`);
  await ctx.reply(`🔄 ${name}…`);
  await ctx.reply(pre(await $`docker restart ${name}`.quiet()), html);
});
