/**
 * link.ts: you send July a link and it sends you back the photo or video. All in one file.
 *
 * The journey of a link:
 *   1. the handler (link.on) spots a link in a message from an allowed person or group
 *   2. openJob posts a "⏳ In coda" status message; enqueue puts the job in a queue
 *      (one download at a time, so the Pi isn't overloaded)
 *   3. processJob runs it: check the link → download → verify the files → send them
 *      back → copy them into the archive group → delete the temporary folder
 *
 * Security comes in "layers" (strati), because a link is something a stranger
 * controls, and it runs programs on your Pi:
 *   layer 1: only allowed people and groups (canUseLinks)
 *   layer 2: the link must be a normal https address on a real public domain (parseLink, assertSafeShape)
 *   layer 3: the domain must not point to your home network (assertPublicHost, isPublicIp)
 *   layer 4: size, time and space limits (MAX_*, ensureFreeSpace, watchSize)
 *   layer 5: downloaders run in a sandbox, as a powerless user (runSandboxed, bwrap, dropRoot)
 *   layer 6: every downloaded file is checked to really be a photo/video (collect, inspectFile)
 *   layer 7: redirects are followed by hand, re-checking each hop (safeFetch)
 *
 * Instagram and X (Twitter) have their own extractors:
 * 1. X / Twitter (photo posts, carousels, videos, GIFs):
 *    first uses the FxTwitter API (`api.fxtwitter.com`), which gives the original
 *    media from `pbs.twimg.com` and `video.twimg.com` with no cookies/login,
 *    then falls back automatically to yt-dlp / gallery-dl.
 * 2. Instagram (Reels, videos, single posts and carousels):
 *    - resolves Instagram's `/share/...` links
 *    - tries yt-dlp first (great for Reels and videos), then gallery-dl, and finally
 *      the public `/embed/captioned/` page to get photos and videos even without login
 *    - if you put `/mnt/storage/apps/july/cookies.txt` on the Pi (optional), it's copied
 *      automatically into the sandbox so posts/stories behind login work too.
 */

import {
  Composer,
  GrammyError,
  InputFile,
  InputMediaBuilder,
  type Api,
} from "grammy";
import type { ReactionTypeEmoji } from "grammy/types";
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

// execFile, but usable with await: runs a program directly (no shell in between) and waits for it.
const execFileAsync = promisify(execFile);

// ═══════════════════════════════════════════════════════════════════════════
// SETTINGS
// ═══════════════════════════════════════════════════════════════════════════

// Your Telegram ID: from .env (MORGAN_ID), or this number if it's missing.
const ME = Number(process.env.MORGAN_ID) || 120075267;

/** Who can use links in a private chat: you + the other authorized users. */
// ⚠️ 858705722858705722 looks like 858705722 pasted twice. It's also bigger than
// the largest whole number JavaScript can store exactly (9007199254740991), so
// it gets rounded. It can't match anyone: remove it.
const ALLOWED_USER_IDS = [ME, 120075267, 858705722, 858705722858705722];

/**
 * Groups where ANYONE can send July links.
 * In these groups July ONLY does links: every other message is ignored (see link.use below).
 * Two numbers for the same group: the "-100…" form is how Telegram names supergroups.
 */
const ALLOWED_GROUP_IDS = [-1001621094093, -1621094093];

/** Name of the topic in the group (and in the archive group). */
const TOPIC_NAME = "🔗 Link";

/** Also copy the results into the 🔗 Link topic of the archive group (only for your links). */
// `|| undefined`: if ARCHIVE_GROUP_ID is missing, Number() gives NaN, and NaN || undefined = undefined.
const COPY_TO_ARCHIVE = true;
const ARCHIVE_GROUP_ID = Number(process.env.ARCHIVE_GROUP_ID) || undefined;

/** Temporary folder on the SSD: each link gets its own subfolder, deleted at the end. */
const WORK_DIR = process.env.JULY_LINK_DIR ?? "/mnt/storage/july-downloads";

/**
 * Optional cookies.txt file (Netscape format) for Instagram/X/YouTube.
 * If it exists on the Pi, it's copied inside the sandbox's temporary folder,
 * so yt-dlp and gallery-dl can read it without ever seeing /mnt or /home.
 */
const COOKIES_FILE =
  process.env.JULY_COOKIES_FILE ?? "/mnt/storage/apps/july/cookies.txt";

/** Where July remembers the IDs of the 🔗 Link topics (next to upload.ts's state file). */
const TOPICS_FILE = path.join(
  path.dirname(
    process.env.JULY_STATE_FILE ?? "/mnt/storage/apps/july/upload-state.json",
  ),
  "link-topics.json",
);

/** The programs used, with their full path (never looked up via PATH, so nobody can swap them). */
const BIN = {
  ytdlp: "/opt/july-dl/bin/yt-dlp",
  gallery: "/opt/july-dl/bin/gallery-dl",
  ffprobe: "/usr/bin/ffprobe",
  ffmpeg: "/usr/bin/ffmpeg",
  bun: "/usr/local/bin/bun",
  bwrap: "/usr/bin/bwrap",
  nice: "/usr/bin/nice",
  ionice: "/usr/bin/ionice",
  df: "/usr/bin/df",
  setpriv: "/usr/bin/setpriv",
  chown: "/usr/bin/chown",
};

// The powerless Linux user the downloaders run as (layer 5).
// RUNNING_AS_ROOT: is July itself running as root? Only root can switch to another user.
// REQUIRE_SANDBOX: if the sandbox doesn't work, refuse to download instead of running unprotected.
const SANDBOX_USER = "july-dl";
const RUNNING_AS_ROOT = process.getuid?.() === 0;
const REQUIRE_SANDBOX = true;

// Limits (layer 4):
//   MAX_ITEMS     — max files from one link (e.g. a carousel)
//   MAX_FILE_MB   — max size of one file (Telegram's limit via the local Bot API is 2000 MB)
//   MAX_JOB_MB    — max total size of one download
//   MAX_PHOTO_MB  — above this a photo is sent as a file (Telegram's photo limit is 10 MB)
//   MIN_FREE_GB   — refuse to download if the SSD has less free space than this
//   MAX_QUEUE     — max links waiting in the queue
//   JOB_TIMEOUT_MS — one download can take at most 20 minutes
//   MAX_REDIRECTS — max "this page moved to…" hops to follow
//   MB            — one megabyte in bytes, to convert sizes
const MAX_ITEMS = 250;
const MAX_FILE_MB = 1990;
const MAX_JOB_MB = 4000;
const MAX_PHOTO_MB = 10;
const MIN_FREE_GB = 10;
const MAX_QUEUE = 100;
const JOB_TIMEOUT_MS = 20 * 60_000;
const MAX_REDIRECTS = 5;
const MB = 1024 * 1024;

/**
 * Sites from which PAGES (posts, reels, videos…) are accepted, and which program to try first.
 * Note: Instagram and X use "ytdlp" first for videos, plus the dedicated
 * extractors (FxTwitter and Instagram Embed) that handle photo posts, carousels and videos.
 * A site not in this list only works with direct links to a file (.jpg, .mp4, ...).
 */
const PLATFORMS: { first: Tool; domains: string[] }[] = [
  {
    first: "ytdlp",
    domains: [
      "youtube.com",
      "youtu.be",
      "tiktok.com",
      "instagram.com",
      "ddinstagram.com",
      "x.com",
      "twitter.com",
      "fxtwitter.com",
      "vxtwitter.com",
      "fixupx.com",
      "vimeo.com",
      "dailymotion.com",
      "dai.ly",
      "twitch.tv",
      "facebook.com",
      "fb.watch",
      "streamable.com",
      "reddit.com",
      "redd.it",
    ],
  },
  {
    first: "gallery",
    domains: [
      "pinterest.com",
      "pinterest.it",
      "pin.it",
      "tumblr.com",
      "bsky.app",
      "imgur.com",
      "flickr.com",
    ],
  },
];

// Domain endings that belong to private/local networks or are reserved (layer 2).
// "ts.net" = Tailscale: your own devices. A link ending in one of these is refused.
const BLOCKED_SUFFIXES = [
  "localhost",
  "local",
  "lan",
  "home",
  "internal",
  "intranet",
  "corp",
  "private",
  "arpa",
  "ts.net",
  "test",
  "invalid",
  "example",
  "onion",
];

// Private and reserved IPv4 ranges, as [first address, prefix bits] (layer 3).
// ["192.168.0.0", 16] = every address starting with 192.168. (your home network).
// A domain that resolves to any of these is refused: otherwise a stranger could
// make July fetch pages from your router or your other services.
const PRIVATE_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

// File types accepted from DIRECT links (by the server's Content-Type), and the
// extension to save them with. Anything else (a .zip, a .exe...) is refused.
const DIRECT_TYPES: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/ogg": ".ogg",
};

// Which extensions count as which kind of media.
const PHOTO_EXT = [".jpg", ".jpeg", ".png", ".webp"];
const GIF_EXT = [".gif"];
const VIDEO_EXT = [".mp4", ".m4v", ".mov", ".webm", ".mkv"];
const AUDIO_EXT = [".m4a", ".mp3", ".aac", ".ogg", ".opus"];
const MEDIA_EXT = [...PHOTO_EXT, ...GIF_EXT, ...VIDEO_EXT, ...AUDIO_EXT];

// The only file formats ffprobe/ffmpeg are allowed to open (layer 6): fewer formats
// = fewer places for a malicious file to attack a bug in ffmpeg.
const FORMAT_WHITELIST =
  "mov,matroska,image2,png_pipe,jpeg_pipe,webp_pipe,gif,mp3,aac,ogg";

// Pretend to be Safari on an iPhone: some sites refuse or limit unknown programs.
const USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

// ═══════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════

// The two downloader programs.
type Tool = "ytdlp" | "gallery";

// One downloaded file, already checked, with what Telegram needs to send it.
// A "discriminated union": `kind` says which shape it is, and TypeScript then
// knows which other fields exist (e.g. only videos have `duration` AND `width`).
type Media =
  | { kind: "photo"; file: string }
  | { kind: "animation"; file: string; width: number; height: number }
  | {
      kind: "video";
      file: string;
      width: number;
      height: number;
      duration: number;
    }
  | {
      kind: "audio";
      file: string;
      duration: number;
      title?: string;
      performer?: string;
    }
  | { kind: "document"; file: string };

// Only the media that can go in an album (photos and videos).
type VisualMedia = Extract<Media, { kind: "photo" | "video" }>;

// One link to process: where it came from, which status message to update,
// which topic to answer in, the raw link text, and who asked (in groups).
type Job = {
  chatId: number;
  senderId: number | undefined;
  linkMsgId: number;
  statusMsgId: number;
  threadId: number | undefined;
  raw: string;
  requestedBy?: string;
};

// An error that means "refused on purpose" (bad link, too big, ...), as opposed to
// "something broke". processJob shows 🚫 for these and ❌ for real errors.
class Blocked extends Error {}

// ═══════════════════════════════════════════════════════════════════════════
// THE MESSAGE HANDLER
// ═══════════════════════════════════════════════════════════════════════════

// The Composer index.ts plugs in with bot.use(link).
export const link = new Composer();

// Runs on messages that contain a link (a plain URL, or text with a hidden link).
// Takes the FIRST link only, checks who sent it, reacts 👀, and queues the job.
link.on(
  ["message:entities:url", "message:entities:text_link"],
  async (ctx, next) => {
    if (!canUseLinks(ctx.chat.id, ctx.chat.type, ctx.from?.id)) return next();

    const entity = ctx.entities(["url", "text_link"])[0];
    if (!entity) return next();
    const raw = entity.type === "text_link" ? entity.url : entity.text;

    await ctx.react("👀").catch(() => {});

    if (waiting >= MAX_QUEUE) {
      await ctx.reply(`🚦 Ho già ${waiting} link in coda: rimandalo tra poco.`);
      return;
    }

    // In the private chat we DON'T use topics anymore (like upload.ts);
    // in supergroups we use them only if the group has topics turned on.
    const useTopic =
      ctx.chat.type === "supergroup" && ctx.chat.is_forum === true;
    const requestedBy =
      ctx.chat.type === "private" ? undefined : ctx.from?.first_name;

    try {
      const job = await openJob(
        ctx.api,
        ctx.chat.id,
        ctx.from?.id,
        ctx.msg.message_id,
        raw,
        useTopic,
        requestedBy,
      );
      enqueue(() => processJob(ctx.api, job));
    } catch (error) {
      await ctx.reply(
        `❌ Non riesco a preparare il download: ${errorText(error)}`,
      );
    }
  },
);

// Registered AFTER the handler above: in the allowed groups, every message that
// isn't a link stops here (no next()), so July's other features never see group chat.
link.use(async (ctx, next) => {
  if (ctx.chat && ALLOWED_GROUP_IDS.includes(ctx.chat.id)) return;
  await next();
});

/** Layer 1: may this chat/person use links? Private: only listed people. Groups: only listed groups. */
function canUseLinks(
  chatId: number,
  chatType: string,
  userId: number | undefined,
): boolean {
  if (chatType === "private") return ALLOWED_USER_IDS.includes(userId ?? 0);
  return ALLOWED_GROUP_IDS.includes(chatId);
}

// ─── Queue: one link at a time ───────────────────────────────────────────────

// The queue is a chain of Promises: each job starts when the previous one ends.
// `waiting` counts the jobs queued or running (for the MAX_QUEUE check).
let queue: Promise<void> = Promise.resolve();
let waiting = 0;

/** Adds a job to the queue. A failing job is logged and doesn't block the next ones. */
function enqueue(work: () => Promise<void>) {
  waiting++;
  queue = queue
    .then(work)
    .catch((error) => console.error("[link]", error))
    .finally(() => {
      waiting--;
    });
}

/** For a clean shutdown: resolves when the queue is empty. (Not called yet.) */
export function waitForDownloads(): Promise<void> {
  return queue;
}

/**
 * Posts the "⏳ In coda" status message (in the 🔗 Link topic if useTopic)
 * and returns the Job with everything processJob needs, including that message's id.
 */
async function openJob(
  api: Api,
  chatId: number,
  senderId: number | undefined,
  linkMsgId: number,
  raw: string,
  useTopic: boolean,
  requestedBy: string | undefined,
): Promise<Job> {
  const send = async (threadId: number | undefined): Promise<Job> => {
    const status = await api.sendMessage(
      chatId,
      `⏳ In coda\n${raw.slice(0, 300)}`,
      {
        message_thread_id: threadId,
        link_preview_options: { is_disabled: true },
      },
    );
    return {
      chatId,
      senderId,
      linkMsgId,
      statusMsgId: status.message_id,
      threadId,
      raw,
      requestedBy,
    };
  };
  return useTopic ? withTopic(api, chatId, send) : send(undefined);
}

// ─── One link from start to finish ───────────────────────────────────────────

/** Puts 👍 (done) or 👎 (failed) on the link message. Ignores errors: it's only a signal. */
async function setReaction(
  api: Api,
  chatId: number,
  messageId: number,
  status: "done" | "failed",
) {
  const emojis: ReactionTypeEmoji["emoji"][] =
    status === "done" ? ["👍"] : ["👎"];
  for (const emoji of emojis) {
    try {
      await api.setMessageReaction(chatId, messageId, [
        { type: "emoji", emoji },
      ]);
      return;
    } catch {
      // fall back to the next one
    }
  }
}

/**
 * The whole job for one link: check → download → collect → send → archive.
 * The status message is edited at each step (🔍 ⬇️ 📤), then deleted at the end.
 * On error the status shows 🚫 (refused) or ❌ (broken) and the link gets 👎.
 * `finally` always deletes the temporary folder, success or not.
 */
async function processJob(api: Api, job: Job) {
  const setStatus = (text: string) =>
    api
      .editMessageText(job.chatId, job.statusMsgId, text.slice(0, 4096), {
        link_preview_options: { is_disabled: true },
      })
      .catch(() => {});

  let jobDir: string | undefined;

  try {
    const url = parseLink(job.raw);
    await setStatus(`🔍 Controllo il link…\n${url.href}`);
    await assertPublicHost(url.hostname);
    await ensureFreeSpace();

    jobDir = await createJobDir();
    const outDir = path.join(jobDir, "out");

    await setStatus(`⬇️ Scarico…\n${url.href}`);
    await download(url, jobDir, outDir);

    const { media, rejected } = await collect(outDir, jobDir);
    if (media.length === 0) {
      throw new Blocked(
        rejected > 0
          ? "i file del link non sono foto o video validi"
          : "nel link non ho trovato foto o video",
      );
    }

    await setStatus(`📤 Invio ${media.length} file…`);
    let caption = `🔗 ${url.href}`;
    if (job.requestedBy) caption += `\n👤 ${job.requestedBy}`;
    if (rejected > 0)
      caption += `\n⚠️ ${rejected} file scartati: non erano foto o video validi`;
    const sentIds = await deliver(api, job, media, caption.slice(0, 1024));

    await api.deleteMessage(job.chatId, job.statusMsgId).catch(() => {});
    await setReaction(api, job.chatId, job.linkMsgId, "done");

    // Copy into the archive group only if you sent the link (ME), or there's no sender (e.g. an anonymous group admin)
    if (!job.senderId || job.senderId === ME) {
      await copyToArchive(api, job.chatId, sentIds);
    }
  } catch (error) {
    const icon = error instanceof Blocked ? "🚫" : "❌";
    await setStatus(`${icon} ${errorText(error)}\n${job.raw.slice(0, 300)}`);
    await setReaction(api, job.chatId, job.linkMsgId, "failed");
  } finally {
    if (jobDir) await rm(jobDir, { recursive: true, force: true });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CHECKS ON THE LINK (layers 2 and 3)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Turns the text into a clean URL, or throws Blocked.
 * Adds https:// if missing, upgrades http to https, removes the #fragment,
 * normalises X/Instagram mirror sites and tracking parameters, then checks its shape.
 */
function parseLink(raw: string): URL {
  let text = raw.trim();
  if (text.length > 2048) throw new Blocked("link troppo lungo");

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Blocked("non è un link valido");
  }

  if (url.protocol === "http:") url.protocol = "https:";
  url.hash = "";

  // Clean-up and normalisation for X and Instagram:
  // 1. vxtwitter / fxtwitter / fixupx → x.com
  if (/^(?:www\.)?(?:fxtwitter|vxtwitter|fixupx)\.com$/i.test(url.hostname)) {
    url.hostname = "x.com";
  }
  // 2. ddinstagram → instagram.com
  if (/^(?:www\.)?ddinstagram\.com$/i.test(url.hostname)) {
    url.hostname = "www.instagram.com";
  }
  // 3. Remove tracking parameters that confuse the extractors (igsh, igshid, s, t)
  if (isDomain(url.hostname, ["instagram.com", "x.com", "twitter.com"])) {
    for (const param of [
      "igsh",
      "igshid",
      "utm_source",
      "utm_medium",
      "s",
      "t",
    ]) {
      url.searchParams.delete(param);
    }
  }

  assertSafeShape(url);
  return url;
}

/** true if hostname is one of the domains or a subdomain of one ("www.x.com" matches "x.com"). */
function isDomain(hostname: string, domains: string[]): boolean {
  const h = hostname.toLowerCase();
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * Layer 2: refuses links with a suspicious SHAPE: not https, user:password@,
 * a custom port, a raw IP address, an invalid top-level domain, or a local-network ending.
 */
function assertSafeShape(url: URL) {
  if (url.protocol !== "https:")
    throw new Blocked(`tipo di link non ammesso (${url.protocol})`);
  if (url.username || url.password)
    throw new Blocked("link con nome utente o password");
  if (url.port !== "") throw new Blocked(`porta non ammessa (${url.port})`);

  const host = url.hostname;
  if (isIP(host) !== 0 || host.startsWith("["))
    throw new Blocked("indirizzi IP nel link non ammessi");

  const labels = host.split(".");
  const tld = labels.at(-1) ?? "";
  if (labels.length < 2 || !/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) {
    throw new Blocked(`dominio non valido (${host})`);
  }
  if (
    BLOCKED_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    )
  ) {
    throw new Blocked(`dominio della rete locale (${host})`);
  }
}

/**
 * Layer 3: looks up the domain's IP addresses (DNS) and refuses it if ANY of them
 * is private. Stops a public-looking domain that secretly points to 192.168.x.x.
 */
async function assertPublicHost(hostname: string) {
  let addresses: { address: string }[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Blocked(`il dominio ${hostname} non esiste`);
  }
  if (addresses.length === 0)
    throw new Blocked(`il dominio ${hostname} non esiste`);

  const bad = addresses.find((entry) => !isPublicIp(entry.address));
  if (bad)
    throw new Blocked(`${hostname} punta a una rete privata (${bad.address})`);
}

/**
 * true if the IP is a normal internet address.
 * IPv4: not inside any PRIVATE_V4 range (same block = same number after dividing by the block size).
 * IPv6: only the global range 2000::/3, minus documentation (2001:db8), Teredo (2001:0) and 6to4 (2002).
 */
function isPublicIp(ip: string): boolean {
  const version = isIP(ip);

  if (version === 4) {
    const value = ipv4ToNumber(ip);
    return !PRIVATE_V4.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(value / size) === Math.floor(ipv4ToNumber(base) / size);
    });
  }

  if (version === 6) {
    const [first = 0, second = 0] = ip
      .toLowerCase()
      .split(":")
      .slice(0, 2)
      .map((part) => parseInt(part || "0", 16));
    if (first < 0x2000 || first > 0x3fff) return false;
    if (first === 0x2001 && (second === 0x0db8 || second === 0)) return false;
    if (first === 0x2002) return false;
    return true;
  }

  return false;
}

/** "192.168.1.1" → one number (each part is a "digit" in base 256), to compare ranges. */
function ipv4ToNumber(ip: string): number {
  return ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

/**
 * Layer 4: refuses to start if the SSD has less than MIN_FREE_GB free.
 * `df -Pk` prints a table in kilobytes; column 4 (index 3) of the last line = available space.
 */
async function ensureFreeSpace() {
  await mkdir(WORK_DIR, { recursive: true, mode: 0o700 });
  const { stdout } = await execFileAsync(BIN.df, ["-Pk", WORK_DIR]);
  const freeKb = Number(stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  if (Number.isFinite(freeKb) && freeKb < MIN_FREE_GB * 1024 * 1024) {
    throw new Blocked(
      `poco spazio sull'SSD (${(freeKb / 1024 / 1024).toFixed(1)} GB liberi)`,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// DOWNLOAD (layers 4, 5 and 7) + X AND INSTAGRAM EXTRACTORS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Downloads everything behind the link into outDir, trying in order:
 *   X → FxTwitter; Instagram → resolve /share/ links;
 *   known site → yt-dlp / gallery-dl (Instagram → embed fallback);
 *   anything else → treat it as a direct file link (downloadDirect).
 */
async function download(url: URL, jobDir: string, outDir: string) {
  // 1. If it's an X / Twitter link, try the FxTwitter API first:
  //    it works without login for photos/albums and for videos/GIFs.
  if (isDomain(url.hostname, ["x.com", "twitter.com"])) {
    const ok = await tryDownloadX(url, outDir);
    if (ok) return;
  }

  // 2. If it's an Instagram link (including /share/reel/... or /share/p/...),
  //    resolve any /share/ redirect before passing it to the tools.
  let targetUrl = url;
  if (isDomain(url.hostname, ["instagram.com"])) {
    targetUrl = await resolveInstagramShareUrl(url);
  }

  const platform = findPlatform(targetUrl.hostname);

  if (
    platform &&
    !MEDIA_EXT.includes(path.extname(targetUrl.pathname).toLowerCase())
  ) {
    // On Instagram: if it's a post/carousel (/p/), try gallery-dl or the embed first;
    // if it's a Reel (/reel/ or /reels/ or /tv/), try yt-dlp first.
    const firstTool: Tool =
      isDomain(targetUrl.hostname, ["instagram.com"]) &&
      /^\/p\//i.test(targetUrl.pathname)
        ? "gallery"
        : platform.first;

    try {
      await downloadWithTools(targetUrl, firstTool, jobDir, outDir);
      return;
    } catch (toolError) {
      // Special fallback for Instagram without cookies: extract from /embed/captioned/
      if (isDomain(targetUrl.hostname, ["instagram.com"])) {
        const ok = await tryDownloadInstagramFallback(targetUrl, outDir);
        if (ok) return;
      }
      throw toolError;
    }
  }

  const result = await downloadDirect(targetUrl, outDir);
  if (result.kind === "page") {
    return downloadWithTools(result.url, result.first, jobDir, outDir);
  }
}

/** The PLATFORMS entry for this hostname, or undefined if the site isn't listed. */
function findPlatform(hostname: string) {
  return PLATFORMS.find((platform) =>
    platform.domains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    ),
  );
}

// ─── Dedicated X / Twitter extractor (via api.fxtwitter.com) ─────────────────

// The parts of FxTwitter's JSON answer we use. Everything optional: never trust the shape.
type FxMediaItem = {
  type?: string; // "photo" | "video" | "gif"
  url?: string;
};

type FxResponse = {
  code?: number;
  tweet?: {
    media?: {
      all?: FxMediaItem[];
      photos?: FxMediaItem[];
      videos?: FxMediaItem[];
    };
  };
};

/**
 * Downloads photos, carousels and videos from X/Twitter by asking api.fxtwitter.com.
 * Needs no cookies or login, and handles single-photo, multi-photo and MP4 video tweets.
 * Returns true if it saved at least one file; false = let the other tools try
 * (it also empties outDir, so they start clean).
 */
async function tryDownloadX(url: URL, outDir: string): Promise<boolean> {
  const match = /^\/(?:([^/]+)\/status|i\/web\/status|i\/status)\/(\d+)/i.exec(
    url.pathname,
  );
  if (!match) return false;

  const user = match[1] ?? "i";
  const statusId = match[2];
  if (!statusId) return false;

  try {
    const signal = AbortSignal.timeout(30_000);
    const apiUrl = new URL(
      `https://api.fxtwitter.com/${encodeURIComponent(user)}/status/${statusId}`,
    );
    const { response } = await safeFetch(apiUrl, signal);
    const data = (await response.json()) as FxResponse;

    const items = data.tweet?.media?.all ?? [
      ...(data.tweet?.media?.photos ?? []),
      ...(data.tweet?.media?.videos ?? []),
    ];
    if (!items || items.length === 0) return false;

    let savedCount = 0;
    for (const item of items.slice(0, MAX_ITEMS)) {
      if (!item.url) continue;
      const mediaUrl = new URL(item.url);
      // For Twitter photos, ask for the original quality where possible
      if (
        mediaUrl.hostname.endsWith("twimg.com") &&
        /\.(?:jpg|jpeg|png)$/i.test(mediaUrl.pathname)
      ) {
        mediaUrl.searchParams.set("name", "orig");
      }

      const dlSignal = AbortSignal.timeout(JOB_TIMEOUT_MS);
      const { response: mediaResp } = await safeFetch(mediaUrl, dlSignal);
      const contentType =
        (mediaResp.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase() ?? "";

      const ext =
        DIRECT_TYPES[contentType] ??
        (item.type === "video" || item.type === "gif" ? ".mp4" : ".jpg");

      savedCount++;
      const fileName = `${String(savedCount).padStart(2, "0")}${ext}`;
      await saveBody(mediaResp, path.join(outDir, fileName));
    }

    return savedCount > 0;
  } catch (error) {
    console.warn("[link] fallback FxTwitter non riuscito:", errorText(error));
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    return false;
  }
}

// ─── Instagram extractor and resolver ────────────────────────────────────────

/**
 * Links shared from the Instagram app look like:
 * https://www.instagram.com/share/reel/XXXX/ or /share/p/XXXX/
 * We follow the redirect to get the real /reel/XXXX/ or /p/XXXX/ link.
 * If anything fails, the original link is returned unchanged.
 */
async function resolveInstagramShareUrl(url: URL): Promise<URL> {
  if (!/^\/share\//i.test(url.pathname)) return url;
  try {
    const signal = AbortSignal.timeout(15_000);
    const { response, finalUrl } = await safeFetch(url, signal);
    await response.body?.cancel();
    finalUrl.search = "";
    return finalUrl;
  } catch {
    return url;
  }
}

/**
 * Fallback for Instagram when yt-dlp and gallery-dl are blocked without login:
 * fetches the public page `/p/<shortcode>/embed/captioned/`, whose JSON/HTML contains
 * the CDN URLs (`scontent*.cdninstagram.com`) of the post's/carousel's videos and images,
 * and downloads them. Returns true if it saved at least one file.
 */
async function tryDownloadInstagramFallback(
  url: URL,
  outDir: string,
): Promise<boolean> {
  const match = /^\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(
    url.pathname,
  );
  const shortcode = match?.[1];
  if (!shortcode) return false;

  try {
    const signal = AbortSignal.timeout(30_000);
    const embedUrl = new URL(
      `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
    );
    const { response } = await safeFetch(embedUrl, signal);
    const html = await response.text();

    const mediaUrls: { url: string; ext: string }[] = [];
    const seen = new Set<string>();

    const addMedia = (rawUrl: string, ext: string) => {
      const cleaned = rawUrl
        .replace(/\\u0026/g, "&")
        .replace(/\\\//g, "/")
        .replace(/&amp;/g, "&");
      if (!cleaned.startsWith("https://")) return;
      // Skip the small thumbnails (s150x150, p150x150, s64x64)
      if (/[/_][sp]\d{2,3}x\d{2,3}[/_]/i.test(cleaned)) return;
      const baseKey = cleaned.split("?")[0] ?? cleaned;
      if (seen.has(baseKey)) return;
      seen.add(baseKey);
      mediaUrls.push({ url: cleaned, ext });
    };

    // 1. Look for `contextJSON` (it holds the whole carousel or the high-resolution video)
    const contextMatch = /"contextJSON"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(html);
    if (contextMatch?.[1]) {
      try {
        const unescaped = JSON.parse(`"${contextMatch[1]}"`) as string;
        // Video URLs in the JSON
        for (const m of unescaped.matchAll(
          /"video_url"\s*:\s*"(https:[^"]+)"/g,
        )) {
          if (m[1]) addMedia(m[1], ".mp4");
        }
        // High-resolution images in the JSON (display_url)
        for (const m of unescaped.matchAll(
          /"display_url"\s*:\s*"(https:[^"]+)"/g,
        )) {
          if (m[1]) addMedia(m[1], ".jpg");
        }
      } catch {
        // go on with the HTML selectors below
      }
    }

    // 2. If there was no contextJSON, look for EmbeddedMediaImage tags and <video> in the HTML
    if (mediaUrls.length === 0) {
      for (const m of html.matchAll(
        /class="EmbeddedMediaImage"[^>]+src="([^"]+)"/g,
      )) {
        if (m[1]) addMedia(m[1], ".jpg");
      }
      for (const m of html.matchAll(/<video[^>]+src="([^"]+)"/g)) {
        if (m[1]) addMedia(m[1], ".mp4");
      }
    }

    if (mediaUrls.length === 0) return false;

    let saved = 0;
    for (const item of mediaUrls.slice(0, MAX_ITEMS)) {
      const dlSignal = AbortSignal.timeout(JOB_TIMEOUT_MS);
      const { response: mediaResp } = await safeFetch(
        new URL(item.url),
        dlSignal,
      );
      const type =
        (mediaResp.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase() ?? "";
      const ext = DIRECT_TYPES[type] ?? item.ext;
      saved++;
      await saveBody(
        mediaResp,
        path.join(outDir, `${String(saved).padStart(2, "0")}${ext}`),
      );
    }

    return saved > 0;
  } catch (error) {
    console.warn(
      "[link] fallback Instagram embed non riuscito:",
      errorText(error),
    );
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    return false;
  }
}

// ─── yt-dlp and gallery-dl ───────────────────────────────────────────────────

/**
 * Runs the downloaders in the sandbox: `first` first, then the other one if the
 * first fails or finds nothing. Empties outDir between attempts.
 * A Blocked error (e.g. too big) stops at once: the other tool would hit the same limit.
 */
async function downloadWithTools(
  url: URL,
  first: Tool,
  jobDir: string,
  outDir: string,
) {
  const order: Tool[] =
    first === "ytdlp" ? ["ytdlp", "gallery"] : ["gallery", "ytdlp"];
  let lastError: unknown;

  // If you put a cookies.txt file on the Pi, copy it inside jobDir so the tools
  // in the sandbox can read it without access to /mnt or /home.
  const sandboxCookies = await prepareCookiesInSandbox(jobDir);

  for (const tool of order) {
    try {
      const args =
        tool === "ytdlp"
          ? ytdlpArgs(outDir, sandboxCookies)
          : galleryArgs(outDir, sandboxCookies);
      await runSandboxed(BIN[tool], [...args, "--", url.href], jobDir, outDir);
      if ((await readdir(outDir)).length > 0) return;
    } catch (error) {
      if (error instanceof Blocked) throw error;
      lastError = error;
    }
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir);
  }

  throw lastError ?? new Blocked("nel link non ho trovato foto o video");
}

/**
 * Copies cookies.txt into the job folder and gives it to the sandbox user.
 * Returns its new path, or undefined if there's no cookies file (or the copy failed).
 */
async function prepareCookiesInSandbox(
  jobDir: string,
): Promise<string | undefined> {
  if (!existsSync(COOKIES_FILE)) return undefined;
  try {
    const target = path.join(jobDir, "cookies.txt");
    await copyFile(COOKIES_FILE, target);
    if (RUNNING_AS_ROOT) {
      await execFileAsync(BIN.chown, [
        `${SANDBOX_USER}:${SANDBOX_USER}`,
        target,
      ]);
    }
    return target;
  } catch {
    return undefined;
  }
}

/**
 * yt-dlp's command-line options. The important ones:
 *   --ignore-config / --no-cache-dir  ignore any settings files: behave the same every time
 *   --use-extractors default,-generic  only real site extractors, never "try anything" mode
 *   -S res:1080,vcodec:h264,...  prefer ≤1080p H.264 MP4: plays everywhere, incl. Telegram
 *   --restrict-filenames  safe file names; -o "%(autonumber)02d.%(ext)s" → 01.mp4, 02.mp4...
 */
function ytdlpArgs(outDir: string, cookiesPath?: string): string[] {
  const args = [
    "--ignore-config",
    "--no-cache-dir",
    "--use-extractors",
    "default,-generic",
    "--js-runtimes",
    `bun:${BIN.bun}`,
    "--user-agent",
    USER_AGENT,
    "--no-playlist",
    "--playlist-items",
    `1:${MAX_ITEMS}`,
    "--max-filesize",
    `${MAX_FILE_MB}M`,
    "-S",
    "res:1080,vcodec:h264,ext:mp4:m4a",
    "--merge-output-format",
    "mp4",
    "--embed-metadata",
    "--restrict-filenames",
    "--no-mtime",
    "--socket-timeout",
    "30",
    "--retries",
    "3",
    "--no-progress",
    "-P",
    outDir,
    "-o",
    "%(autonumber)02d.%(ext)s",
  ];
  if (cookiesPath) args.push("--cookies", cookiesPath);
  return args;
}

/** gallery-dl's command-line options: same ideas as ytdlpArgs (limits, timeouts, output folder). */
function galleryArgs(outDir: string, cookiesPath?: string): string[] {
  const args = [
    "--config-ignore",
    "--no-input",
    "--no-colors",
    "--no-mtime",
    "--user-agent",
    USER_AGENT,
    "--range",
    `1-${MAX_ITEMS}`,
    "--filesize-max",
    `${MAX_FILE_MB}M`,
    "--http-timeout",
    "30",
    "--retries",
    "3",
    "-D",
    outDir,
  ];
  if (cookiesPath) args.push("--cookies", cookiesPath);
  return args;
}

// ─── Direct links ────────────────────────────────────────────────────────────

// What downloadDirect found: a file it saved, or an HTML page of a known site
// (which must go to yt-dlp/gallery-dl instead).
type DirectResult = { kind: "saved" } | { kind: "page"; url: URL; first: Tool };

/**
 * Downloads a link that points straight to a file (e.g. https://site.com/photo.jpg).
 * The server's Content-Type decides: a DIRECT_TYPES type → saved as 01.<ext>;
 * an HTML page of a PLATFORMS site → returned as "page"; anything else → refused.
 */
async function downloadDirect(url: URL, outDir: string): Promise<DirectResult> {
  const signal = AbortSignal.timeout(JOB_TIMEOUT_MS);
  const { response, finalUrl } = await safeFetch(url, signal);

  const type =
    (response.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() ?? "";
  const extension = DIRECT_TYPES[type];

  if (extension) {
    await saveBody(response, path.join(outDir, `01${extension}`));
    return { kind: "saved" };
  }

  await response.body?.cancel();

  const platform = findPlatform(finalUrl.hostname);
  if (platform && type === "text/html")
    return { kind: "page", url: finalUrl, first: platform.first };

  throw new Blocked(
    type === "text/html"
      ? `${finalUrl.hostname} non è nella lista dei siti (PLATFORMS in link.ts)`
      : `tipo di file non ammesso (${type || "sconosciuto"})`,
  );
}

/**
 * Layer 7: fetch() that follows redirects BY HAND (redirect: "manual"), re-checking
 * every hop with assertSafeShape + assertPublicHost. Otherwise a public site could
 * redirect July to a private address. Returns the final response and its URL.
 */
async function safeFetch(
  start: URL,
  signal: AbortSignal,
): Promise<{ response: Response; finalUrl: URL }> {
  let current = start;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertSafeShape(current);
    await assertPublicHost(current.hostname);

    const response = await fetch(current, {
      redirect: "manual",
      signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json,image/*,video/*,audio/*,text/html;q=0.5",
      },
    });

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current);
      if (current.protocol === "http:") current.protocol = "https:";
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Blocked(`il sito risponde con errore ${response.status}`);
    }
    return { response, finalUrl: current };
  }

  throw new Blocked("troppi redirect");
}

/**
 * Streams a response into a file, chunk by chunk, stopping if it goes over MAX_FILE_MB
 * (it doesn't trust the declared size alone). "wx" = fail if the file already exists.
 */
async function saveBody(response: Response, file: string) {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_FILE_MB * MB) {
    await response.body?.cancel();
    throw new Blocked(`file troppo grande (${Math.ceil(declared / MB)} MB)`);
  }
  if (!response.body) throw new Blocked("il sito ha risposto senza contenuto");

  const handle = await open(file, "wx", 0o644);
  const reader = response.body.getReader();
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FILE_MB * MB) {
        await reader.cancel();
        throw new Blocked(`file troppo grande (oltre ${MAX_FILE_MB} MB)`);
      }
      await handle.write(value);
    }
  } finally {
    await handle.close();
  }
}

// ─── Sandbox (layer 5) ───────────────────────────────────────────────────────

/**
 * Runs a program as safely as possible and returns what it printed.
 * The final command is a chain of wrappers, each adding one protection:
 *   nice -n 10          → low CPU priority (the Pi stays responsive)
 *   ionice -c 2 -n 7    → low disk priority
 *   setpriv ... (dropRoot) → run as the powerless july-dl user
 *   bwrap ... (sandboxArgs) → a sandbox that sees almost nothing of the system
 *   command args        → the actual program (yt-dlp, ffprobe, ...)
 * Also kills it after JOB_TIMEOUT_MS, or if watchSize sees the folder grow too big.
 */
async function runSandboxed(
  command: string,
  args: string[],
  jobDir: string,
  watchDir?: string,
): Promise<string> {
  const sandbox = await sandboxWorks();
  if (!sandbox && REQUIRE_SANDBOX) {
    throw new Blocked(
      "sandbox non disponibile: sul Pi lancia `bwrap --ro-bind / / true` per vedere perché",
    );
  }

  const inner = sandbox
    ? [BIN.bwrap, ...sandboxArgs(jobDir), command, ...args]
    : [command, ...args];
  const full = [
    "-n",
    "10",
    BIN.ionice,
    "-c",
    "2",
    "-n",
    "7",
    ...dropRoot(),
    ...inner,
  ];

  const controller = new AbortController();
  const watchdog = watchDir ? watchSize(watchDir, controller) : undefined;

  try {
    const { stdout } = await execFileAsync(BIN.nice, full, {
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: path.join(jobDir, "home"),
        LANG: "C.UTF-8",
      },
      cwd: jobDir,
      timeout: JOB_TIMEOUT_MS,
      killSignal: "SIGKILL",
      signal: controller.signal,
      maxBuffer: 20 * MB,
    });
    return stdout;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Blocked(`download oltre ${MAX_JOB_MB} MB: interrotto`);
    if ((error as { killed?: boolean }).killed)
      throw new Blocked("tempo scaduto (20 minuti)");
    throw error;
  } finally {
    if (watchdog) clearInterval(watchdog);
  }
}

/**
 * bwrap (bubblewrap) options: what the sandboxed program can see.
 *   --ro-bind / /       the whole system, READ-ONLY
 *   --tmpfs /home ...   then hide private folders behind empty fake ones
 *   docker.sock → /dev/null  no way to control Docker (that would mean full control of the Pi)
 *   --bind jobDir       the only writable place: this job's own folder
 *   --unshare-all --share-net  isolated from everything except the network
 *   --die-with-parent   if July dies, the sandboxed program dies too
 *   --clearenv          no environment variables from July (no tokens leaking in)
 */
function sandboxArgs(jobDir: string): string[] {
  const args = ["--ro-bind", "/", "/"];

  for (const dir of ["/home", "/root", "/mnt", "/media", "/srv"]) {
    if (existsSync(dir)) args.push("--tmpfs", dir);
  }
  for (const dir of ["/run/user", "/run/tailscale"]) {
    if (existsSync(dir)) args.push("--tmpfs", dir);
  }
  if (existsSync("/run/docker.sock"))
    args.push("--ro-bind", "/dev/null", "/run/docker.sock");

  args.push(
    "--tmpfs",
    "/tmp",
    "--bind",
    jobDir,
    jobDir,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/local/bin:/usr/bin:/bin",
    "--setenv",
    "HOME",
    path.join(jobDir, "home"),
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--chdir",
    jobDir,
  );
  return args;
}

// Cached result of sandboxWorks: the test runs only once per July start.
let sandboxStatus: Promise<boolean> | undefined;

/**
 * Tests whether bwrap works on this machine by running `true` inside a minimal sandbox.
 * `??=` = assign only if it's still undefined, so the test runs the first time only.
 */
function sandboxWorks(): Promise<boolean> {
  const [command = BIN.bwrap, ...args] = [
    ...dropRoot(),
    BIN.bwrap,
    "--ro-bind",
    "/",
    "/",
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
    "/usr/bin/true",
  ];
  sandboxStatus ??= execFileAsync(command, args, { timeout: 10_000 })
    .then(() => true)
    .catch((error) => {
      console.warn("[link] sandbox bwrap non disponibile:", errorText(error));
      return false;
    });
  return sandboxStatus;
}

/** If July runs as root: the setpriv prefix that switches to the july-dl user. Otherwise nothing. */
function dropRoot(): string[] {
  if (!RUNNING_AS_ROOT) return [];
  return [
    BIN.setpriv,
    "--reuid",
    SANDBOX_USER,
    "--regid",
    SANDBOX_USER,
    "--clear-groups",
  ];
}

/** Every 3 seconds, adds up the file sizes in dir; above MAX_JOB_MB it aborts the download. */
function watchSize(dir: string, controller: AbortController) {
  return setInterval(async () => {
    let total = 0;
    for (const name of await readdir(dir).catch(() => [])) {
      total += (await lstat(path.join(dir, name)).catch(() => null))?.size ?? 0;
    }
    if (total > MAX_JOB_MB * MB) controller.abort();
  }, 3000);
}

// Leftover job folders (from a crash) are deleted once, on the first job after starting.
let leftoversCleaned = false;

/**
 * Creates this job's private folder: job-XXXXXX/ with out/ (the downloads) and
 * home/ (a fake home for the tools). mkdtemp picks a random unique name.
 * Mode 0o700 = only the owner can open it. If July is root, it's given to july-dl.
 */
async function createJobDir(): Promise<string> {
  await mkdir(WORK_DIR, { recursive: true, mode: 0o700 });

  if (!leftoversCleaned) {
    for (const name of await readdir(WORK_DIR)) {
      if (name.startsWith("job-"))
        await rm(path.join(WORK_DIR, name), { recursive: true, force: true });
    }
    leftoversCleaned = true;
  }

  const jobDir = await mkdtemp(path.join(WORK_DIR, "job-"));
  await mkdir(path.join(jobDir, "out"));
  await mkdir(path.join(jobDir, "home"));

  if (RUNNING_AS_ROOT)
    await execFileAsync(BIN.chown, [
      "-R",
      `${SANDBOX_USER}:${SANDBOX_USER}`,
      jobDir,
    ]);
  return jobDir;
}

// ═══════════════════════════════════════════════════════════════════════════
// FILE CHECKS (layer 6)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Checks every downloaded file in name order. Skips hidden and half-finished files
 * (.part, .ytdl...). Returns the good ones as Media, and how many were rejected.
 */
async function collect(
  outDir: string,
  jobDir: string,
): Promise<{ media: Media[]; rejected: number }> {
  const media: Media[] = [];
  let rejected = 0;

  for (const name of (await readdir(outDir)).sort()) {
    if (name.startsWith(".") || /\.(part|ytdl|temp|tmp)$/i.test(name)) continue;
    const item = await inspectFile(path.join(outDir, name), jobDir);
    if (item) media.push(item);
    else rejected++;
    if (media.length >= MAX_ITEMS) break;
  }
  return { media, rejected };
}

/**
 * Decides what a file really is, or undefined if it's not acceptable:
 * right extension, a real non-empty file, readable by ffprobe, and (for images)
 * the right "magic bytes". Never trusts the extension alone.
 */
async function inspectFile(
  file: string,
  jobDir: string,
): Promise<Media | undefined> {
  const ext = path.extname(file).toLowerCase();
  if (!MEDIA_EXT.includes(ext)) return undefined;

  const info = await lstat(file);
  if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_MB * MB)
    return undefined;

  const probe = await runProbe(file, jobDir);
  if (!probe) return undefined;

  const streams = probe.streams ?? [];
  const video = streams.find(
    (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
  );
  const audio = streams.find((s) => s.codec_type === "audio");
  const width = video?.width ?? 0;
  const height = video?.height ?? 0;
  const duration = Math.round(Number(probe.format?.duration) || 0);

  if (PHOTO_EXT.includes(ext) || GIF_EXT.includes(ext)) {
    if (!(await hasImageSignature(file, ext)) || width === 0 || height === 0)
      return undefined;
    if (GIF_EXT.includes(ext))
      return { kind: "animation", file, width, height };
    return photoOrDocument(file, ext, info.size, width, height, jobDir);
  }

  if (VIDEO_EXT.includes(ext) && video && width > 0 && height > 0) {
    return [".mp4", ".m4v", ".mov"].includes(ext)
      ? { kind: "video", file, width, height, duration }
      : { kind: "document", file };
  }

  if (audio && !video) {
    const tags = lowerKeys(probe.format?.tags);
    return {
      kind: "audio",
      file,
      duration,
      title: tags.title,
      performer: tags.artist,
    };
  }

  return undefined;
}

// The parts of ffprobe's JSON output we use.
type ProbeStream = {
  codec_type?: string;
  width?: number;
  height?: number;
  disposition?: { attached_pic?: number };
};
type Probe = {
  streams?: ProbeStream[];
  format?: { duration?: string; tags?: Record<string, string> };
};

/** Runs ffprobe (in the sandbox) to read a file's streams and duration. undefined if it fails. */
async function runProbe(
  file: string,
  jobDir: string,
): Promise<Probe | undefined> {
  try {
    const stdout = await runSandboxed(
      BIN.ffprobe,
      [
        "-v",
        "error",
        "-format_whitelist",
        FORMAT_WHITELIST,
        "-protocol_whitelist",
        "file",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file,
      ],
      jobDir,
    );
    return JSON.parse(stdout) as Probe;
  } catch {
    return undefined;
  }
}

/**
 * Reads the first 12 bytes of the file and checks they match the image format
 * ("magic bytes"): JPEG starts with FF D8 FF, PNG with 89 "PNG", GIF with "GIF8",
 * WebP with "RIFF....WEBP". A renamed .exe fails this check.
 */
async function hasImageSignature(file: string, ext: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
    const head = buffer.subarray(0, bytesRead);
    const ascii = (from: number, to: number) =>
      head.subarray(from, to).toString("latin1");

    if (ext === ".jpg" || ext === ".jpeg")
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (ext === ".png") return ascii(1, 4) === "PNG" && head[0] === 0x89;
    if (ext === ".gif") return ascii(0, 4) === "GIF8";
    if (ext === ".webp")
      return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
    return false;
  } finally {
    await handle.close();
  }
}

/**
 * Photo or document? Telegram's photo limits: ≤ 10 MB, width + height ≤ 10000,
 * sides ratio ≤ 20. Anything bigger is sent as a file. WebP is converted to JPG
 * (in the sandbox) because Telegram doesn't take WebP as a photo.
 */
async function photoOrDocument(
  file: string,
  ext: string,
  size: number,
  width: number,
  height: number,
  jobDir: string,
): Promise<Media> {
  const fits =
    size <= MAX_PHOTO_MB * MB &&
    width + height <= 10_000 &&
    Math.max(width, height) / Math.min(width, height) <= 20;
  if (!fits) return { kind: "document", file };
  if (ext !== ".webp") return { kind: "photo", file };

  const jpg = `${file}.jpg`;
  try {
    await runSandboxed(
      BIN.ffmpeg,
      [
        "-v",
        "error",
        "-format_whitelist",
        "webp_pipe",
        "-protocol_whitelist",
        "file",
        "-i",
        file,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        jpg,
      ],
      jobDir,
    );
    return { kind: "photo", file: jpg };
  } catch {
    return { kind: "document", file };
  }
}

/** The same tags with lowercase names ("Title" → "title"), so lookups always work. */
function lowerKeys(
  tags: Record<string, string> = {},
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(tags).map(([key, value]) => [key.toLowerCase(), value]),
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// SENDING TO TELEGRAM
// ═══════════════════════════════════════════════════════════════════════════

/** true for photos and videos (the only media that can go in an album). */
function isVisual(item: Media): item is VisualMedia {
  return item.kind === "photo" || item.kind === "video";
}

/**
 * Sends all the media. 2+ photos/videos → albums of up to 10 (Telegram's limit);
 * everything else one by one. The caption goes only on the FIRST message sent
 * (takeCaption hands it out once). Returns the ids of the sent messages.
 */
async function deliver(
  api: Api,
  job: Job,
  items: Media[],
  caption: string,
): Promise<number[]> {
  const sent: number[] = [];

  let captionLeft: string | undefined = caption;
  const takeCaption = () => {
    const text = captionLeft;
    captionLeft = undefined;
    return text;
  };

  const visual = items.filter(isVisual);
  const others: Media[] = items.filter((item) => !isVisual(item));

  if (visual.length >= 2) {
    for (let i = 0; i < visual.length; i += 10) {
      const album = visual
        .slice(i, i + 10)
        .map((item) => toAlbumItem(item, takeCaption()));
      const messages = await api.sendMediaGroup(job.chatId, album, {
        message_thread_id: job.threadId,
      });
      sent.push(...messages.map((message) => message.message_id));
    }
  } else {
    others.unshift(...visual);
  }

  for (const item of others)
    sent.push(await sendOne(api, job, item, takeCaption()));
  return sent;
}

/** Turns one photo/video into an album item for sendMediaGroup. */
function toAlbumItem(item: VisualMedia, caption: string | undefined) {
  const file = new InputFile(item.file);
  if (item.kind === "photo") return InputMediaBuilder.photo(file, { caption });
  return InputMediaBuilder.video(file, {
    caption,
    width: item.width,
    height: item.height,
    duration: item.duration,
    supports_streaming: true,
  });
}

/** Sends one media with the right Telegram method for its kind. Returns the message id. */
async function sendOne(
  api: Api,
  job: Job,
  item: Media,
  caption: string | undefined,
): Promise<number> {
  const file = new InputFile(item.file);
  const base = { message_thread_id: job.threadId, caption };

  switch (item.kind) {
    case "photo":
      return (await api.sendPhoto(job.chatId, file, base)).message_id;
    case "video":
      return (
        await api.sendVideo(job.chatId, file, {
          ...base,
          width: item.width,
          height: item.height,
          duration: item.duration,
          supports_streaming: true,
        })
      ).message_id;
    case "animation":
      return (
        await api.sendAnimation(job.chatId, file, {
          ...base,
          width: item.width,
          height: item.height,
        })
      ).message_id;
    case "audio":
      return (
        await api.sendAudio(job.chatId, file, {
          ...base,
          duration: item.duration,
          title: item.title,
          performer: item.performer,
        })
      ).message_id;
    case "document":
      return (
        await api.sendDocument(job.chatId, file, {
          ...base,
          disable_content_type_detection: true,
        })
      ).message_id;
    // `never`: if one day you add a kind to Media and forget it here,
    // TypeScript shows an error on this line. A safety net, it never runs.
    default: {
      const unhandled: never = item;
      throw new Error(`Tipo non gestito: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Copies the sent messages into the 🔗 Link topic of the archive group.
 * Skipped if archiving is off, if there's nothing to copy, or if we're already
 * in the archive group. Failures are only logged: the user already has their media.
 */
async function copyToArchive(
  api: Api,
  fromChatId: number,
  messageIds: number[],
) {
  const groupId = ARCHIVE_GROUP_ID;
  if (!COPY_TO_ARCHIVE || groupId === undefined || messageIds.length === 0)
    return;
  if (fromChatId === groupId) return;

  try {
    const ids = [...messageIds].sort((a, b) => a - b);
    await withTopic(api, groupId, (threadId) =>
      api.copyMessages(groupId, fromChatId, ids, {
        message_thread_id: threadId,
      }),
    );
  } catch (error) {
    console.warn(
      "[link] copia nel gruppo archivio non riuscita:",
      errorText(error),
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 🔗 Link TOPIC
// ═══════════════════════════════════════════════════════════════════════════

// chat id → id of its 🔗 Link topic.
type TopicMap = Record<string, number>;

// The map read from TOPICS_FILE (kept in memory), and the topics being created right now
// (so two links arriving together don't create two topics).
let topics: TopicMap | undefined;
const creating = new Map<number, Promise<number | undefined>>();

/** Reads the topics file once, then uses the memory copy. Missing or broken file → empty map. */
async function loadTopics(): Promise<TopicMap> {
  if (!topics) {
    try {
      topics = JSON.parse(await readFile(TOPICS_FILE, "utf8")) as TopicMap;
    } catch {
      topics = {};
    }
  }
  return topics;
}

/** Saves the map "atomically": write a .tmp file, then rename it over the real one. */
async function saveTopics(map: TopicMap) {
  await mkdir(path.dirname(TOPICS_FILE), { recursive: true });
  const temp = `${TOPICS_FILE}.tmp`;
  await writeFile(temp, JSON.stringify(map, null, 2));
  await rename(temp, TOPICS_FILE);
}

/** The 🔗 Link topic of a chat: known → return it; being created → wait; otherwise create it. */
async function getTopic(api: Api, chatId: number): Promise<number | undefined> {
  const map = await loadTopics();
  const known = map[chatId];
  if (known !== undefined) return known;

  let pending = creating.get(chatId);
  if (!pending) {
    pending = createTopic(api, chatId, map).finally(() =>
      creating.delete(chatId),
    );
    creating.set(chatId, pending);
  }
  return pending;
}

/** Creates the topic on Telegram and saves it. undefined if it fails (e.g. topics are off). */
async function createTopic(
  api: Api,
  chatId: number,
  map: TopicMap,
): Promise<number | undefined> {
  try {
    const topic = await api.createForumTopic(chatId, TOPIC_NAME);
    map[chatId] = topic.message_thread_id;
    await saveTopics(map);
    return topic.message_thread_id;
  } catch (error) {
    console.warn(
      `[link] non riesco a creare il topic in ${chatId}:`,
      errorText(error),
    );
    return undefined;
  }
}

/**
 * Runs an action in the chat's 🔗 Link topic. If Telegram says the topic is gone
 * (deleted or closed by hand), it forgets it, creates a new one and retries once.
 */
async function withTopic<T>(
  api: Api,
  chatId: number,
  action: (threadId: number | undefined) => Promise<T>,
): Promise<T> {
  try {
    return await action(await getTopic(api, chatId));
  } catch (error) {
    const missing =
      error instanceof GrammyError &&
      /thread not found|topic_deleted|topic_closed/i.test(error.description);
    if (!missing) throw error;

    const map = await loadTopics();
    delete map[chatId];
    await saveTopics(map);
    return action(await getTopic(api, chatId));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════════════════

/**
 * A short, readable error for the status message (max 300 characters).
 * Prefers the program's own error output (stderr), and from that the last line
 * containing "error"; strips yt-dlp's "ERROR:" prefix.
 */
function errorText(error: unknown): string {
  if (error instanceof GrammyError) return error.description;

  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text =
    typeof stderr === "string" && stderr.trim() !== ""
      ? stderr
      : error instanceof Error
        ? error.message
        : String(error);

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const errorLine =
    [...lines].reverse().find((line) => /error/i.test(line)) ??
    lines.at(-1) ??
    "errore sconosciuto";
  return errorLine.replace(/^ERROR:\s*/i, "").slice(0, 300);
}
