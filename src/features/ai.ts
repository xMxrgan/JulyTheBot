// features/ai.ts
// July the assistant: you write a message, a small AI model on the Pi answers.
//
// How it works, in short:
// 1. a text message arrives from a known person (see USERS), in a private chat
// 2. buildMessages prepares instructions, memories, recent conversation and the new message
// 3. askModel sends everything to Ollama (the program that runs the model) and waits
// 4. the answer goes to Telegram and is added to the current conversation
//
// ⚠️ Not active right now: index.ts doesn't register it (no bot.use(ai)), and it
// imports getUser/User from "./users", a file that no longer exists in src/features/.
// To bring it back, point that import at the users code in src/core/users/.

import { Composer, type Context } from "grammy";
import { $ } from "bun"; // $`command` runs a shell command on the Pi
// ⚠️ "./users" doesn't exist (see the note at the top): this line fails to compile.
import { getUser, type User } from "./users";
import { loadFacts } from "./memory";

// ---------- Settings (can be changed from the .env file on the Pi) ----------

// Ollama's address on the internal "llm" network: no internet, reachable only from the Pi
const OLLAMA_URL = process.env.OLLAMA_URL || "http://10.89.0.10:11434";
// Which AI model Ollama runs (it must already be downloaded with `ollama pull`).
const MODEL = process.env.AI_MODEL || "qwen3:4b";
// Immich (the photo server), used only for the photo questions below.
const IMMICH_URL = process.env.IMMICH_URL || "http://127.0.0.1:2283";

// How many exchanges (question + answer) July keeps in the current conversation
const MAX_TURNS = 10;

// Words that mean a question about the server: if the message contains at least one,
// July attaches the server's current status. Add the words you usually use here.
// (They're Italian because you talk to July in Italian.)
const SERVER_WORDS = [
  "server",
  "pi",
  "raspberry",
  "ram",
  "disco",
  "spazio",
  "ssd",
  "temperatura",
  "caldo",
  "scalda",
  "container",
  "docker",
  "servizi",
  "cpu",
  "jellyfin",
  "immich",
  "navidrome",
  "nextcloud",
  "vaultwarden",
  "audiobookshelf",
  "tailscale",
  "ollama",
];

// Words that mean a question about photos (only used if the person has an Immich key)
const PHOTO_WORDS = ["foto", "video", "immich", "album"];

// ---------- Current conversation (RAM only) ----------

// A message the way Ollama wants it: who speaks (role) and what they say (content).
//   system = instructions for the model, user = the person, assistant = July
type Message = { role: "system" | "user" | "assistant"; content: string };

// For each Telegram ID, the latest messages exchanged. Emptied when July restarts.
const conversations = new Map<number, Message[]>();

// ---------- Data July can attach to the question ----------

// Splits a text into lowercase words: "Il Pi scalda?" becomes ["il", "pi", "scalda", ""]
// The regex /[^\p{L}\p{N}]+/u means: cut wherever there's something that isn't a letter
// or a digit (\p{L} = a letter in any language, so accented letters count; u = Unicode mode).
function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
}

// true if the text contains at least one word from the list (whole words: "pi" won't match "pizza")
function containsAny(text: string, list: string[]): boolean {
  return wordsOf(text).some((word) => list.includes(word));
}

// The server's current status. Each line is a command you'd run yourself in the terminal:
// .nothrow() stops a failed command from breaking everything, .text() returns what it prints.
async function serverStatus(): Promise<string> {
  const uptime = await $`uptime -p`.nothrow().text(); // how long it's been on
  const ram = await $`free -h`.nothrow().text(); // RAM used and free
  const disk = await $`df -h /mnt/storage`.nothrow().text(); // space on the SSD
  const containers = await $`docker ps -a --format '{{.Names}}: {{.Status}}'`
    .nothrow()
    .text(); // status of the containers

  // The Pi writes the temperature in thousandths of a degree: "52350" means 52.35 °C
  const milliDegrees = await Bun.file(
    "/sys/class/thermal/thermal_zone0/temp",
  ).text();
  const degrees = Math.round(Number(milliDegrees) / 1000);

  const lines = [
    `Uptime: ${uptime.trim()}`,
    `Temperatura CPU: ${degrees} °C`,
    `RAM:\n${ram.trim()}`,
    `SSD (/mnt/storage):\n${disk.trim()}`,
    `Container:\n${containers.trim()}`,
  ];
  return lines.join("\n"); // one line under the other
}

// PREPARED for people with an Immich key: how many photos and videos they have.
// The key belongs to that person, so Immich returns only THEIR data.
// Returns "" (nothing to attach) if Immich answers with an error.
async function photoSummary(immichKey: string): Promise<string> {
  try {
    const response = await fetch(`${IMMICH_URL}/api/assets/statistics`, {
      headers: { "x-api-key": immichKey },
    });
    if (!response.ok) return "";
    const stats = (await response.json()) as { images: number; videos: number };
    return `Foto di questa persona su Immich: ${stats.images} foto e ${stats.videos} video.`;
  } catch {
    return ""; // Immich unreachable: answer without this data
  }
}

// Decides which data to attach. THIS is where people are kept apart:
// the model only sees what this function returns for whoever is writing.
//   admin + a server word        → the server status
//   has an Immich key + photo word → their photo numbers
//   anything else                 → nothing ("")
async function extraDataFor(user: User, text: string): Promise<string> {
  if (user.role === "admin" && containsAny(text, SERVER_WORDS)) {
    return "Stato attuale del server:\n" + (await serverStatus());
  }
  if (user.immichKey && containsAny(text, PHOTO_WORDS)) {
    return await photoSummary(user.immichKey);
  }
  return "";
}

// Current date and time in Italian, with the weekday (e.g. "giovedì 4 dicembre 2026 alle ore 18:44")
function nowText(): string {
  return new Date().toLocaleString("it-IT", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------- The prompt ----------

// Fixed instructions for the model (the "system prompt"). They stay the same from one
// message to the next (they only change when the memories change), so Ollama reuses
// them without reprocessing them: faster answers on the Pi.
// They're written in Italian because the model has to answer in Italian.
function buildSystemPrompt(user: User, facts: string[]): string {
  const parts: string[] = [];

  parts.push(
    `Sei July, l'assistente personale di ${user.name} in stile Jarvis: pratico, conciso, attento ai dettagli. Giri in privato su un Raspberry Pi 5 di casa.`,
  );
  parts.push("Rispondi in italiano, in modo breve e diretto, senza markdown.");

  if (user.role === "admin") {
    parts.push(
      `${user.name} è l'amministratore. Per le domande sul server usa solo i dati in "Stato attuale del server"; se un dato manca, dillo.`,
    );
  } else {
    parts.push("Non hai accesso al server né ai dati di altre persone.");
  }

  // General knowledge yes, invented data no: without this distinction the model refuses even history questions
  parts.push(
    "Per le domande generali (storia, scienza, cultura, consigli) rispondi con le tue conoscenze, anche su temi delicati, in modo informativo. Se non sei sicuro di un dettaglio, dillo.",
  );
  parts.push(
    "I dati personali e quelli del server usali solo se ti vengono forniti nel messaggio: se mancano, dillo invece di inventarli. Non puoi mandare promemoria né eseguire azioni: se te lo chiedono, dillo chiaramente.",
  );

  if (facts.length > 0) {
    const list = facts.map((fact) => `- ${fact}`).join("\n");
    parts.push(
      `Cose che ${user.name} ti ha chiesto di ricordare. Usale per personalizzare risposte e piccoli compiti (liste, messaggi, piani, consigli), senza elencarle se non te lo chiede:\n${list}`,
    );
  }

  return parts.join("\n\n"); // one paragraph per part
}

// Everything that goes to the model: instructions + recent conversation + new message.
async function buildMessages(user: User, text: string): Promise<Message[]> {
  const facts = await loadFacts(user.id);
  const history = conversations.get(user.id) ?? []; // ?? [] = if there isn't one yet, an empty list
  const extraData = await extraDataFor(user, text);

  // Date, time and any extra data go in the new message, NOT in the fixed instructions:
  // that way the instructions stay identical and Ollama can reuse them.
  let newMessage = `Adesso: ${nowText()}\n\n`;
  if (extraData !== "") newMessage += `${extraData}\n\n`;
  newMessage += `Messaggio: ${text}`;

  return [
    { role: "system", content: buildSystemPrompt(user, facts) },
    ...history, // ... = insert all the conversation's messages here
    { role: "user", content: newMessage },
  ];
}

// ---------- The call to Ollama ----------

// Sends the messages to Ollama's /api/chat and returns the model's answer as text.
// Throws an error if Ollama answers with an error, or after 5 minutes without an answer.

async function askModel(messages: Message[]): Promise<string> {
  const response = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: messages,
      stream: false, // the answer arrives all at once, not in pieces
      think: false, // no internal "reasoning": too slow on the Pi
      options: {
        num_thread: 2, // 2 threads, like the 2 cores reserved for the container
        num_ctx: 6144, // how many tokens it can read at once (instructions + conversation)
        num_predict: 400, // max answer length, in tokens (a token is roughly ¾ of a word)
        temperature: 0.4, // low = more precise, less creative answers
      },
    }),
    signal: AbortSignal.timeout(5 * 60 * 1000), // gives up after 5 minutes
  });

  if (!response.ok)
    throw new Error(`Ollama ha risposto con errore HTTP ${response.status}`);

  const data = (await response.json()) as {
    message?: { content?: string };
  };
  return data.message?.content?.trim() || "(nessuna risposta)"; // ?. = if something is missing, no error
}

// ---------- Tools ----------

// Saves question and answer in the current conversation, keeping only the latest exchanges.
function saveTurn(userId: number, question: string, answer: string): void {
  const history = conversations.get(userId) ?? [];
  history.push({ role: "user", content: question });
  history.push({ role: "assistant", content: answer });
  conversations.set(userId, history.slice(-MAX_TURNS * 2)); // each exchange is 2 messages; slice(-20) keeps the last 20
}

// Shows "typing…" on Telegram until you call the function it returns.
// Telegram hides it after about 5 seconds, so it's repeated every 4.5 seconds.
// .catch(() => {}) = if it fails, ignore it: it's only a visual hint.
function showTyping(ctx: Context): () => void {
  ctx.replyWithChatAction("typing").catch(() => {});
  const timer = setInterval(
    () => ctx.replyWithChatAction("typing").catch(() => {}),
    4500,
  );
  return () => clearInterval(timer);
}

// ---------- Connection to Telegram ----------

// The Composer index.ts would plug in with bot.use(ai). Register it AFTER memory,
// so "ricorda che ..." messages are caught by memory.ts before they get here.
export const ai = new Composer();

// /reset: forgets the current conversation, not the saved memories
ai.command("reset", async (ctx) => {
  const user = getUser(ctx.from?.id);
  if (!user) return;
  conversations.delete(user.id);
  await ctx.reply(
    "Conversazione azzerata. I ricordi restano: li vedi con /memoria.",
  );
});

// Every other text message: the actual assistant
ai.on("message:text", async (ctx, next) => {
  const user = getUser(ctx.from?.id);
  const isPrivate = ctx.chat.type === "private";
  const text = ctx.message.text;

  // Strangers, groups and commands are not the assistant's business: pass them on
  if (!user || !isPrivate || text.startsWith("/")) return next();

  const stopTyping = showTyping(ctx);
  try {
    const messages = await buildMessages(user, text);
    const answer = await askModel(messages);
    saveTurn(user.id, text, answer);
    await ctx.reply(answer.slice(0, 4000)); // Telegram accepts at most 4096 characters per message
  } catch (error) {
    // Log only the error message, never the text of the chat (privacy)
    console.error("Errore assistente:", (error as Error).message);
    await ctx.reply(
      "Il modello non risponde. Con /status controlla che il container ollama sia attivo.",
    );
  } finally {
    stopTyping(); // finally = in any case, whether it went well or there was an error
  }
});
