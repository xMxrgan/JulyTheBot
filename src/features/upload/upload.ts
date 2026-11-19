import { Composer, GrammyError, InlineKeyboard, type Api } from "grammy";
import type { Message, ReactionTypeEmoji } from "grammy/types";
import {
  chown,
  copyFile,
  mkdir,
  rename,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import { basename, dirname, extname, join, parse } from "node:path";
import { ApiDirectory, Directories } from "../../utils";

// ─── Configurazione Utenti e Percorsi ────────────────────────────────────

const ME = Number(process.env.MORGAN_ID);

type UserProfile = {
  folderSuffix: string;
  immichApiKey?: string;
  immichLibraryId?: string;
};

const OTHER_USERS: Record<number, UserProfile> = {
  858705722: {
    folderSuffix: process.env.USER_858705722_FOLDER ?? "858705722",
    immichApiKey: process.env.IMMICH_API_KEY_858705722,
    immichLibraryId: process.env.IMMICH_LIBRARY_ID_858705722,
  },
};

const allowedUsers = [ME, 120075267, 858705722];

function isAllowed(userId: number | undefined): boolean {
  return userId !== undefined && allowedUsers.includes(userId);
}

const archiveId = Number(process.env.ARCHIVE_GROUP_ID);
const ARCHIVE_GROUP_ID =
  Number.isSafeInteger(archiveId) && archiveId !== 0 ? archiveId : undefined;

const STATE_FILE =
  process.env.JULY_STATE_FILE ?? "/mnt/storage/apps/july/upload-state.json";

const IMMICH_URL = process.env.IMMICH_URL?.replace(/\/+$/, "");
const IMMICH_API_KEY = process.env.IMMICH_API_KEY;
const IMMICH_LIBRARY_ID = process.env.IMMICH_LIBRARY_ID;

// Le label devono essere IDENTICHE a quelle in utils.
// `satisfies Directory["label"]`: se in utils `Directories` è dichiarato `as const`,
// l'editor/tsc ti segnala subito una label sbagliata (es. emoji diversa).
// Senza `as const` la label è solo `string` e il controllo non fa nulla (ma compila).
// ⚠️ Bun NON fa type-check a runtime: l'errore lo vedi solo nell'editor o con `tsc`.
const LIBRARY_LABEL = "🏔️ Library" satisfies Directory["label"];
const CINEMA_LABEL = "🎬 Cinema" satisfies Directory["label"];
const LESSONS_LABEL = "🎓 Lessons" satisfies Directory["label"]; // ⚠️ metti la TUA label

const PERSONAL_LABELS = new Set<string>([
  LIBRARY_LABEL,
  "📁 File",
  "📄 File",
  "🗂️ File",
  "📂 File",
]);

type Directory = (typeof Directories)[number];

function resolveTargetDir(
  directory: Directory,
  senderId: number | undefined,
): string {
  if (!senderId || senderId === ME) return directory.directory;

  const isPersonal =
    PERSONAL_LABELS.has(directory.label) ||
    /library|file|doc/i.test(directory.label);
  if (!isPersonal) return directory.directory;

  const profile = OTHER_USERS[senderId];
  const suffix = profile?.folderSuffix ?? String(senderId);
  const cleanBase = directory.directory.replace(/\/+$/, "");
  return `${cleanBase}-${suffix}`;
}

// ─── Il file ricevuto ────────────────────────────────────────────────────

type IncomingFile = {
  kind: "document" | "audio" | "video" | "photo" | "lesson" | "book";
  fileId: string;
  fileUniqueId: string;
  name: string;
  mimeType: string | undefined;
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/heic": ".heic",
  "image/png": ".png",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
};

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

// ─── Smistamento ─────────────────────────────────────────────────────────

const EPISODE_PATTERN = /\bS\d{1,2}\s?E\d{1,3}\b|\b\d{1,2}x\d{2,3}\b/i;
const CAMERA_PATTERN =
  /^(?:(?:IMG|VID|PXL|MVIMG|DSC|DSCN|GOPR|DJI)[_-]?\d|RPReplay)/i;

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


// ─── Indizi per lo smistamento ───────────────────────────────────────────

// Video che un telefono/fotocamera produce davvero.
// .mkv NON c'è: nessun iPhone lo crea, quindi un .mkv non può andare in Library.
const CAMERA_VIDEO_EXTENSIONS = new Set([".mov", ".mp4", ".m4v", ".3gp"]);

// "Firma" dei rilasci di film e serie: risoluzione, sorgente, codec.
// Va testata sul nome "pulito" (vedi wordsOf), per questo "blu ?ray", "web ?dl", "h ?264".
const RELEASE_PATTERN =
  /\b(2160p|1080p|720p|480p|4k|blu ?ray|bdrip|brrip|remux|web ?dl|web ?rip|hdtv|dvdrip|x26[45]|h ?26[45]|hevc|xvid)\b/i;

// Anno tra parentesi, stile Jellyfin/mnamer: "Inception (2010).mkv"
const YEAR_IN_PARENS = /\((19|20)\d{2}\)/;

/**
 * Trasforma il nome in parole separate da spazi, senza estensione.
 * "The.Matrix.1999.1080p_BluRay-x265.mkv" → "The Matrix 1999 1080p BluRay x265"
 * Serve perché per le regex "_" è una lettera: \b non vede il confine in "_1080p_".
 */
function wordsOf(fileName: string): string {
  return parse(fileName).name.replace(/[._-]+/g, " ");
}

/**
 * Library ha senso solo per immagini e per video in formati da telefono/fotocamera.
 * (Prima bastava un qualsiasi "video/*": così anche gli .mkv, che Telegram manda
 * come "video/x-matroska", finivano tra i candidati e il bot chiedeva Library o Cinema.)
 */
function couldGoInLibrary(file: IncomingFile, ext: string): boolean {
  const mime = file.mimeType ?? "";
  if (mime.startsWith("image/")) return true; // screenshot .png, .webp…
  return mime.startsWith("video/") && CAMERA_VIDEO_EXTENSIONS.has(ext);
}

// ─── Modalità Lezioni (bottone a tempo) ──────────────────────────────────
// Il comando /lezioni mostra un bottone: per i prossimi 30 minuti TUTTO quello
// che la cartella Lezioni accetta (le sue estensioni in utils) va in Lezioni.
// Il resto del tempo gli .mkv vanno in Cinema senza chiedere.

const LESSONS_MODE_MINUTES = 30;

// userId → fino a quando la modalità è attiva (timestamp in millisecondi).
// Ogni utente ha la sua: se la attivi tu, i file degli altri non cambiano strada.
// Sta solo in memoria: se il container si riavvia la modalità si spegne,
// e per una finestra di 30 minuti va benissimo così.
const lessonsModeUntil = new Map<number, number>();

/** La modalità lezioni è attiva adesso per questo utente? */
function isLessonsMode(userId: number | undefined): boolean {
  if (userId === undefined) return false;
  const until = lessonsModeUntil.get(userId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  lessonsModeUntil.delete(userId); // scaduta: facciamo pulizia
  return false;
}

/** "15:42" in ora italiana (nel container Docker il fuso di default può essere UTC). */
function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("it-IT", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Rome",
  });
}

/** Testo e bottoni del pannello /lezioni, in base allo stato attuale. */
function lessonsPanel(userId: number): {
  text: string;
  keyboard: InlineKeyboard;
} {
  if (isLessonsMode(userId)) {
    const until = lessonsModeUntil.get(userId) ?? Date.now();
    return {
      text: `🎓 Modalità lezioni ATTIVA fino alle ${formatTime(until)}\nI file che Lezioni accetta (es. .mkv) vanno in ${LESSONS_LABEL}.`,
      keyboard: new InlineKeyboard()
        .text(`➕ Altri ${LESSONS_MODE_MINUTES} min`, "lessons:on")
        .text("⏹️ Spegni", "lessons:off"),
    };
  }
  return {
    text: `🎬 Modalità lezioni spenta: gli .mkv vanno in ${CINEMA_LABEL}.`,
    keyboard: new InlineKeyboard().text(
      `🎓 Attiva per ${LESSONS_MODE_MINUTES} min`,
      "lessons:on",
    ),
  };
}

// ─── Scelta della cartella ───────────────────────────────────────────────

/**
 * Decide in quali cartelle può andare il file.
 * - 1 cartella   → si salva subito, senza chiedere.
 * - più cartelle → il bot ti chiede con i bottoni.
 * L'ordine dei controlli conta: ogni passo vince su quelli dopo.
 */
function candidatesFor(
  file: IncomingFile,
  senderId: number | undefined,
): Directory[] {
  const ext = extname(file.name).toLowerCase();
  const library = Directories.find((r) => r.label === LIBRARY_LABEL);
  const cinema = Directories.find((r) => r.label === CINEMA_LABEL);
  const lessons = Directories.find((r) => r.label === LESSONS_LABEL);

  // 0. Modalità lezioni attiva → Lezioni, per ogni file che Lezioni accetta.
  //    Viene prima di tutto: anche un IMG_1234.MOV registrato a lezione va lì,
  //    SE .mov è tra le estensioni di Lezioni in utils. Sono quelle a decidere.
  if (
    lessons &&
    isLessonsMode(senderId) &&
    lessons.extension.some((e) => e === ext)
  )
    return [lessons];

  // 1. Foto → sempre Library
  if (library && (file.kind === "photo" || PHOTO_EXTENSIONS.has(ext)))
    return [library];

  // 2. Cartelle che accettano questa estensione
  const matches = Directories.filter((r) => r.extension.some((e) => e === ext));

  // 3. Library entra tra i candidati solo se il file può venire da un telefono
  if (library && couldGoInLibrary(file, ext) && !matches.includes(library))
    matches.push(library);

  if (matches.length === 0) return [...Directories];
  if (matches.length === 1) return matches;

  // 4. Nome da fotocamera (IMG_1234.MOV, VID-…) → Library
  if (library && matches.includes(library) && CAMERA_PATTERN.test(file.name))
    return [library];

  // 5. Nome da film/serie (S01E02, 1080p, BluRay, (2010)…) → Cinema
  const words = wordsOf(file.name);
  const looksLikeRelease =
    EPISODE_PATTERN.test(words) ||
    RELEASE_PATTERN.test(words) ||
    YEAR_IN_PARENS.test(file.name);
  if (cinema && matches.includes(cinema) && looksLikeRelease) return [cinema];

  // 6. Restano solo Cinema e Lezioni (il caso tipico del .mkv) → Cinema, senza chiedere.
  //    Le lezioni le mandi con la modalità lezioni attiva (passo 0).
  if (
    cinema &&
    lessons &&
    matches.length === 2 &&
    matches.includes(cinema) &&
    matches.includes(lessons)
  )
    return [cinema];

  // 7. Davvero ambiguo (es. un .mp4 senza nessun indizio): chiedi
  return matches;
}

// ─── Gestione Date e Metadati per Immich (EXIF + mtime) ──────────────────

function isExifArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    typeof value[0] === "object" &&
    value[0] !== null
  );
}

function parseExifDateString(raw: string): Date | undefined {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(
    raw.trim(),
  );
  if (!match) return undefined;
  const [, y, m, d, hh, mm, ss] = match;
  const date = new Date(
    Number(y),
    Number(m) - 1,
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss),
  );
  return Number.isNaN(date.getTime()) ? undefined : date;
}

async function readEmbeddedExifDate(
  filePath: string,
): Promise<Date | undefined> {
  try {
    const proc = Bun.spawn(
      [
        "exiftool",
        "-json",
        "-SubSecDateTimeOriginal",
        "-DateTimeOriginal",
        "-CreationDate",
        "-CreateDate",
        "-TrackCreateDate",
        "-MediaCreateDate",
        filePath,
      ],
      { stdout: "pipe", stderr: "ignore" },
    );

    const output = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return undefined;

    const parsed: unknown = JSON.parse(output);
    if (!isExifArray(parsed) || !parsed[0]) return undefined;

    const meta = parsed[0];
    const rawDate =
      meta.SubSecDateTimeOriginal ??
      meta.DateTimeOriginal ??
      meta.CreationDate ??
      meta.CreateDate ??
      meta.TrackCreateDate ??
      meta.MediaCreateDate;

    if (typeof rawDate === "string" && !rawDate.startsWith("0000:00:00")) {
      return parseExifDateString(rawDate);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function extractFallbackDate(msg: Message, fileName: string): Date | undefined {
  const caption = msg.caption?.trim();
  const text = `${caption ?? ""} ${fileName}`;

  if (caption) {
    const rel =
      /^-?\s*(\d{1,3})\s*(?:d|gg|giorni|days?)(?:\s+fa|\s+ago)?$/i.exec(
        caption,
      );
    if (rel) {
      const days = Number(rel[1]);
      return new Date(Date.now() - days * 86_400_000);
    }

    const itMatch =
      /\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})(?:\s+(\d{1,2})[:.](\d{2}))?\b/.exec(
        caption,
      );
    if (itMatch) {
      const [, d, m, y, hh = "12", mm = "00"] = itMatch;
      return new Date(
        Number(y),
        Number(m) - 1,
        Number(d),
        Number(hh),
        Number(mm),
        0,
      );
    }
  }

  const isoMatch =
    /(?:^|\D)(20\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[ T_-]?([01]\d|2[0-3])[:.]?([0-5]\d)[:.]?([0-5]\d)?)?(?:\D|$)/.exec(
      text,
    );
  if (isoMatch) {
    const [, y, m, d, hh = "12", mm = "00", ss = "00"] = isoMatch;
    return new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss),
    );
  }

  if (msg.forward_origin && "date" in msg.forward_origin) {
    return new Date(msg.forward_origin.date * 1000);
  }

  return undefined;
}

function formatExifDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function stampFileDate(filePath: string, date: Date): Promise<void> {
  const exifStr = formatExifDate(date);
  try {
    const writeProc = Bun.spawn(
      [
        "exiftool",
        "-overwrite_original",
        `-AllDates=${exifStr}`,
        `-DateTimeOriginal=${exifStr}`,
        `-CreateDate=${exifStr}`,
        `-CreationDate=${exifStr}`,
        `-TrackCreateDate=${exifStr}`,
        `-MediaCreateDate=${exifStr}`,
        filePath,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    await writeProc.exited;
  } catch {
    // continua con utimes
  }
  await utimes(filePath, date, date).catch(() => undefined);
}

// Mappa in memoria dei file appena salvati senza EXIF, così con 1 bottone puoi
// cambiarne la data direttamente sul file già salvato in Library!
const recentLibraryFiles = new Map<
  number,
  { path: string; dir: string; senderId: number | undefined }
>();

// ─── Stato su disco (topic creati + file già caricati) ───────────────────

type State = {
  topics: Record<string, number>;
  done: string[];
};

const MAX_DONE = 10_000;
let cachedState: State | undefined;

function isState(value: unknown): value is State {
  if (typeof value !== "object" || value === null) return false;
  return (
    "topics" in value &&
    typeof value.topics === "object" &&
    "done" in value &&
    Array.isArray(value.done)
  );
}

async function loadState(): Promise<State> {
  if (cachedState) return cachedState;
  const file = Bun.file(STATE_FILE);
  const data: unknown = (await file.exists()) ? await file.json() : undefined;
  cachedState = isState(data) ? data : { topics: {}, done: [] };
  return cachedState;
}

async function saveState(): Promise<void> {
  if (!cachedState) return;
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const temporary = `${STATE_FILE}.tmp`;
  await Bun.write(temporary, JSON.stringify(cachedState, null, 2));
  await rename(temporary, STATE_FILE);
}

function doneKeyFor(
  fileUniqueId: string,
  targetDir: string,
  senderId: number | undefined,
): string {
  if (!senderId || senderId === ME) return fileUniqueId;
  return `${senderId}:${targetDir}:${fileUniqueId}`;
}

async function isAlreadyDone(doneKey: string): Promise<boolean> {
  return (await loadState()).done.includes(doneKey);
}

async function markDone(doneKey: string): Promise<void> {
  const state = await loadState();
  state.done.push(doneKey);
  if (state.done.length > MAX_DONE)
    state.done.splice(0, state.done.length - MAX_DONE);
  await saveState();
}

// ─── Topic (solo nel gruppo archivio) ────────────────────────────────────

const topicKey = (chatId: number, directory: Directory) =>
  `${chatId}:${directory.label}`;

const creatingTopics = new Map<string, Promise<number>>();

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
    creatingTopics.delete(key);
  }
}

export async function ensureAllTopics(api: Api, chatId: number): Promise<void> {
  for (const directory of Directories) {
    await getOrCreateTopic(api, chatId, directory);
  }
}

function isTopicGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(error.description)
  );
}

async function inTopic<T>(
  api: Api,
  chatId: number,
  directory: Directory,
  action: (threadId: number) => Promise<T>,
): Promise<T> {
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

function threadOf(msg: Message): number | undefined {
  return msg.is_topic_message ? msg.message_thread_id : undefined;
}

// ─── Spostamento file ────────────────────────────────────────────────────

function isErrnoError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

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

async function freePath(dir: string, name: string): Promise<string> {
  const { name: stem, ext } = parse(name);
  let candidate = join(dir, name);
  for (let i = 1; await Bun.file(candidate).exists(); i++) {
    candidate = join(dir, `${stem} (${i})${ext}`);
  }
  return candidate;
}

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

// ─── Immich ──────────────────────────────────────────────────────────────

async function scanImmich(
  senderId: number | undefined,
): Promise<string | undefined> {
  if (!IMMICH_URL) return undefined;

  const isMe = !senderId || senderId === ME;
  const apiKey = isMe ? IMMICH_API_KEY : OTHER_USERS[senderId]?.immichApiKey;
  const libraryId = isMe
    ? IMMICH_LIBRARY_ID
    : OTHER_USERS[senderId]?.immichLibraryId;

  if (!apiKey || !libraryId) return undefined;

  try {
    const response = await fetch(
      `${IMMICH_URL}/api/libraries/${libraryId}/scan`,
      {
        method: "POST",
        headers: { "x-api-key": apiKey },
      },
    );
    return response.ok
      ? undefined
      : `⚠️ Caricato in ${LIBRARY_LABEL}, ma Immich ha risposto HTTP ${response.status}`;
  } catch {
    return `⚠️ Caricato in ${LIBRARY_LABEL}, ma Immich non è raggiungibile (lo importerà alla prossima scansione)`;
  }
}

// ─── Coda degli upload ───────────────────────────────────────────────────
// grammY gestisce gli aggiornamenti UNO ALLA VOLTA. Se il gestore aspetta la fine
// di un upload grosso (la Bot API scarica tutto il file, poi lo spostiamo), tutto il
// resto resta fermo: bottoni, comandi, altri file. Un tap su "🎓 Attiva" arrivava
// in ritardo e i file mandati prima venivano smistati con la modalità ancora spenta.
// Per questo gli upload vanno in coda e girano in background, uno dopo l'altro
// (uno alla volta, così il Pi non si sovraccarica).
// La cartella invece si decide SUBITO, quando arriva il file (vedi l'handler).

let uploadQueue: Promise<void> = Promise.resolve();

function enqueueUpload(work: () => Promise<void>): void {
  uploadQueue = uploadQueue
    .then(work)
    .catch((error) => console.error("[upload]", error));
}

/** Per lo spegnimento gentile: aspetta che gli upload in coda finiscano. */
export function waitForUploads(): Promise<void> {
  return uploadQueue;
}

// ─── La pipeline ─────────────────────────────────────────────────────────

const inProgress = new Set<string>();

async function react(
  api: Api,
  chatId: number,
  messageId: number,
  status: "working" | "done",
): Promise<void> {
  const emojis: ReactionTypeEmoji["emoji"][] =
    status === "working" ? ["👀"] : ["👍"];
  for (const emoji of emojis) {
    try {
      await api.setMessageReaction(chatId, messageId, [
        { type: "emoji", emoji },
      ]);
      return;
    } catch {
      // Prova l'emoji successiva
    }
  }
}

/** Tutto il lavoro per un file di cui conosciamo già la cartella. */
async function processUpload(
  api: Api,
  msg: Message,
  directory: Directory,
): Promise<void> {
  const file = extractFile(msg);
  if (!file) return;

  const chatId = msg.chat.id;
  const senderId = msg.from?.id;
  const isLibrary = directory.label === LIBRARY_LABEL;
  const targetDir = resolveTargetDir(directory, senderId);
  const key = doneKeyFor(file.fileUniqueId, targetDir, senderId);

  const replyHere = {
    message_thread_id: threadOf(msg),
    reply_parameters: {
      message_id: msg.message_id,
      allow_sending_without_reply: true,
    },
  };

  if (isLibrary && file.kind !== "document") {
    await api.sendMessage(
      chatId,
      `❌ Inviato come ${file.kind === "photo" ? "foto compressa" : "video compresso"}: Telegram ha rimosso i metadati.\n📎 Rimandalo come File per caricarlo in ${LIBRARY_LABEL}.`,
      replyHere,
    );
    return;
  }

  if (inProgress.has(key)) return;

  // Se il file era già in `done`, ma sul disco NON esiste più (perché l'hai cancellato
  // per rifare il test), lo lasciamo ricaricare tranquillamente!
  const expectedPath = join(targetDir, file.name);
  if ((await isAlreadyDone(key)) && (await Bun.file(expectedPath).exists())) {
    await api.sendMessage(
      chatId,
      `ℹ️ ${file.name} è già stato caricato (usa /resetuploads se vuoi forzare il ricaricamento).`,
      replyHere,
    );
    return;
  }

  inProgress.add(key);
  try {
    await react(api, chatId, msg.message_id, "working");

    // 1. Chiedi alla Bot API locale dove ha salvato il file.
    const info = await api.getFile(file.fileId);
    if (!info.file_path)
      throw new Error("Telegram non ha restituito il percorso del file");

    const src = info.file_path.replace(
      "/var/lib/telegram-bot-api",
      ApiDirectory,
    );

    // 2. Sposta il file in una posizione di staging nella cartella di destinazione.
    await mkdir(targetDir, { recursive: true });
    const destination = await freePath(targetDir, file.name);
    const staging = join(targetDir, `.${basename(destination)}.staging`);

    await moveFile(src, staging);
    await adoptFolderOwner(staging, targetDir);

    // 3. Controllo data per Library:
    let missingExifAndDate = false;
    if (isLibrary) {
      const exifDate = await readEmbeddedExifDate(staging);
      const fallbackDate = extractFallbackDate(msg, file.name);

      if (msg.caption && fallbackDate) {
        // Hai scritto una data esplicita nella caption (es. "3d" o "10/11/2026")
        await stampFileDate(staging, fallbackDate);
      } else if (exifDate) {
        // Ha già la data EXIF originale dell'iPhone: allineiamo l'mtime del file
        await utimes(staging, exifDate, exifDate).catch(() => undefined);
      } else if (fallbackDate) {
        // Data trovata nel nome del file o messaggio inoltrato
        await stampFileDate(staging, fallbackDate);
      } else {
        // Immagine scaricata da internet senza EXIF e senza data nel nome/caption
        missingExifAndDate = true;
      }
      await adoptFolderOwner(staging, targetDir);
    }

    // 4. Rinomina il file al suo nome definitivo nella cartella
    await rename(staging, destination);

    // 5. Avvia la scansione Immich
    if (isLibrary) {
      const immichWarning = await scanImmich(senderId);
      if (immichWarning) {
        await api.sendMessage(chatId, immichWarning, replyHere);
      }
    }

    // 6. Copia nel gruppo archivio SOLO se il file l'hai mandato tu (ME).
    //    Se la copia non riesce, il file è già al suo posto: non facciamo
    //    fallire tutto l'upload, avvisiamo e basta.
    if (ARCHIVE_GROUP_ID !== undefined && senderId === ME) {
      const groupId = ARCHIVE_GROUP_ID;
      try {
        await inTopic(api, groupId, directory, (threadId) =>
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

    // 7. Spunta ☑️ sul file
    await react(api, chatId, msg.message_id, "done");
    await markDone(key);

    // 8. Se il file non aveva NESSUNA data (scaricato da internet senza EXIF),
    //    è già stato caricato ma ti offriamo i bottoni per retrodatarlo al volo!
    if (missingExifAndDate) {
      recentLibraryFiles.set(msg.message_id, {
        path: destination,
        dir: targetDir,
        senderId,
      });
      const kb = new InlineKeyboard()
        .text("Oggi ✓", `setdate:${msg.message_id}:0`)
        .text("Ieri", `setdate:${msg.message_id}:1`)
        .text("2 gg fa", `setdate:${msg.message_id}:2`)
        .row()
        .text("3 gg fa", `setdate:${msg.message_id}:3`)
        .text("4 gg fa", `setdate:${msg.message_id}:4`)
        .text("1 sett fa", `setdate:${msg.message_id}:7`);

      await api.sendMessage(
        chatId,
        `📅 *${basename(destination)}* non aveva data EXIF. Caricata a oggi — se l'hai scaricata giorni fa, tocca qui per spostarla su Immich:`,
        { ...replyHere, reply_markup: kb, parse_mode: "Markdown" },
      );
    }
  } catch (error) {
    console.error("Upload fallito:", error);
    const reason = error instanceof Error ? error.message : String(error);
    await api
      .sendMessage(chatId, `❌ ${file.name}: ${reason}`, replyHere)
      .catch(() => undefined);
  } finally {
    inProgress.delete(key);
  }
}

async function askDirectory(
  api: Api,
  msg: Message,
  file: IncomingFile,
  candidates: readonly Directory[],
): Promise<void> {
  const keyboard = new InlineKeyboard();
  candidates.forEach((entry, index) => {
    keyboard.text(entry.label, `up:${Directories.indexOf(entry)}`);
    if (index % 2 === 1) keyboard.row();
  });

  await api.sendMessage(msg.chat.id, `🤔 Dove va ${file.name}?`, {
    message_thread_id: threadOf(msg),
    reply_parameters: { message_id: msg.message_id },
    reply_markup: keyboard,
  });
}

// ─── Handler ─────────────────────────────────────────────────────────────

export const upload = new Composer();

// /resetuploads: svuota la memoria dei file già caricati, utile quando fai test.
upload.command("resetuploads", async (ctx, next) => {
  if (!isAllowed(ctx.from?.id)) return next();
  const state = await loadState();
  state.done = [];
  await saveState();
  await ctx.reply("♻️ Lista dei file caricati azzerata: ora puoi rimandarli.");
});

upload.command("topics", async (ctx, next) => {
  if (ctx.from?.id !== ME) return next();

  if (ARCHIVE_GROUP_ID === undefined) {
    await ctx.reply("❌ ARCHIVE_GROUP_ID non è impostato nel .env");
    return;
  }

  try {
    await ensureAllTopics(ctx.api, ARCHIVE_GROUP_ID);
    await ctx.reply(
      `✅ ${ARCHIVE_GROUP_ID}: ${Directories.map((r) => r.label).join(", ")}`,
    );
  } catch (error) {
    const reason =
      error instanceof GrammyError ? error.description : String(error);
    await ctx.reply(`❌ ${ARCHIVE_GROUP_ID}: ${reason}`);
  }
});

// /lezioni: pannello con il bottone della modalità lezioni (30 min)
upload.command("lezioni", async (ctx, next) => {
  const userId = ctx.from?.id;
  if (userId === undefined || !isAllowed(userId)) return next();

  const { text, keyboard } = lessonsPanel(userId);
  await ctx.reply(text, { reply_markup: keyboard });
});

// Bottoni del pannello: "lessons:on" attiva (o allunga), "lessons:off" spegne
upload.callbackQuery(/^lessons:(on|off)$/, async (ctx) => {
  const userId = ctx.from.id;
  if (!isAllowed(userId)) {
    await ctx.answerCallbackQuery();
    return;
  }

  const turnOn = ctx.match[1] === "on";
  if (turnOn) {
    // Se è già attiva allunga dalla scadenza attuale, altrimenti parte da adesso.
    // (Una scadenza vecchia è nel passato, quindi Math.max sceglie "adesso".)
    const start = Math.max(Date.now(), lessonsModeUntil.get(userId) ?? 0);
    lessonsModeUntil.set(userId, start + LESSONS_MODE_MINUTES * 60_000);
  } else {
    lessonsModeUntil.delete(userId);
  }

  // Se il tap arriva tardi Telegram rifiuta la risposta ("query is too old"):
  // la modalità è già cambiata, quindi ignoriamo l'errore e aggiorniamo il pannello.
  await ctx
    .answerCallbackQuery({
      text: turnOn ? "🎓 Modalità lezioni attiva" : "🎬 Si torna a Cinema",
    })
    .catch(() => undefined);

  // Aggiorna lo stesso messaggio con lo stato nuovo (niente messaggi in più)
  const { text, keyboard } = lessonsPanel(userId);
  await ctx
    .editMessageText(text, { reply_markup: keyboard })
    .catch(() => undefined);
});

upload
  .chatType("private")
  .on(
    ["message:document", "message:audio", "message:video", "message:photo"],
    async (ctx, next) => {
      if (!isAllowed(ctx.from.id)) return next();

      const file = extractFile(ctx.msg);
      if (!file) return next();

      // Serve sapere chi manda il file: la modalità lezioni è per utente.
      const candidates = candidatesFor(file, ctx.from.id);
      const [only] = candidates;
      if (!only) return next();

      if (candidates.length === 1) {
        // La cartella è già decisa (adesso, con lo stato attuale della modalità lezioni):
        // l'upload va in coda e il gestore finisce subito, così il bot resta reattivo.
        const msg = ctx.msg;
        enqueueUpload(() => processUpload(ctx.api, msg, only));
      } else {
        await askDirectory(ctx.api, ctx.msg, file, candidates);
      }
    },
  );

upload.callbackQuery(/^up:(\d+)$/, async (ctx) => {
  if (!isAllowed(ctx.from.id)) {
    await ctx.answerCallbackQuery();
    return;
  }

  const directory = Directories[Number(ctx.match[1])];
  if (!directory) {
    await ctx.answerCallbackQuery({
      text: "Cartella non più valida: rimanda il file.",
      show_alert: true,
    });
    return;
  }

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

  await ctx.answerCallbackQuery({ text: `Salvo in ${directory.label}` });
  await ctx.deleteMessage().catch(() => undefined);
  enqueueUpload(() => processUpload(ctx.api, original, directory));
});

// Bottone per retrodatare un'immagine scaricata da internet già salvata in Library
upload.callbackQuery(/^setdate:(\d+):(\d+)$/, async (ctx) => {
  if (!isAllowed(ctx.from.id)) {
    await ctx.answerCallbackQuery();
    return;
  }

  const msgId = Number(ctx.match[1]);
  const daysAgo = Number(ctx.match[2]);
  const entry = recentLibraryFiles.get(msgId);

  if (!entry || !(await Bun.file(entry.path).exists())) {
    await ctx.answerCallbackQuery({
      text: "File non più in cache.",
      show_alert: true,
    });
    await ctx.deleteMessage().catch(() => undefined);
    return;
  }

  if (daysAgo > 0) {
    const newDate = new Date(Date.now() - daysAgo * 86_400_000);
    // Rinominiamo temporaneamente il file cambiando nome (aggiungendo la data)
    // così Immich lo rielabora subito come nuovo file con la nuova data EXIF!
    const { dir, name: stem, ext } = parse(entry.path);
    const datePrefix = newDate.toISOString().slice(0, 10);
    const renamedPath = await freePath(dir, `${datePrefix}_${stem}${ext}`);

    await stampFileDate(entry.path, newDate);
    await rename(entry.path, renamedPath);
    await adoptFolderOwner(renamedPath, entry.dir);
    await scanImmich(entry.senderId);
  }

  recentLibraryFiles.delete(msgId);
  await ctx.answerCallbackQuery({
    text:
      daysAgo === 0
        ? "Data lasciata a oggi"
        : `Data impostata a ${daysAgo} gg fa!`,
  });
  await ctx.deleteMessage().catch(() => undefined);
});
