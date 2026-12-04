// features/memory.ts
// July's long-term memory.
// It saves only the sentences you explicitly ask it to remember ("ricorda che ..."),
// in one JSON file per person on the SSD. July never saves anything on its own.
// ai.ts reads these memories (loadFacts) and puts them in the model's instructions.
//
// ⚠️ Not active right now: index.ts doesn't register it (no bot.use(memory)), and the
// "./users" import below points to a file that no longer exists.

import { Composer, type Context } from "grammy";
import { mkdir } from "node:fs/promises";
// ⚠️ "./users" doesn't exist anymore: this line fails to compile (see the top of the file).
import { getUser } from "./users";

// ---------- Settings ----------

// Memory folder: one file per person, e.g. /mnt/storage/july/memory/120075267.json
const MEMORY_DIR = process.env.MEMORY_DIR || "/mnt/storage/july/memory";

// Few, short memories: every memory goes into the prompt and makes answers slower.
const MAX_FACTS = 30;
const MAX_LENGTH = 200;

// Phrases you use to ask July to remember. The text AFTER the phrase is saved.
// Each phrase ends with a space, so "ricorda che" doesn't fire on "ricorda chester".
const SAVE_PHRASES = [
  "ricorda che ",
  "ricordati che ",
  "ricorda: ",
  "tieni a mente che ",
  "tieni a mente: ",
  "segnati che ",
  "annota: ",
  "memorizza che ",
];

// Phrases you use to ask July to forget.
// Order matters: longer phrases first, otherwise "dimentica " would also fire on "dimentica che ".
const FORGET_PHRASES = ["dimenticati che ", "dimentica che ", "dimentica "];

// ---------- Reading and writing the file ----------

// Path of one person's file
function fileOf(userId: number): string {
  return `${MEMORY_DIR}/${userId}.json`;
}

// Reads one person's memories. If the file doesn't exist yet, returns an empty list.
export async function loadFacts(userId: number): Promise<string[]> {
  const file = Bun.file(fileOf(userId));
  if (!(await file.exists())) return [];
  return await file.json();
}

// Overwrites the file with the updated list.
async function saveFacts(userId: number, facts: string[]): Promise<void> {
  await mkdir(MEMORY_DIR, { recursive: true }); // creates the folder if it's missing
  await Bun.write(fileOf(userId), JSON.stringify(facts, null, 2)); // null, 2 = readable JSON, indented
}

// ---------- The three operations: remember, forget, list ----------

// Adds a memory and returns the reply text for Telegram.
// Checks, in order: empty? too long? already saved? list full? Then saves.
async function remember(userId: number, text: string): Promise<string> {
  const fact = text.trim(); // removes spaces at the start and the end

  if (fact === "")
    return "Cosa devo ricordare? Per esempio: ricorda che il disco esterno si chiama Archivio.";
  if (fact.length > MAX_LENGTH)
    return `Troppo lungo: massimo ${MAX_LENGTH} caratteri. Riassumilo in una frase.`;

  const facts = await loadFacts(userId);
  if (facts.includes(fact)) return "Lo ricordo già.";
  if (facts.length >= MAX_FACTS)
    return `Ho già ${MAX_FACTS} ricordi: cancellane uno con /dimentica e riprova.`;

  facts.push(fact); // adds it at the end of the list
  await saveFacts(userId, facts);
  return `Ok, me lo ricordo: «${fact}»`;
}

// Deletes a memory, given by its number or by a word it contains.
async function forget(userId: number, query: string): Promise<string> {
  const search = query.trim();
  if (search === "")
    return "Cosa devo dimenticare? Scrivi /dimentica 3 oppure /dimentica parola.";

  const facts = await loadFacts(userId);

  // Case 1: a number, e.g. "/dimentica 3": memory number 3 in the /memoria list
  const number = Number(search);
  if (Number.isInteger(number) && number >= 1 && number <= facts.length) {
    const removed = facts[number - 1]; // lists start at 0, so number 3 is at position 2
    facts.splice(number - 1, 1); // removes 1 element at that position
    await saveFacts(userId, facts);
    return `Dimenticato: «${removed}»`;
  }

  // Case 2: a word, e.g. "dimentica Archivio": find the memories that contain it (ignoring case)
  const matches = facts.filter((fact) =>
    fact.toLowerCase().includes(search.toLowerCase()),
  );

  if (matches.length === 0)
    return "Non trovo quel ricordo. Con /memoria vedi l’elenco numerato.";
  if (matches.length > 1)
    return "Più ricordi contengono quella parola: guarda /memoria e usa /dimentica con il numero.";

  const remaining = facts.filter((fact) => fact !== matches[0]); // all except the one found
  await saveFacts(userId, remaining);
  return `Dimenticato: «${matches[0]}»`;
}

// Returns the numbered list of memories.
async function listFacts(userId: number): Promise<string> {
  const facts = await loadFacts(userId);
  if (facts.length === 0)
    return "Non ricordo ancora niente. Scrivi: ricorda che …";

  // ["a", "b"] becomes "1. a" and "2. b", one line under the other
  return facts.map((fact, index) => `${index + 1}. ${fact}`).join("\n");
}

// ---------- Tools ----------

// If the message starts with one of the phrases, returns the text that follows; otherwise null.
// Example: "Ricorda che il Pi è mcloud" with SAVE_PHRASES returns "il Pi è mcloud".
function textAfterPhrase(message: string, phrases: string[]): string | null {
  const lower = message.toLowerCase(); // the comparison ignores upper/lower case
  for (const phrase of phrases) {
    if (lower.startsWith(phrase)) return message.slice(phrase.length); // slice = everything after the phrase
  }
  return null;
}

// Recognises who's writing, but only in a private chat: memories must never show up in a group.
// Returns undefined for groups and for unknown people.
function privateUser(ctx: Context) {
  if (ctx.chat?.type !== "private") return undefined;
  return getUser(ctx.from?.id);
}

// ---------- Connection to Telegram ----------

// The Composer index.ts would plug in with bot.use(memory), BEFORE ai.
// Each command: find the person (private chat only), do the operation, reply.
export const memory = new Composer();

// /ricorda text
memory.command("ricorda", async (ctx) => {
  const user = privateUser(ctx);
  if (!user) return;
  await ctx.reply(await remember(user.id, ctx.match)); // ctx.match = the text written after the command
});

// /dimentica 3  or  /dimentica word
memory.command("dimentica", async (ctx) => {
  const user = privateUser(ctx);
  if (!user) return;
  await ctx.reply(await forget(user.id, ctx.match));
});

// /memoria — shows the list
memory.command("memoria", async (ctx) => {
  const user = privateUser(ctx);
  if (!user) return;
  await ctx.reply(await listFacts(user.id));
});

// Normal messages: if they start with "ricorda che ..." or "dimentica ..." memory handles them,
// otherwise next() passes them on and the assistant in ai.ts answers.
memory.on("message:text", async (ctx, next) => {
  const user = privateUser(ctx);
  if (!user) return next();

  const toRemember = textAfterPhrase(ctx.message.text, SAVE_PHRASES);
  if (toRemember !== null) {
    await ctx.reply(await remember(user.id, toRemember));
    return;
  }

  const toForget = textAfterPhrase(ctx.message.text, FORGET_PHRASES);
  if (toForget !== null) {
    await ctx.reply(await forget(user.id, toForget));
    return;
  }

  await next();
});
