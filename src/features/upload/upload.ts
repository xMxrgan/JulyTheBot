/**
 * upload.ts — you send July a file, July puts it in the right folder on the Pi.
 *
 * The journey of a file:
 *   1. you send a document / audio / video / photo in the private chat
 *   2. extractFile reads it from the message (any type → one IncomingFile shape)
 *   3. candidatesFor decides the folder from the extension and clues in the name
 *      (1 folder → go; several → ask you with buttons)
 *   4. the upload goes into a queue (enqueueUpload), so the bot stays responsive
 *   5. processUpload finds where the local Bot API saved the file, moves it into
 *      the folder, and copies your message into the "archive" Telegram group
 *
 * ⚠️ WORK IN PROGRESS — THIS FILE DOESN'T COMPILE RIGHT NOW. It came this way from
 * the "WIP: upload rewrite" commit on the better-upload branch. Look for the ⚠️ notes:
 *   - line with `}mm` (a typo)
 *   - processUpload stops halfway: steps 2–5 (move the file, set owner, mark done…)
 *     are missing, so the helpers moveFile, freePath, adoptFolderOwner, markDone,
 *     isAlreadyDone, reactionEmoji and isExifArray are never used
 *   - the handlers (the "Handler" section) ended up INSIDE processUpload, so
 *     `upload` is never exported and index.ts can't import it
 */
import { Composer, GrammyError, InlineKeyboard, type Api } from "grammy";
import type { Message, ReactionTypeEmoji } from "grammy/types";
// Functions to work with files on disk (the "await" versions)
import {
  chown,
  copyFile,
  mkdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
// Functions to work with paths ("/folder/name.ext")
import { basename, dirname, extname, join, parse } from "node:path";
// ApiDirectory: where the local Bot API saves downloaded files, as seen by the bot.
// Directories: the list of destination folders (label, path, extensions).
import { ApiDirectory, Directories } from "./destinations";

// ─── Users and settings ──────────────────────────────────────────────────
// TODO TEMPORARY, it has to be auth by a db soon
// Your Telegram ID, from .env (MORGAN_ID). Only you can upload, for now.
const ME = Number(process.env.MORGAN_ID);

// true if this person may upload. Only you, for now; later the database will decide.
const isUserAllowed=(userId: number | undefined)  =>{
  return userId === ME
}

// The "archive" group where July copies your files, one topic per folder.
// ⚠️ The intent is "if .env doesn't have it → undefined → archive off". But
// Number(undefined) is NaN, not undefined, so the `archiveGroupId !== undefined`
// checks below are always true. link.ts does it right: `Number(...) || undefined`.
const archiveGroupId = Number(process.env.ARCHIVE_GROUP_ID);

// The JSON file where July remembers the topics it created and the files already uploaded
const STATE_FILE =
  process.env.JULY_STATE_FILE ?? "/mnt/storage/apps/july/upload-state.json";

// The labels of the special folders: they must be IDENTICAL to those in destinations.ts.
// `satisfies` makes the editor (or `tsc`) check that the label really exists,
// which works because `Directories` is declared `as const` there.
const CINEMA_LABEL = "🎬 Cinema" satisfies Directory["label"];
const LESSONS_LABEL = "🎓 Lessons" satisfies Directory["label"];

// The type of one entry of Directories ({ label, directory, extension })
type Directory = (typeof Directories)[number];

// ─── The received file ───────────────────────────────────────────────────
// A file in a single shape, whatever kind of Telegram message it came in
type IncomingFile = {
  kind: "document" | "audio" | "video" | "photo" | "lesson" | "book";
  fileId: string; // to download it from the Bot API
  fileUniqueId: string; // the same for the same file, even if sent twice
  name: string; // name already "cleaned" by safeName
  mimeType: string | undefined; // e.g. "video/mp4"
};

// Extension to use when the file arrives without a name
const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/heic": ".heic",
  "image/png": ".png",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
};

/**
 * A name that's safe to use on disk.
 * - basename: keeps only the name (a "../../etc/x" becomes "x");
 * - replaces control characters and "\" with "_";
 * - removes leading dots (no hidden files like ".bashrc").
 * If nothing is left: "kind-timestamp.ext", e.g. "photo-1731000000000.jpg".
 */
function safeName(
  kind: IncomingFile["kind"],
  fileName: string | undefined,
  mimeType: string | undefined,
): string {
  const cleaned = basename(fileName ?? "")
    .replace(/[\u0000-\u001f\\]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (cleaned) return cleaned;
  const extension = (mimeType && EXTENSION_BY_MIME[mimeType]) ?? "";
  return `${kind}-${Date.now()}${extension}`;
}

/**
 * Pulls the file out of the message (document, audio, video or photo)
 * and returns it as an IncomingFile. undefined if the message has no file.
 * For photos Telegram sends several sizes: we take the last one, the largest.
 */
function extractFile(msg: Message): IncomingFile | undefined {
  if (msg.document) {
    const { file_id, file_unique_id, file_name, mime_type } = msg.document;
    return {
      kind: "document",
      fileId: file_id,
      fileUniqueId: file_unique_id,
      name: safeName("document", file_name, mime_type),
      mimeType: mime_type,
    };
  }
  if (msg.audio) {
    const { file_id, file_unique_id, file_name, mime_type } = msg.audio;
    return {
      kind: "audio",
      fileId: file_id,
      fileUniqueId: file_unique_id,
      name: safeName("audio", file_name, mime_type),
      mimeType: mime_type,
    };
  }
  if (msg.video) {
    const { file_id, file_unique_id, file_name, mime_type } = msg.video;
    return {
      kind: "video",
      fileId: file_id,
      fileUniqueId: file_unique_id,
      name: safeName("video", file_name, mime_type),
      mimeType: mime_type,
    };
  }
  if (msg.photo) {
    const largest = msg.photo.at(-1);
    if (!largest) return undefined;
    return {
      kind: "photo",
      fileId: largest.file_id,
      fileUniqueId: largest.file_unique_id,
      name: safeName("photo", undefined, "image/jpeg"),
      mimeType: "image/jpeg",
    };
  }
  return undefined;
}

// ─── Sorting: the clues in the name and the type ─────────────────────────

// A series episode: "S01E02", "S1 E2", "1x02"
const EPISODE_PATTERN = /\bS\d{1,2}\s?E\d{1,3}\b|\b\d{1,2}x\d{2,3}\b/i;

// The typical name a camera or phone gives a file:
// IMG_1234, VID-…, PXL_ (Pixel), MVIMG, DSC/DSCN, GOPR (GoPro), DJI, RPReplay (iPhone screen recording)
// (Not used anywhere yet.)
const CAMERA_PATTERN =
  /^(?:(?:IMG|VID|PXL|MVIMG|DSC|DSCN|GOPR|DJI)[_-]?\d|RPReplay)/i;

// Extensions that are always photos → always Library (not used anywhere yet)
const PHOTO_EXTENSIONS = new Set([
  ".heic",
  ".heif",
  ".jpg",
  ".jpeg",
  ".dng",
  ".raw",
  ".cr2",
  ".nef",
  ".arw",
]);

// The "signature" of downloaded movies and series: resolution, source, codec.
// It's used on the name returned by wordsOf (with spaces), hence "blu ?ray", "web ?dl", "h ?264".
const RELEASE_PATTERN =
  /\b(2160p|1080p|720p|480p|4k|blu ?ray|bdrip|brrip|remux|web ?dl|web ?rip|hdtv|dvdrip|x26[45]|h ?26[45]|hevc|xvid)\b/i;

// Year in brackets, as in Jellyfin and mnamer names: "Inception (2010).mkv"
const YEAR_IN_PARENS = /\((19|20)\d{2}\)/;

/**
 * The name without extension, with ".", "_" and "-" turned into spaces.
 * "The.Matrix.1999.1080p_BluRay-x265.mkv" → "The Matrix 1999 1080p BluRay x265"
 * Needed because for regexes "_" counts as a letter: \b wouldn't see "1080p" in "_1080p_".
 */
function wordsOf(fileName: string): string {
  return parse(fileName).name.replace(/[._-]+/g, " ");
}

// ─── Lessons mode (timed) ────────────────────────────────────────────────
// When it's on for a user, everything the Lessons folder accepts
// (its extensions in destinations.ts) goes to Lessons, for a limited time.
// The rest of the time .mkv files go to Cinema without asking.
// (Nothing turns it on yet: a command that calls lessonsModeUntil.set(...) is still to write.)

// How long the mode lasts, in minutes
const LESSONS_MODE_MINUTES = 30;

// userId → until when the mode is on (timestamp in milliseconds).
// Each user has their own. Memory only: if July restarts, the mode turns off.
const lessonsModeUntil = new Map<number, number>();

/** Is lessons mode on right now for this user? If it has expired, it deletes it. */
function isLessonsMode(userId: number | undefined): boolean {
  if (userId === undefined) return false;
  const until = lessonsModeUntil.get(userId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  lessonsModeUntil.delete(userId); // expired: clean up
  return false;
}

/** A time in "15:42" format, always in Italian time. (Not used anywhere yet.) */
function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("it-IT", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Rome",
  });
}

// ─── Choosing the folder ─────────────────────────────────────────────────

/**
 * The folders the file could go to.
 *  - 1 folder   → saved straight away, without asking;
 *  - more folders → July asks with buttons.
 * The checks are in priority order: the first one that decides, wins.
 * (The step numbers jump 0, 2, 5, 6, 7 because some steps were removed.)
 */
function candidatesFor(
  file: IncomingFile,
  senderId: number | undefined,
): Directory[] {
  const ext = extname(file.name).toLowerCase(); // e.g. ".mkv"
  const cinema = Directories.find((r) => r.label === CINEMA_LABEL);
  const lessons = Directories.find((r) => r.label === LESSONS_LABEL);

  // 0. Lessons mode on and Lessons accepts this extension → Lessons.
  //    Beats everything: even an IMG_1234.MOV goes there, if .mov is among Lessons' extensions.
  if (
    lessons &&
    isLessonsMode(senderId) &&
    lessons.extension.some((e) => e === ext)
  )
    return [lessons];


  // 2. Every folder that accepts this extension
  const matches = Directories.filter((r) => r.extension.some((e) => e === ext));

  // No folder accepts the extension → offer them all; exactly one → that's it
  if (matches.length === 0) return [...Directories];
  if (matches.length === 1) return matches;

  // 5. A movie or series name (S01E02, 1080p, BluRay, "(2010)"…) → Cinema
  const words = wordsOf(file.name);
  const looksLikeRelease =
    EPISODE_PATTERN.test(words) ||
    RELEASE_PATTERN.test(words) ||
    YEAR_IN_PARENS.test(file.name);
  if (cinema && matches.includes(cinema) && looksLikeRelease) return [cinema];

  // 6. Only Cinema and Lessons are left (the typical .mkv case) → Cinema, without asking.
  //    Lessons go through step 0, with lessons mode on.
  if (
    cinema &&
    lessons &&
    matches.length === 2 &&
    matches.includes(cinema) &&
    matches.includes(lessons)
  )
    return [cinema];

  // 7. Really ambiguous (e.g. an .mp4 with no clues in the name) → ask
  return matches;
}

// ─── Dates and EXIF (Library only, so Immich puts photos on the right day) ──

/**
 * Checks that exiftool's output is a non-empty list of objects.
 * `value is ...` = a "type guard": after `if (isExifArray(x))`, TypeScript knows x's type.
 * (Not used yet: the EXIF step is one of the missing ones.)
 */
function isExifArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    typeof value[0] === "object" &&
    value[0] !== null
  );
}

// ─── State on disk (topics created + files already uploaded) ─────────────

// What July saves on disk, so it survives restarts.
type State = {
  topics: Record<string, number>; // "chatId:label" → id of the topic in the archive group
  done: string[]; // keys of the files already uploaded (see doneKeyFor)
};

// Max number of files to remember: beyond that, the oldest are forgotten
const MAX_DONE = 10_000;

// The state read from disk, kept in memory after the first read
let cachedState: State | undefined;

/** Checks that the JSON read from disk really has the shape of a State. */
function isState(value: unknown): value is State {
  if (typeof value !== "object" || value === null) return false;
  return (
    "topics" in value &&
    typeof value.topics === "object" &&
    "done" in value &&
    Array.isArray(value.done)
  );
}

/**
 * The state: the first time it reads it from disk, then it uses the copy in memory.
 * If the file doesn't exist or is damaged, it starts from an empty state.
 */
async function loadState(): Promise<State> {
  if (cachedState) return cachedState;
  const file = Bun.file(STATE_FILE);
  const data: unknown = (await file.exists()) ? await file.json() : undefined;
  cachedState = isState(data) ? data : { topics: {}, done: [] };
  return cachedState;
}

/**
 * Saves the state to disk "atomically": first it writes a .tmp file, then renames it.
 * That way, even if the Pi switches off mid-write, the real file is never half-written
 * (a rename is all-or-nothing).
 */
async function saveState(): Promise<void> {
  if (!cachedState) return;
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const temporary = `${STATE_FILE}.tmp`;
  await Bun.write(temporary, JSON.stringify(cachedState, null, 2));
  await rename(temporary, STATE_FILE);
}

/**
 * The key that identifies an upload already done.
 * - Your files: the file's unique id is enough.
 * - Other users: "sender:folder:id", so the same file sent by two people
 *   (or into another person's folder) isn't mistaken for a duplicate.
 */
function doneKeyFor(
  fileUniqueId: string,
  targetDir: string,
  senderId: number | undefined,
): string {
  if (!senderId || senderId === ME) return fileUniqueId;
  return `${senderId}:${targetDir}:${fileUniqueId}`;
}

/** Has this upload already been done? */
async function isAlreadyDone(doneKey: string): Promise<boolean> {
  return (await loadState()).done.includes(doneKey);
}

/** Marks the upload as done and saves. Beyond MAX_DONE, it removes the oldest. */
async function markDone(doneKey: string): Promise<void> {
  const state = await loadState();
  state.done.push(doneKey);
  if (state.done.length > MAX_DONE)
    state.done.splice(0, state.done.length - MAX_DONE);
  await saveState();
}

// ─── Topics of the archive group ─────────────────────────────────────────

// The key the state uses to remember a topic: "chatId:label"
const topicKey = (chatId: number, directory: Directory) =>
  `${chatId}:${directory.label}`;

// Topics being created right now. If two files arrive together, the second one waits
// for the first one's creation instead of creating a second topic with the same name.
const creatingTopics = new Map<string, Promise<number>>();

/**
 * The id of a folder's topic in the archive group. In order:
 *  1. already saved in the state → use that;
 *  2. being created right now → wait for that creation;
 *  3. otherwise → create the topic on Telegram and save it in the state.
 */
async function getOrCreateTopic(
  api: Api,
  chatId: number,
  directory: Directory,
): Promise<number> {
  const key = topicKey(chatId, directory);

  const saved = (await loadState()).topics[key];
  if (saved !== undefined) return saved;

  const pending = creatingTopics.get(key);
  if (pending) return pending;

  const creation = (async () => {
    const topic = await api.createForumTopic(chatId, directory.label);
    const state = await loadState();
    state.topics[key] = topic.message_thread_id;
    await saveState();
    return topic.message_thread_id;
  })();

  creatingTopics.set(key, creation);
  try {
    return await creation;
  } finally {
    creatingTopics.delete(key); // finished (well or badly): no longer "being created"
  }
}

/** Creates, if missing, the topics of ALL the folders (used by /topics). */
export async function ensureAllTopics(api: Api, chatId: number): Promise<void> {
  for (const directory of Directories) {
    await getOrCreateTopic(api, chatId, directory);
  }
}

/** true if Telegram's error means "this topic doesn't exist anymore". */
function isTopicGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(error.description)
  );
}mm
// ⚠️ The line above is `}mm`: the "mm" is a typo that stops the file compiling. Delete it.

/**
 * Runs an action inside a folder's topic.
 * If the topic was deleted by hand from the group: it forgets it, creates it again
 * and retries the action once. Any other error is thrown again.
 * <T> = a "generic": whatever type `action` returns, this function returns too.
 */
const destinationTopic=async<T> (
  api: Api,
  chatId: number,
  directory: Directory,
  action: (threadId: number) => Promise<T>,
)=> {
  const threadId = await getOrCreateTopic(api, chatId, directory);
  try {
    return await action(threadId);
  } catch (error) {
    if (!isTopicGone(error)) throw error;
    const state = await loadState();
    delete state.topics[topicKey(chatId, directory)];
    await saveState();
    return action(await getOrCreateTopic(api, chatId, directory));
  }
}

/** The topic the message is in (to reply in the same place), or undefined. */
const threadOf=(msg: Message)=> {
  return msg.is_topic_message ? msg.message_thread_id : undefined;
}

// ─── Moving files ────────────────────────────────────────────────────────

/** true if the error is a system error with a code (e.g. "EXDEV", "EPERM"). */
function isErrnoError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Moves a file.
 * - On the same disk: rename, instant.
 * - Between different disks (error EXDEV): copies into a hidden ".part" file,
 *   renames it to the right name and only at the end deletes the original.
 *   That way a half-copied file never shows up at the destination.
 */
async function moveFile(src: string, destination: string): Promise<void> {
  try {
    await rename(src, destination);
  } catch (error) {
    if (!isErrnoError(error) || error.code !== "EXDEV") throw error;

    const temporary = join(
      dirname(destination),
      `.${basename(destination)}.part`,
    );
    await copyFile(src, temporary);
    await rename(temporary, destination);
    await unlink(src);
  }
}

/**
 * A free path in the folder: if "photo.jpg" already exists, it tries
 * "photo (1).jpg", "photo (2).jpg"… so it never overwrites anything.
 */
async function freePath(dir: string, name: string): Promise<string> {
  const { name: stem, ext } = parse(name);
  let candidate = join(dir, name);
  for (let i = 1; await Bun.file(candidate).exists(); i++) {
    candidate = join(dir, `${stem} (${i})${ext}`);
  }
  return candidate;
}

/**
 * Gives the file the same owner as the folder, so Nextcloud, Immich & co.
 * can read it. If the system doesn't allow it (EPERM) it warns in the log and goes on.
 */
async function adoptFolderOwner(file: string, dir: string): Promise<void> {
  const { uid, gid } = await stat(dir);
  try {
    await chown(file, uid, gid);
  } catch (error) {
    if (!isErrnoError(error) || error.code !== "EPERM") throw error;
    console.warn(
      `chown di ${file} non permesso: resta il proprietario attuale`,
    );
  }
}

// ─── Upload queue ────────────────────────────────────────────────────────
// grammY handles messages ONE AT A TIME. If the handler waited for a big upload
// to finish, everything else (buttons, commands, other files) would be stuck.
// That's why the handler decides the folder RIGHT AWAY, puts the work in the queue and ends:
// the queue runs the uploads in the background, one after the other, without overloading the Pi.

// The queue is a chain of Promises: each new job starts when the previous one ends
let uploadQueue: Promise<void> = Promise.resolve();

/**
 * Adds a job at the end of the queue.
 * The .catch() makes sure a failed upload doesn't block the ones after it.
 */
function enqueueUpload(work: () => Promise<void>): void {
  uploadQueue = uploadQueue
    .then(work)
    .catch((error) => console.error("[upload]", error));
}

/** For a clean shutdown: a Promise that resolves when the queue is empty. (Not called yet.) */
export function waitForUploads(): Promise<void> {
  return uploadQueue;
}

// ─── The pipeline ────────────────────────────────────────────────────────

// Uploads in progress right now: if the same file arrives again while we're still
// saving it, the duplicate is ignored. (Not used yet.)
const inProgress = new Set<string>();

/**
 * Puts a reaction on your message: 👀 = working on it, 👍 = done.
 * Tries the emojis in the list in order until one works (today there's one per status).
 * If none works, never mind: it's only a visual signal. (Not called yet.)
 */
const reactionEmoji = async(
  api: Api,
  chatId: number,
  messageId: number,
  status: "working" | "done",
) =>{
  const emojis: ReactionTypeEmoji["emoji"][] =
    status === "working" ? ["👀"] : ["👍"];
  for (const emoji of emojis) {
    try {
      await api.setMessageReaction(chatId, messageId, [
        { type: "emoji", emoji },
      ]);
      return;
    } catch {
      // Try the next emoji
    }
  }
}

/**
 * All the work for a file whose folder is already decided.
 * Runs inside the queue (see enqueueUpload), never directly in the handler.
 *
 * ⚠️ Incomplete: it goes from step 1 straight to step 6. Steps 2–5 (check for
 * duplicates, move the file with moveFile/freePath, adoptFolderOwner, markDone,
 * reactions) are missing, so right now NO file actually reaches its folder.
 */
async function processUpload(
  api: Api,
  msg: Message,
  directory: Directory,
): Promise<void> {
  const file = extractFile(msg);
  if (!file) return;

  const chatId = msg.chat.id;
  const senderId = msg.from?.id;

  // Options to reply to the file's message, in the same topic.
  // allow_sending_without_reply: if you deleted the message in the meantime, it replies anyway.
  const replyHere = {
    message_thread_id: threadOf(msg),
    reply_parameters: {
      message_id: msg.message_id,
      allow_sending_without_reply: true,
    },
  };

  // 1. Ask the local Bot API where it saved the file.
  //    The path is the one "seen" by the Bot API (/var/lib/telegram-bot-api/…):
  //    we translate it into the same folder as seen by the bot (ApiDirectory).
  const info = await api.getFile(file.fileId);
  if (!info.file_path)
    throw new Error("Telegram non ha restituito il percorso del file");

  const src = info.file_path.replace(
    "/var/lib/telegram-bot-api",
    ApiDirectory,
  );

  // ⚠️ Steps 2–5 are missing here (see the note above processUpload).

  // 6. Copy into the archive group, ONLY for files sent by you.
  //    If the copy fails, the file is in its place anyway: we just write it in the log.
  if (archiveGroupId !== undefined && senderId === ME) {
    const groupId = archiveGroupId;
    try {
      await destinationTopic(api, groupId, directory, (threadId) =>
        api.copyMessage(groupId, chatId, msg.message_id, {
          message_thread_id: threadId,
        }),
      );
    } catch (error) {
      console.warn(
        `[upload] copia nel gruppo archivio non riuscita: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ─── Handler ─────────────────────────────────────────────────────────────
  // ⚠️ Everything from here to the end is INSIDE processUpload (its closing "}"
  // is the very last line of the file). It should be outside, at the top level,
  // with `export const upload`, so index.ts can import it.
  //
  // A Composer is a "piece" of bot: index.ts plugs it in with bot.use(upload).
  // Each handler, if the user isn't allowed, calls next(): it passes the message
  // on to the following handlers instead of answering.

   const upload = new Composer();

  // /resetuploads: empties the memory of files already uploaded (handy when testing)
  upload.command("resetuploads", async (ctx, next) => {
    if (!isUserAllowed(ctx.from?.id)) return next();
    const state = await loadState();
    state.done = [];
    await saveState();
    await ctx.reply("♻️ Lista dei file caricati azzerata: ora puoi rimandarli.");
  });

  // /topics (only you): creates the missing topics in the archive group, one per folder
  upload.command("topics", async (ctx, next) => {
    if (ctx.from?.id !== ME) return next();

    if (archiveGroupId === undefined) {
      await ctx.reply("❌ archiveGroupId non è impostato nel .env");
      return;
    }

    try {
      await ensureAllTopics(ctx.api, archiveGroupId);
      await ctx.reply(
        `✅ ${archiveGroupId}: ${Directories.map((r) => r.label).join(", ")}`,
      );
    } catch (error) {
      const reason =
        error instanceof GrammyError ? error.description : String(error);
      await ctx.reply(`❌ ${archiveGroupId}: ${reason}`);
    }
  });

  // A file in the private chat (document, audio, video or photo): where everything starts
  upload
    .chatType("private")
    .on(
      ["message:document", "message:audio", "message:video", "message:photo"],
      async (ctx, next) => {
        if (!isUserAllowed(ctx.from.id)) return next();

        const file = extractFile(ctx.msg);
        if (!file) return next();

        // The folder is decided NOW, with the current state of lessons mode
        // (which is per user, that's why it needs the sender's id)
        const candidates = candidatesFor(file, ctx.from.id);
        const [only]= candidates;
        if (!only) return next();

        if (candidates.length === 1) {
          // Folder decided: the upload goes in the queue and the handler ends straight away
          const msg = ctx.msg;
          enqueueUpload(() => processUpload(ctx.api, msg, only));
        }
        // ⚠️ With 2+ candidates nothing happens: the "Where does this go?" question with buttons is missing.
      },
    );

  // Button "up:<n>" pressed in the "Where does this go…?" question
  upload.callbackQuery(/^up:(\d+)$/, async (ctx) => {
    if (!isUserAllowed(ctx.from.id)) {
      await ctx.answerCallbackQuery(); // stops the button's loading spinner, without doing anything
      return;
    }

    // The chosen folder (n = position in Directories)
    const directory = Directories[Number(ctx.match[1])];
    if (!directory) {
      await ctx.answerCallbackQuery({
        text: "Cartella non più valida: rimanda il file.",
        show_alert: true,
      });
      return;
    }

    // The question was a reply to the file: from there we find the original message
    const question = ctx.callbackQuery.message;
    const original =
      question && "reply_to_message" in question
        ? question.reply_to_message
        : undefined;
    if (!original) {
      await ctx.answerCallbackQuery({
        text: "Non trovo più il file: rimandalo.",
        show_alert: true,
      });
      return;
    }

    // Confirm, delete the question and put the upload in the queue
    await ctx.answerCallbackQuery({ text: `Salvo in ${directory.label}` });
    await ctx.deleteMessage().catch(() => undefined);
    enqueueUpload(() => processUpload(ctx.api, original, directory));
  });
}
