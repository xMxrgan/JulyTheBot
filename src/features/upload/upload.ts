import { Composer, GrammyError, InlineKeyboard, type Api } from "grammy";
import type { Message, ReactionTypeEmoji } from "grammy/types";
// Funzioni per lavorare con i file sul disco (versioni "await")
import {
  chown,
  copyFile,
  mkdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
// Funzioni per lavorare con i percorsi ("/cartella/nome.ext")
import { basename, dirname, extname, join, parse } from "node:path";
// ApiDirectory: dove la Bot API locale salva i file scaricati, visto dal bot.
// Directories: l'elenco delle cartelle di destinazione (label, percorso, estensioni).
import { ApiDirectory, Directories } from "./destinations";

// ─── Utenti e configurazione ─────────────────────────────────────────────
// TODO TEMPORARY, it has to be auth by a db soon
const ME = Number(process.env.MORGAN_ID);

const isUserAllowed=(userId: number | undefined)  =>{
  return userId === ME
}

// Il gruppo "archivio" dove July copia i tuoi file, un topic per cartella.
// Se nel .env manca o non è un numero valido → undefined, e l'archivio è spento.
const archiveGroupId = Number(process.env.ARCHIVE_GROUP_ID);

// Il file JSON dove July ricorda topic creati e file già caricati
const STATE_FILE =
  process.env.JULY_STATE_FILE ?? "/mnt/storage/apps/july/upload-state.json";

// Le label delle cartelle speciali: devono essere IDENTICHE a quelle in utils.
// `satisfies` fa controllare all'editor (o a `tsc`) che la label esista davvero,
// ma solo se in utils `Directories` è dichiarato `as const`.
const CINEMA_LABEL = "🎬 Cinema" satisfies Directory["label"];
const LESSONS_LABEL = "🎓 Lessons" satisfies Directory["label"];

// Il tipo di una voce di Directories (label, directory, extension)
type Directory = (typeof Directories)[number];

// ─── Il file ricevuto ────────────────────────────────────────────────────
// Un file in formato unico, qualunque sia il tipo di messaggio Telegram
type IncomingFile = {
  kind: "document" | "audio" | "video" | "photo" | "lesson" | "book";
  fileId: string; // per scaricarlo dalla Bot API
  fileUniqueId: string; // identico per lo stesso file, anche se mandato due volte
  name: string; // nome già "ripulito" da safeName
  mimeType: string | undefined; // es. "video/mp4"
};

// Estensione da usare quando il file arriva senza nome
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
 * Un nome sicuro da usare sul disco.
 * - basename: tiene solo il nome (un "../../etc/x" diventa "x");
 * - sostituisce caratteri di controllo e "\" con "_";
 * - toglie i punti iniziali (niente file nascosti tipo ".bashrc").
 * Se non resta niente: "tipo-timestamp.ext", es. "photo-1731000000000.jpg".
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
 * Tira fuori il file dal messaggio (documento, audio, video o foto)
 * e lo restituisce come IncomingFile. undefined se il messaggio non ha un file.
 * Per le foto Telegram manda più dimensioni: prendiamo l'ultima, la più grande.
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

// ─── Smistamento: gli indizi nel nome e nel tipo ─────────────────────────

// Episodio di una serie: "S01E02", "S1 E2", "1x02"
const EPISODE_PATTERN = /\bS\d{1,2}\s?E\d{1,3}\b|\b\d{1,2}x\d{2,3}\b/i;

// Nome tipico di una fotocamera o di un telefono:
// IMG_1234, VID-…, PXL_ (Pixel), MVIMG, DSC/DSCN, GOPR (GoPro), DJI, RPReplay (registrazione schermo iPhone)
const CAMERA_PATTERN =
  /^(?:(?:IMG|VID|PXL|MVIMG|DSC|DSCN|GOPR|DJI)[_-]?\d|RPReplay)/i;

// Estensioni che sono sempre foto → sempre Library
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

// La "firma" di film e serie scaricati: risoluzione, sorgente, codec.
// Si usa sul nome passato da wordsOf (con spazi), per questo "blu ?ray", "web ?dl", "h ?264".
const RELEASE_PATTERN =
  /\b(2160p|1080p|720p|480p|4k|blu ?ray|bdrip|brrip|remux|web ?dl|web ?rip|hdtv|dvdrip|x26[45]|h ?26[45]|hevc|xvid)\b/i;

// Anno tra parentesi, come nei nomi di Jellyfin e mnamer: "Inception (2010).mkv"
const YEAR_IN_PARENS = /\((19|20)\d{2}\)/;

/**
 * Il nome senza estensione, con ".", "_" e "-" trasformati in spazi.
 * "The.Matrix.1999.1080p_BluRay-x265.mkv" → "The Matrix 1999 1080p BluRay x265"
 * Serve perché per le regex "_" conta come lettera: \b non vedrebbe "1080p" in "_1080p_".
 */
function wordsOf(fileName: string): string {
  return parse(fileName).name.replace(/[._-]+/g, " ");
}

// ─── Modalità Lezioni (a tempo) ──────────────────────────────────────────
// Quando è attiva per un utente, tutto ciò che la cartella Lezioni accetta
// (le sue estensioni in utils) va in Lezioni, per un tempo limitato.
// Il resto del tempo i .mkv vanno in Cinema senza chiedere.

// Durata della modalità, in minuti
const LESSONS_MODE_MINUTES = 30;

// userId → fino a quando la modalità è attiva (timestamp in millisecondi).
// Ogni utente ha la sua. Sta solo in memoria: se July si riavvia, la modalità si spegne.
const lessonsModeUntil = new Map<number, number>();

/** La modalità lezioni è attiva adesso per questo utente? Se è scaduta, la cancella. */
function isLessonsMode(userId: number | undefined): boolean {
  if (userId === undefined) return false;
  const until = lessonsModeUntil.get(userId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  lessonsModeUntil.delete(userId); // scaduta: facciamo pulizia
  return false;
}

/** Un orario in formato "15:42", sempre in ora italiana. */
function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("it-IT", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Rome",
  });
}

// ─── Scelta della cartella ───────────────────────────────────────────────

/**
 * Le cartelle in cui può andare il file.
 *  - 1 cartella   → si salva subito, senza chiedere;
 *  - più cartelle → July chiede con i bottoni.
 * I controlli sono in ordine di priorità: il primo che decide, vince.
 */
function candidatesFor(
  file: IncomingFile,
  senderId: number | undefined,
): Directory[] {
  const ext = extname(file.name).toLowerCase(); // es. ".mkv"
  const cinema = Directories.find((r) => r.label === CINEMA_LABEL);
  const lessons = Directories.find((r) => r.label === LESSONS_LABEL);

  // 0. Modalità lezioni attiva e Lezioni accetta questa estensione → Lezioni.
  //    Vince su tutto: anche un IMG_1234.MOV va lì, se .mov è tra le estensioni di Lezioni.
  if (
    lessons &&
    isLessonsMode(senderId) &&
    lessons.extension.some((e) => e === ext)
  )
    return [lessons];


  // 2. Tutte le cartelle che accettano questa estensione
  const matches = Directories.filter((r) => r.extension.some((e) => e === ext));

  // Nessuna cartella accetta l'estensione → proponile tutte; una sola → è quella
  if (matches.length === 0) return [...Directories];
  if (matches.length === 1) return matches;

  // 5. Nome da film o serie (S01E02, 1080p, BluRay, "(2010)"…) → Cinema
  const words = wordsOf(file.name);
  const looksLikeRelease =
    EPISODE_PATTERN.test(words) ||
    RELEASE_PATTERN.test(words) ||
    YEAR_IN_PARENS.test(file.name);
  if (cinema && matches.includes(cinema) && looksLikeRelease) return [cinema];

  // 6. Restano solo Cinema e Lezioni (il caso tipico del .mkv) → Cinema, senza chiedere.
  //    Le lezioni passano dal punto 0, con la modalità lezioni attiva.
  if (
    cinema &&
    lessons &&
    matches.length === 2 &&
    matches.includes(cinema) &&
    matches.includes(lessons)
  )
    return [cinema];

  // 7. Davvero ambiguo (es. un .mp4 senza indizi nel nome) → chiedi
  return matches;
}

// ─── Date ed EXIF (solo per Library, così Immich mette le foto al giorno giusto) ──

/** Controlla che l'output di exiftool sia una lista non vuota di oggetti. */
function isExifArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    typeof value[0] === "object" &&
    value[0] !== null
  );
}

// ─── Stato su disco (topic creati + file già caricati) ───────────────────

type State = {
  topics: Record<string, number>; // "chatId:label" → id del topic nel gruppo archivio
  done: string[]; // chiavi dei file già caricati (vedi doneKeyFor)
};

// Quanti file ricordare al massimo: oltre, i più vecchi vengono dimenticati
const MAX_DONE = 10_000;

// Lo stato letto dal disco, tenuto in memoria dopo la prima lettura
let cachedState: State | undefined;

/** Controlla che il JSON letto dal disco abbia davvero la forma di uno State. */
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
 * Lo stato: la prima volta lo legge dal disco, poi usa la copia in memoria.
 * Se il file non esiste o è rovinato, parte da uno stato vuoto.
 */
async function loadState(): Promise<State> {
  if (cachedState) return cachedState;
  const file = Bun.file(STATE_FILE);
  const data: unknown = (await file.exists()) ? await file.json() : undefined;
  cachedState = isState(data) ? data : { topics: {}, done: [] };
  return cachedState;
}

/**
 * Salva lo stato su disco in modo "atomico": scrive prima un file .tmp e poi lo rinomina.
 * Così, anche se il Pi si spegne a metà scrittura, il file vero non resta mai mezzo scritto.
 */
async function saveState(): Promise<void> {
  if (!cachedState) return;
  await mkdir(dirname(STATE_FILE), { recursive: true });
  const temporary = `${STATE_FILE}.tmp`;
  await Bun.write(temporary, JSON.stringify(cachedState, null, 2));
  await rename(temporary, STATE_FILE);
}

/**
 * La chiave che identifica un upload già fatto.
 * - Tuoi file: basta l'id univoco del file.
 * - Altri utenti: "mittente:cartella:id", così lo stesso file mandato da due persone
 *   (o nella cartella di un'altra persona) non viene scambiato per un doppione.
 */
function doneKeyFor(
  fileUniqueId: string,
  targetDir: string,
  senderId: number | undefined,
): string {
  if (!senderId || senderId === ME) return fileUniqueId;
  return `${senderId}:${targetDir}:${fileUniqueId}`;
}

/** Questo upload è già stato fatto? */
async function isAlreadyDone(doneKey: string): Promise<boolean> {
  return (await loadState()).done.includes(doneKey);
}

/** Segna l'upload come fatto e salva. Oltre MAX_DONE, toglie i più vecchi. */
async function markDone(doneKey: string): Promise<void> {
  const state = await loadState();
  state.done.push(doneKey);
  if (state.done.length > MAX_DONE)
    state.done.splice(0, state.done.length - MAX_DONE);
  await saveState();
}

// ─── Topic del gruppo archivio ───────────────────────────────────────────

// La chiave con cui lo stato ricorda un topic: "chatId:label"
const topicKey = (chatId: number, directory: Directory) =>
  `${chatId}:${directory.label}`;

// Topic in fase di creazione. Se due file arrivano insieme, il secondo aspetta
// la creazione del primo invece di creare un secondo topic con lo stesso nome.
const creatingTopics = new Map<string, Promise<number>>();

/**
 * L'id del topic di una cartella nel gruppo archivio. In ordine:
 *  1. già salvato nello stato → usa quello;
 *  2. in creazione proprio ora → aspetta quella creazione;
 *  3. altrimenti → crea il topic su Telegram e lo salva nello stato.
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
    creatingTopics.delete(key); // finita (bene o male): non è più "in creazione"
  }
}

/** Crea, se mancano, i topic di TUTTE le cartelle (usato da /topics). */
export async function ensureAllTopics(api: Api, chatId: number): Promise<void> {
  for (const directory of Directories) {
    await getOrCreateTopic(api, chatId, directory);
  }
}

/** true se l'errore di Telegram significa "questo topic non esiste più". */
function isTopicGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(error.description)
  );
}mm

/**
 * Esegue un'azione dentro il topic di una cartella.
 * Se il topic è stato cancellato a mano dal gruppo: lo dimentica, lo ricrea
 * e riprova l'azione una volta. Qualsiasi altro errore viene rilanciato.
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

/** Il topic in cui sta il messaggio (per rispondere nello stesso posto), o undefined. */
const threadOf=(msg: Message)=> {
  return msg.is_topic_message ? msg.message_thread_id : undefined;
}

// ─── Spostamento file ────────────────────────────────────────────────────

/** true se l'errore è un errore di sistema con un codice (es. "EXDEV", "EPERM"). */
function isErrnoError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Sposta un file.
 * - Sullo stesso disco: rename, istantaneo.
 * - Tra dischi diversi (errore EXDEV): copia in un file ".part" nascosto,
 *   lo rinomina col nome giusto e solo alla fine cancella l'originale.
 *   Così a destinazione non compare mai un file copiato a metà.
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
 * Un percorso libero nella cartella: se "foto.jpg" esiste già, prova
 * "foto (1).jpg", "foto (2).jpg"… così non sovrascrive mai niente.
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
 * Dà al file lo stesso proprietario della cartella, così Nextcloud, Immich & co.
 * lo possono leggere. Se il sistema non lo permette (EPERM) avvisa nel log e va avanti.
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

// ─── Coda degli upload ───────────────────────────────────────────────────
// grammY gestisce i messaggi UNO ALLA VOLTA. Se l'handler aspettasse la fine di un
// upload grosso, tutto il resto (bottoni, comandi, altri file) resterebbe fermo.
// Per questo l'handler decide SUBITO la cartella, mette il lavoro in coda e finisce:
// la coda esegue gli upload in background, uno dopo l'altro, senza sovraccaricare il Pi.

// La coda è una catena di Promise: ogni nuovo lavoro parte quando finisce il precedente
let uploadQueue: Promise<void> = Promise.resolve();

/**
 * Aggiunge un lavoro in fondo alla coda.
 * Il .catch() fa sì che un upload fallito non blocchi quelli dopo.
 */
function enqueueUpload(work: () => Promise<void>): void {
  uploadQueue = uploadQueue
    .then(work)
    .catch((error) => console.error("[upload]", error));
}

/** Per lo spegnimento pulito: una Promise che finisce quando la coda è vuota. */
export function waitForUploads(): Promise<void> {
  return uploadQueue;
}

// ─── La pipeline ─────────────────────────────────────────────────────────

// Upload in corso adesso: se lo stesso file arriva di nuovo mentre lo stiamo
// ancora salvando, il doppione viene ignorato.
const inProgress = new Set<string>();

/**
 * Mette una reazione sul tuo messaggio: 👀 = ci sto lavorando, 👍 = fatto.
 * Prova le emoji della lista in ordine finché una va (oggi ce n'è una per stato).
 * Se nessuna riesce, pazienza: è solo un segnale visivo.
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
      // Prova l'emoji successiva
    }
  }
}

/**
 * Tutto il lavoro per un file di cui la cartella è già decisa.
 * Gira dentro la coda (vedi enqueueUpload), mai direttamente nell'handler.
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

  // Opzioni per rispondere al messaggio del file, nello stesso topic.
  // allow_sending_without_reply: se nel frattempo hai cancellato il messaggio, risponde comunque.
  const replyHere = {
    message_thread_id: threadOf(msg),
    reply_parameters: {
      message_id: msg.message_id,
      allow_sending_without_reply: true,
    },
  };

  // 1. Chiedi alla Bot API locale dove ha salvato il file.
  //    Il percorso è quello "visto" dalla Bot API (/var/lib/telegram-bot-api/…):
  //    lo traduciamo nella stessa cartella vista dal bot (ApiDirectory).
  const info = await api.getFile(file.fileId);
  if (!info.file_path)
    throw new Error("Telegram non ha restituito il percorso del file");

  const src = info.file_path.replace(
    "/var/lib/telegram-bot-api",
    ApiDirectory,
  );

  // 6. Copia nel gruppo archivio, SOLO per i file mandati da te.
  //    Se la copia fallisce, il file è comunque al suo posto: lo scriviamo nel log e basta.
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
  // Un Composer è un "pezzo" di bot: index.ts lo collega con bot.use(upload).
  // Ogni handler, se l'utente non è ammesso, chiama next(): passa il messaggio
  // agli handler successivi invece di rispondere.

   const upload = new Composer();

  // /resetuploads: svuota la memoria dei file già caricati (utile quando fai prove)
  upload.command("resetuploads", async (ctx, next) => {
    if (!isUserAllowed(ctx.from?.id)) return next();
    const state = await loadState();
    state.done = [];
    await saveState();
    await ctx.reply("♻️ Lista dei file caricati azzerata: ora puoi rimandarli.");
  });

  // /topics (solo tu): crea nel gruppo archivio i topic mancanti, uno per cartella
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

  // Un file in chat privata (documento, audio, video o foto): il punto di partenza di tutto
  upload
    .chatType("private")
    .on(
      ["message:document", "message:audio", "message:video", "message:photo"],
      async (ctx, next) => {
        if (!isUserAllowed(ctx.from.id)) return next();

        const file = extractFile(ctx.msg);
        if (!file) return next();

        // La cartella si decide ADESSO, con lo stato attuale della modalità lezioni
        // (che è per utente, per questo serve l'id del mittente)
        const candidates = candidatesFor(file, ctx.from.id);
        const [only]= candidates;
        if (!only) return next();

        if (candidates.length === 1) {
          // Cartella decisa: l'upload va in coda e l'handler finisce subito
          const msg = ctx.msg;
          enqueueUpload(() => processUpload(ctx.api, msg, only));
        }
      },
    );

  // Bottone "up:<n>" premuto nella domanda "Dove va…?"
  upload.callbackQuery(/^up:(\d+)$/, async (ctx) => {
    if (!isUserAllowed(ctx.from.id)) {
      await ctx.answerCallbackQuery(); // chiude la "rotellina" del bottone, senza fare nulla
      return;
    }

    // La cartella scelta (n = posizione in Directories)
    const directory = Directories[Number(ctx.match[1])];
    if (!directory) {
      await ctx.answerCallbackQuery({
        text: "Cartella non più valida: rimanda il file.",
        show_alert: true,
      });
      return;
    }

    // La domanda era una risposta al file: da lì ritroviamo il messaggio originale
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

    // Conferma, cancella la domanda e metti l'upload in coda
    await ctx.answerCallbackQuery({ text: `Salvo in ${directory.label}` });
    await ctx.deleteMessage().catch(() => undefined);
    enqueueUpload(() => processUpload(ctx.api, original, directory));
  });
}
