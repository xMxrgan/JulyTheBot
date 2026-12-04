# 📡 Radar di rete per July — guida completa

Questa guida costruisce, un pezzo alla volta, un servizio dentro July: ogni casa collegata (la tua e quelle dei tuoi tre amici) viene scansionata ogni 5 minuti, e quando nella rete compare un dispositivo mai visto il proprietario riceve su Telegram un messaggio "📡 Nuovo dispositivo" con due bottoni. Con `/rete` ognuno vede la mappa della propria casa, e solo quella.

Ogni capitolo finisce con una **verifica**. Non passare al capitolo successivo finché la verifica non va a buon fine: se qualcosa si rompe, sai esattamente in quale pezzo cercare.

---

## 0. Cosa stiamo costruendo

```
   Casa tua                              Casa di un amico
 ┌───────────────────┐                ┌───────────────────┐
 │ agente (sul Pi)   │                │ agente (suo Linux)│
 │ nmap ogni 5 min   │                │ nmap ogni 5 min   │
 └─────────┬─────────┘                └─────────┬─────────┘
           │   POST /agent/v1/scan               │
           │   (dentro Tailscale, con token)     │
           ▼                                     ▼
        ┌─────────────────────────────────────────┐
        │  July sul Pi  →  mcloud:8787            │
        │  token valido? → formato valido (Zod)?  │
        │  → salva in Postgres → confronta        │
        └────────────────────┬────────────────────┘
                             │  "📡 Nuovo dispositivo"
                             ▼
                 Telegram del proprietario della casa
```

I pezzi sono tre.

**L'agente** è un piccolo script che gira *dentro* ogni casa. Deve stare lì per forza: il produttore di un dispositivo ("Apple", "Samsung") si ricava dal suo indirizzo MAC, e il MAC è visibile solo dall'interno della stessa rete. L'agente è sempre lui a contattare July, mai il contrario: così funziona dietro qualsiasi router senza aprire porte, e July non può entrare nella rete di nessuno.

**July** riceve le scansioni attraverso un piccolo server HTTP che ascolta solo su Tailscale. Ogni casa ha un token: July accetta una scansione solo se il token è valido, poi salva i dispositivi in Postgres e manda le notifiche.

**Tailscale** collega gli agenti degli amici al tuo Pi. Una regola di accesso fa in modo che gli agenti possano parlare **solo** con la porta del radar, e con nient'altro del tuo server.

> 💡 **Momento giusto per la lezione sul monolite modulare.** Il radar diventa un modulo di July (`features/rete/`) che possiede le sue tabelle e ha un solo `index.ts` pubblico: il resto di July importa solo da lì. L'agente, invece, è uno dei rari casi in cui separare un pezzo ha senso davvero, perché *deve* girare in un altro posto.

---

## 1. Prima di iniziare

Questa guida parte da come è fatto July oggi: lavori direttamente sul Pi in `~/july`, con git collegato a GitHub; July usa Postgres con Drizzle (`db/schema.ts`, `db/index.ts` con `runMigrations()` chiamata all'avvio); il plugin `auto-retry` di grammY è installato, e serve perché le notifiche possono partire in tante tutte insieme; il sistema di autenticazione con inviti decide chi può usare il bot.

Due avvertenze oneste. Gli import nel codice (`../../db`, `../../db/schema`) presumono che `db/` e `features/` siano allo stesso livello: se il tuo codice sta in `src/`, aggiusta i percorsi. E se July usa un tipo di contesto personalizzato (per esempio `Bot<MyContext>`), sostituisci `Bot` con quello. Il codice è scritto con cura ma non l'ho eseguito sul tuo Pi: è per questo che ogni capitolo ha la sua verifica.

Installa **croner** in July, ti serve per la pulizia notturna:

```
cd ~/july && bun add croner
```

---

## 2. Il database

Due tabelle: `agents` (una riga per casa collegata) e `network_devices` (una riga per ogni dispositivo visto in una casa). Aggiungi in fondo a `db/schema.ts`:

```ts
import { pgTable, serial, text, bigint, integer, boolean, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

// Un agente = un programma installato in una casa (la tua, quella di Marco…)
export const agents = pgTable('agents', {
  id: serial().primaryKey(),
  // Chi riceve le notifiche di questa casa.
  // bigint perché gli ID Telegram superano il limite di integer.
  ownerTelegramId: bigint({ mode: 'number' }).notNull(),
  name: text().notNull(), // es. "Casa di Marco"
  // Salviamo solo l'impronta (hash) del token, mai il token vero:
  // se qualcuno legge il database, non può spacciarsi per un agente.
  tokenHash: text().notNull().unique(),
  lastSeenAt: timestamp({ withTimezone: true }), // ultima scansione ricevuta (null = mai)
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

// Un dispositivo visto nella rete di un agente
export const networkDevices = pgTable(
  'network_devices',
  {
    id: serial().primaryKey(),
    // Se cancelli un agente, Postgres cancella da solo anche i suoi dispositivi
    agentId: integer().notNull().references(() => agents.id, { onDelete: 'cascade' }),
    mac: text().notNull(), // l'identità del dispositivo: l'IP può cambiare, il MAC no
    lastIp: text().notNull(),
    vendor: text(), // produttore, es. "Apple" (a volte nmap non lo sa)
    label: text(), // nome dato dall'utente, es. "TV del salotto"
    known: boolean().notNull().default(false), // true dopo il bottone "Lo conosco"
    firstSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // Lo stesso MAC può esistere in case diverse, ma una volta sola per casa
  (t) => [uniqueIndex('network_devices_agent_mac').on(t.agentId, t.mac)],
)
```

Se `db/schema.ts` importa già qualcosa da `drizzle-orm/pg-core`, aggiungi i nomi mancanti a quella riga invece di scriverne una seconda.

Ora genera la migrazione e riavvia July, che la applica da solo all'avvio:

```
cd ~/july && bunx drizzle-kit generate --name rete && sudo systemctl restart july && sudo journalctl -u july -n 30 --no-pager
```

`drizzle-kit generate` confronta lo schema con le migrazioni esistenti e scrive il file SQL per le due tabelle nuove, senza toccare il database. Al riavvio ci pensa `runMigrations()`.

**✅ Verifica.** Il log non mostra errori e July risponde su Telegram. Poi salva il lavoro:

```
cd ~/july && git add -A && git commit -m "Radar: tabelle agents e network_devices" && git push
```

---

## 3. Il modulo `features/rete/` in July

Il modulo è diviso in file piccoli, ognuno con un solo compito:

```
features/rete/
├── index.ts      ← l'unica cosa che il resto di July importa
├── protocol.ts   ← il "contratto" con gli agenti: com'è fatto un messaggio
├── tokens.ts     ← creazione dei token e loro impronta
├── store.ts      ← tutte le query al database
├── notify.ts     ← i messaggi Telegram "nuovo dispositivo"
├── server.ts     ← il piccolo server HTTP che riceve le scansioni
└── commands.ts   ← /collega, /rete, /nome, /scollega e i bottoni
```

Crea la cartella:

```
mkdir -p ~/july/features/rete
```

### 3.1 `protocol.ts` — il contratto

Questo file descrive il messaggio che ogni agente manda a July, e lo valida con Zod: qualsiasi cosa non rispetti il formato viene rifiutata prima di toccare il database.

```ts
import { z } from 'zod'

// Un MAC è fatto di 6 coppie esadecimali separate da ":", es. "A4:83:E7:1B:22:9F".
// Lo trasformiamo in maiuscolo, così "a4:83:..." e "A4:83:..." sono lo stesso dispositivo.
const macSchema = z
  .string()
  .regex(/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/)
  .transform((mac) => mac.toUpperCase())

// Il messaggio completo di una scansione, versione 1 del protocollo
export const scanSchema = z.object({
  version: z.literal(1),
  devices: z
    .array(
      z.object({
        mac: macSchema,
        ip: z.ipv4(),
        vendor: z.string().trim().max(100).nullable(), // null se nmap non conosce il produttore
      }),
    )
    // Una casa normale ha 10–50 dispositivi: 512 è un tetto contro gli abusi
    .max(512),
})

// Il tipo TypeScript ricavato dallo schema (i dati DOPO la validazione)
export type ScanPayload = z.infer<typeof scanSchema>
```

> 💡 **Momento giusto per Hyrum's Law.** Una volta che gli agenti girano nelle case dei tuoi amici, questo formato è un contratto: se lo cambi, rompi agenti che non controlli. Per questo c'è `version: 1` nel messaggio e `/v1/` nell'indirizzo. Se un giorno serve un formato diverso, crei la v2 accanto alla v1, aggiorni gli agenti con calma e solo alla fine spegni la v1.

### 3.2 `tokens.ts` — i token

```ts
// Genera un token casuale: 32 byte casuali → circa 43 caratteri.
// base64url usa solo lettere, numeri, "-" e "_": si copia e incolla senza problemi.
export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Buffer.from(bytes).toString('base64url')
}

// L'impronta SHA-256 del token, in esadecimale.
// Nel database salviamo questa: dall'impronta non si può risalire al token.
export function hashToken(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex')
}
```

### 3.3 `store.ts` — il database

Tutte le query del radar stanno qui. Nota il "lucchetto" `agentIdsOf`: ogni modifica fatta da un utente è limitata ai dispositivi delle **sue** case.

```ts
import { and, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../../db'
import { agents, networkDevices } from '../../db/schema'
import { generateToken, hashToken } from './tokens'
import type { ScanPayload } from './protocol'

// Il tipo di una riga della tabella agents, ricavato da Drizzle
export type Agent = typeof agents.$inferSelect

// Un dispositivo mai visto prima in una casa: è quello da notificare
export type NewDevice = { id: number; mac: string; ip: string; vendor: string | null }

// ── Agenti ─────────────────────────────────────────────

// Crea la casa di una persona e restituisce il token IN CHIARO.
// È l'unico momento in cui il token esiste in chiaro: nel database va solo l'impronta.
// Restituisce null se la persona ha già una casa (una per persona, in questa versione).
export async function createAgent(ownerTelegramId: number, name: string): Promise<string | null> {
  const existing = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.ownerTelegramId, ownerTelegramId))
    .limit(1)
  if (existing.length > 0) return null

  const token = generateToken()
  await db.insert(agents).values({ ownerTelegramId, name, tokenHash: hashToken(token) })
  return token
}

// Cancella la casa di una persona; i suoi dispositivi spariscono con lei (cascade)
export async function deleteAgent(ownerTelegramId: number): Promise<boolean> {
  const deleted = await db
    .delete(agents)
    .where(eq(agents.ownerTelegramId, ownerTelegramId))
    .returning({ id: agents.id })
  return deleted.length > 0
}

// Trova la casa che possiede questo token, oppure undefined se il token non esiste
export async function findAgentByToken(token: string): Promise<Agent | undefined> {
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.tokenHash, hashToken(token)))
    .limit(1)
  return agent
}

// ── Scansioni ──────────────────────────────────────────

// Salva una scansione e restituisce i dispositivi MAI visti prima in quella casa.
// È idempotente: se la stessa scansione arriva due volte, la seconda non crea
// doppioni e non segna niente come "nuovo", aggiorna solo gli orari.
export async function saveScan(agent: Agent, scan: ScanPayload): Promise<NewDevice[]> {
  // 1. I MAC che conosciamo già per questa casa
  const existing = await db
    .select({ mac: networkDevices.mac })
    .from(networkDevices)
    .where(eq(networkDevices.agentId, agent.id))
  const knownMacs = new Set(existing.map((row) => row.mac))

  const newDevices: NewDevice[] = []

  // 2. Per ogni dispositivo: se esiste già (stessa casa + stesso MAC) aggiorna IP e orario,
  //    altrimenti lo inserisce. Questa operazione si chiama "upsert".
  for (const device of scan.devices) {
    const [row] = await db
      .insert(networkDevices)
      .values({ agentId: agent.id, mac: device.mac, lastIp: device.ip, vendor: device.vendor })
      .onConflictDoUpdate({
        target: [networkDevices.agentId, networkDevices.mac],
        set: { lastIp: device.ip, lastSeenAt: new Date() },
      })
      .returning({ id: networkDevices.id })

    if (row && !knownMacs.has(device.mac)) {
      newDevices.push({ id: row.id, mac: device.mac, ip: device.ip, vendor: device.vendor })
    }
  }

  // 3. Ricordiamo quando questa casa ha mandato l'ultima scansione
  await db.update(agents).set({ lastSeenAt: new Date() }).where(eq(agents.id, agent.id))

  return newDevices
}

// ── Lettura e modifiche fatte dall'utente ──────────────

// Tutti i dispositivi delle case di questa persona, con il nome della casa
export async function listDevicesForOwner(ownerTelegramId: number) {
  return db
    .select({
      id: networkDevices.id,
      ip: networkDevices.lastIp,
      vendor: networkDevices.vendor,
      label: networkDevices.label,
      known: networkDevices.known,
      lastSeenAt: networkDevices.lastSeenAt,
      agentName: agents.name,
      agentLastSeenAt: agents.lastSeenAt,
    })
    .from(networkDevices)
    .innerJoin(agents, eq(networkDevices.agentId, agents.id))
    .where(eq(agents.ownerTelegramId, ownerTelegramId))
}

// Il lucchetto: gli id delle case che appartengono a questa persona.
// Ogni modifica lo usa, così puoi toccare SOLO i tuoi dispositivi,
// anche se qualcuno manda a July un bottone con l'id di un dispositivo altrui.
function agentIdsOf(ownerTelegramId: number) {
  return db.select({ id: agents.id }).from(agents).where(eq(agents.ownerTelegramId, ownerTelegramId))
}

// Bottone "Lo conosco"
export async function markKnown(deviceId: number, ownerTelegramId: number): Promise<boolean> {
  const updated = await db
    .update(networkDevices)
    .set({ known: true })
    .where(and(eq(networkDevices.id, deviceId), inArray(networkDevices.agentId, agentIdsOf(ownerTelegramId))))
    .returning({ id: networkDevices.id })
  return updated.length > 0
}

// /nome: dà un nome a un dispositivo cercandolo per IP, e lo segna come conosciuto.
// Solo tra i dispositivi visti negli ultimi 15 minuti: un IP vecchio potrebbe
// appartenere a un altro dispositivo che nel frattempo è sparito.
export async function setLabel(ownerTelegramId: number, ip: string, label: string): Promise<boolean> {
  const updated = await db
    .update(networkDevices)
    .set({ label, known: true })
    .where(
      and(
        eq(networkDevices.lastIp, ip),
        gt(networkDevices.lastSeenAt, sql`now() - interval '15 minutes'`),
        inArray(networkDevices.agentId, agentIdsOf(ownerTelegramId)),
      ),
    )
    .returning({ id: networkDevices.id })
  return updated.length > 0
}

// Privacy: cancella i dispositivi che nessuno vede da 90 giorni
export async function deleteOldDevices(): Promise<number> {
  const deleted = await db
    .delete(networkDevices)
    .where(lt(networkDevices.lastSeenAt, sql`now() - interval '90 days'`))
    .returning({ id: networkDevices.id })
  return deleted.length
}
```

### 3.4 `notify.ts` — le notifiche

```ts
import { InlineKeyboard, type Bot } from 'grammy'
import type { Agent, NewDevice } from './store'

export async function notifyNewDevices(bot: Bot, agent: Agent, devices: NewDevice[], isFirstScan: boolean) {
  if (devices.length === 0) return

  // Alla prima scansione TUTTO è nuovo: invece di 30 notifiche, un solo riepilogo.
  if (isFirstScan) {
    await bot.api.sendMessage(
      agent.ownerTelegramId,
      `📡 ${agent.name}: prima scansione completata, ${devices.length} dispositivi trovati.\nUsa /rete per vederli e /nome per dargli un nome.`,
    )
    return
  }

  for (const device of devices) {
    // callback_data è il testo che Telegram rimanda a July quando premi il bottone
    const keyboard = new InlineKeyboard()
      .text('✅ Lo conosco', `radar:known:${device.id}`)
      .text('❓ Non lo conosco', `radar:unknown:${device.id}`)

    // Niente parse_mode: il nome del produttore arriva da fuori, e in testo semplice
    // non può nascondere link o formattazione.
    await bot.api.sendMessage(
      agent.ownerTelegramId,
      `📡 Nuovo dispositivo in ${agent.name}\n${device.vendor ?? 'Produttore sconosciuto'}\nIP ${device.ip} · MAC ${device.mac}`,
      { reply_markup: keyboard },
    )
  }
}
```

Se arrivano tante notifiche insieme, Telegram può rispondere "429, aspetta": il plugin `auto-retry` che hai già installato aspetta e riprova da solo.

### 3.5 `server.ts` — il server che riceve le scansioni

Ogni richiesta passa quattro controlli, in quest'ordine: indirizzo giusto, token valido, non troppo spesso, contenuto valido. Solo dopo tocca il database.

```ts
import type { Bot } from 'grammy'
import { scanSchema } from './protocol'
import { findAgentByToken, saveScan } from './store'
import { notifyNewDevices } from './notify'

// Un agente onesto scansiona ogni 5 minuti: più di una volta ogni 30 secondi è sospetto
const MIN_SECONDS_BETWEEN_SCANS = 30

export function startRadarServer(bot: Bot) {
  // L'IP Tailscale del Pi (es. 100.101.102.103): ascoltando solo lì, il radar
  // non è raggiungibile né dal Wi-Fi di casa né da internet, solo da Tailscale.
  const hostname = process.env.RADAR_HOST
  const port = Number(process.env.RADAR_PORT ?? 8787)
  if (!hostname) throw new Error('RADAR_HOST mancante nel .env di July')

  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: 1024 * 1024, // 1 MB: una scansione vera pesa pochi KB

    async fetch(req) {
      // 1. Esiste un solo indirizzo, e accetta solo POST
      const url = new URL(req.url)
      if (req.method !== 'POST' || url.pathname !== '/agent/v1/scan') {
        return new Response('Not found', { status: 404 })
      }

      // 2. Chi sei? Il token arriva nell'intestazione "Authorization: Bearer <token>"
      const auth = req.headers.get('authorization') ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
      const agent = token ? await findAgentByToken(token) : undefined
      if (!agent) return new Response('Unauthorized', { status: 401 })

      // 3. Non troppo spesso
      if (agent.lastSeenAt && Date.now() - agent.lastSeenAt.getTime() < MIN_SECONDS_BETWEEN_SCANS * 1000) {
        return new Response('Too many requests', { status: 429 })
      }

      // 4. Il contenuto rispetta il contratto?
      let body: unknown
      try {
        body = await req.json()
      } catch {
        return new Response('JSON non valido', { status: 400 })
      }
      const parsed = scanSchema.safeParse(body)
      if (!parsed.success) return new Response('Formato non valido', { status: 400 })

      // Tutto ok: salviamo, poi avvisiamo
      const isFirstScan = agent.lastSeenAt === null
      const newDevices = await saveScan(agent, parsed.data)

      // Se Telegram non risponde, la scansione è comunque salvata:
      // registriamo l'errore e rispondiamo ok all'agente, che non deve riprovare.
      try {
        await notifyNewDevices(bot, agent, newDevices, isFirstScan)
      } catch (err) {
        console.error('Radar: notifica fallita', err)
      }

      return Response.json({ ok: true, newDevices: newDevices.length })
    },

    // Qualsiasi errore imprevisto (es. database giù): risposta generica,
    // senza mostrare dettagli interni all'agente
    error(err) {
      console.error('Radar: errore interno', err)
      return new Response('Errore interno', { status: 500 })
    },
  })

  console.log(`Radar in ascolto su http://${hostname}:${port}`)
  return server
}
```

### 3.6 `commands.ts` — i comandi e i bottoni

```ts
import type { Bot } from 'grammy'
import { createAgent, deleteAgent, listDevicesForOwner, markKnown, setLabel } from './store'

// "192.168.1.20" → un numero, così 192.168.1.2 viene prima di 192.168.1.10
function ipToNumber(ip: string): number {
  return ip.split('.').reduce((total, part) => total * 256 + Number(part), 0)
}

export function registerRadarCommands(bot: Bot) {
  // /collega Casa di Marco → crea la casa e mostra il token una volta sola
  bot.command('collega', async (ctx) => {
    if (!ctx.from) return
    const name = ctx.match.trim()
    if (name.length < 2 || name.length > 40) {
      return ctx.reply('Uso: /collega Casa di Marco')
    }

    const token = await createAgent(ctx.from.id, name)
    if (!token) {
      return ctx.reply('Hai già una casa collegata. Usa /scollega per rimuoverla.')
    }

    const message = await ctx.reply(
      `🔑 Token per "${name}":\n\n${token}\n\nCopialo nel file .env dell'agente. Questo messaggio si cancella tra 2 minuti.`,
    )

    // Il token non deve restare nella chat per sempre
    setTimeout(() => {
      ctx.api.deleteMessage(message.chat.id, message.message_id).catch(() => {})
    }, 2 * 60 * 1000)
  })

  // /rete → la mappa della propria casa
  bot.command('rete', async (ctx) => {
    if (!ctx.from) return
    const rows = await listDevicesForOwner(ctx.from.id)
    const first = rows[0]
    if (!first) {
      return ctx.reply('Nessun dispositivo. Hai collegato una casa con /collega e avviato l\'agente?')
    }

    rows.sort((a, b) => ipToNumber(a.ip) - ipToNumber(b.ip))
    const fifteenMinutesAgo = Date.now() - 15 * 60 * 1000

    const lines = rows.map((device) => {
      const online = device.lastSeenAt.getTime() > fifteenMinutesAgo ? '🟢' : '⚪️'
      const name = device.label ?? device.vendor ?? 'sconosciuto'
      const unknown = device.known ? '' : ' ❓'
      return `${online} ${device.ip}  ${name}${unknown}`
    })

    const lastScan = first.agentLastSeenAt?.toLocaleString('it-IT', { timeZone: 'Europe/Rome' }) ?? 'mai'
    await ctx.reply(`📡 ${first.agentName}\nUltima scansione: ${lastScan}\n🟢 online · ⚪️ visto in passato · ❓ da riconoscere\n\n${lines.join('\n')}`)
  })

  // /nome 192.168.1.20 TV del salotto
  bot.command('nome', async (ctx) => {
    if (!ctx.from) return
    // Il primo pezzo è l'IP, tutto il resto è il nome
    const [ip, ...rest] = ctx.match.trim().split(/\s+/)
    const label = rest.join(' ')
    if (!ip || label.length === 0 || label.length > 40) {
      return ctx.reply('Uso: /nome 192.168.1.20 TV del salotto')
    }

    const ok = await setLabel(ctx.from.id, ip, label)
    await ctx.reply(ok ? `✏️ ${ip} ora si chiama "${label}"` : 'Nessun tuo dispositivo online con quell\'IP.')
  })

  // /scollega → cancella la casa e tutti i suoi dati
  bot.command('scollega', async (ctx) => {
    if (!ctx.from) return
    const ok = await deleteAgent(ctx.from.id)
    await ctx.reply(ok ? '🗑️ Casa scollegata: agente e dispositivi cancellati.' : 'Non hai case collegate.')
  })

  // I bottoni delle notifiche: "radar:known:42" oppure "radar:unknown:42"
  bot.callbackQuery(/^radar:(known|unknown):(\d+)$/, async (ctx) => {
    const [, action, idText] = ctx.match
    const deviceId = Number(idText)

    if (action === 'known') {
      // markKnown controlla che il dispositivo sia davvero di chi preme il bottone
      const ok = await markKnown(deviceId, ctx.from.id)
      await ctx.answerCallbackQuery(ok ? 'Segnato come conosciuto' : 'Dispositivo non trovato')
      if (ok) await ctx.editMessageReplyMarkup() // toglie i bottoni dal messaggio
      return
    }

    await ctx.answerCallbackQuery()
    await ctx.reply(
      'Se non lo riconosci: cambia la password del Wi-Fi e guarda i dispositivi collegati nel pannello del router.\n' +
        'Attenzione: i telefoni con "indirizzo privato" a rotazione possono comparire come nuovi anche se sono di casa.',
    )
  })
}
```

### 3.7 `index.ts` — la porta d'ingresso del modulo

```ts
import { Cron } from 'croner'
import type { Bot } from 'grammy'
import { registerRadarCommands } from './commands'
import { startRadarServer } from './server'
import { deleteOldDevices } from './store'

// Unica porta d'ingresso del radar: il resto di July importa solo questa funzione.
// Così il radar "possiede" le sue tabelle, e puoi cambiarne l'interno senza toccare altro.
export function startRadar(bot: Bot) {
  registerRadarCommands(bot)
  const server = startRadarServer(bot)

  // Ogni notte alle 4: pulizia dei dispositivi spariti da 90 giorni
  const cleanup = new Cron('0 4 * * *', { timezone: 'Europe/Rome', protect: true }, async () => {
    try {
      const removed = await deleteOldDevices()
      if (removed > 0) console.log(`Radar: cancellati ${removed} dispositivi vecchi`)
    } catch (err) {
      console.error('Radar: pulizia fallita', err)
    }
  })

  // Da chiamare allo spegnimento, così niente resta a metà
  return {
    stop() {
      cleanup.stop()
      server.stop()
    },
  }
}
```

### 3.8 Collegare il radar a July

Nel tuo `index.ts` principale servono tre righe. L'ordine conta: il radar va registrato **dopo** il controllo di autenticazione (così solo gli utenti ammessi possono usare i comandi) e **prima** dei gestori di memoria e assistente (altrimenti l'assistente si "mangerebbe" `/rete` come se fosse un messaggio qualsiasi).

```ts
import { startRadar } from './features/rete'

// … dopo il middleware di autenticazione, prima di memoria e assistente:
const radar = startRadar(bot)

// … nel gestore di SIGTERM che hai già, prima di bot.stop():
radar.stop()
```

> 💡 **Momento giusto per il graceful shutdown.** `radar.stop()` chiude il server e il job notturno prima che July si spenga, così una scansione in arrivo durante un riavvio non resta scritta a metà.

### 3.9 Configurazione e avvio dopo Tailscale

Scopri l'IP Tailscale del Pi:

```
tailscale ip -4
```

Aggiungi due righe al `.env` di July (con l'IP che hai appena letto):

```
RADAR_HOST=100.x.y.z
RADAR_PORT=8787
```

Siccome il radar ascolta sull'IP Tailscale, July deve partire **dopo** Tailscale, altrimenti all'avvio del Pi quell'indirizzo non esiste ancora. Questo comando aggiunge la regola al servizio di July senza toccare il file originale:

```
sudo mkdir -p /etc/systemd/system/july.service.d && printf '[Unit]\nAfter=tailscaled.service\nWants=tailscaled.service\n' | sudo tee /etc/systemd/system/july.service.d/tailscale.conf && sudo systemctl daemon-reload && systemctl show july -p Restart
```

L'ultima parte mostra la politica di riavvio di July: deve essere `Restart=always` o `Restart=on-failure`, così se all'avvio Tailscale è lento July riprova da solo.

### 3.10 Verifica

Controlla che compili, riavvia e guarda il log:

```
cd ~/july && bun build ./index.ts --target bun --outfile /tmp/july-check.js && sudo systemctl restart july && sudo journalctl -u july -n 30 --no-pager
```

**✅ Verifica.** Nel log c'è `Radar in ascolto su http://100.x.y.z:8787`. Poi prova a bussare senza token:

```
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://mcloud:8787/agent/v1/scan
```

Deve stampare `401`: il server risponde e rifiuta chi non ha un token. Salva:

```
cd ~/july && git add -A && git commit -m "Radar: modulo features/rete" && git push
```

---

## 4. Primo collaudo con Hurl (dal Mac)

> 💡 **Momento giusto per Hurl.** Invece di provare il server a mano, scrivi una volta sola un file con le richieste e le risposte attese. Da ora in poi, ogni volta che tocchi il radar, rilanci il file e sai in un secondo se hai rotto qualcosa.

Su Telegram, scrivi a July `/collega Casa mia` e copia il token (hai 2 minuti prima che il messaggio sparisca).

Sul Pi, crea il file `~/july/tests/radar.hurl`:

```
# 1. Senza token → 401
POST http://mcloud:8787/agent/v1/scan
{"version": 1, "devices": []}
HTTP 401

# 2. Token valido ma versione sbagliata → 400
POST http://mcloud:8787/agent/v1/scan
Authorization: Bearer {{token}}
{"version": 2, "devices": []}
HTTP 400

# 3. Scansione valida → 200
POST http://mcloud:8787/agent/v1/scan
Authorization: Bearer {{token}}
{"version": 1, "devices": [{"mac": "02:00:00:00:00:01", "ip": "192.168.1.250", "vendor": "Test Hurl"}]}
HTTP 200
[Asserts]
jsonpath "$.ok" == true

# 4. Subito un'altra → 429 (troppo presto)
POST http://mcloud:8787/agent/v1/scan
Authorization: Bearer {{token}}
{"version": 1, "devices": []}
HTTP 429
```

Committa e pusha dal Pi:

```
cd ~/july && git add -A && git commit -m "Radar: test Hurl" && git push
```

Sul Mac, nella cartella `JulyTheBot`, prendi il file e lancia i test (sostituisci il token):

```
brew install hurl
```

```
git pull && hurl --test --variable token=IL_TUO_TOKEN tests/radar.hurl
```

**✅ Verifica.** Hurl segna i 4 test come superati, e su Telegram arriva "prima scansione completata, 1 dispositivi trovati" (il dispositivo finto del test 3).

**Ora fai pulizia.** Il test ha registrato un dispositivo finto e ha segnato la casa come "già scansionata": se la tenessi, la prima scansione vera ti manderebbe una notifica per ogni dispositivo invece del riepilogo. Su Telegram:

```
/scollega
```

```
/collega Casa mia
```

Copia il **nuovo** token: è quello che userà l'agente vero.

---

## 5. L'agente sul tuo Pi

Il tuo Pi fa due lavori separati: July (che riceve) e l'agente (che scansiona casa tua). Sono due programmi distinti, esattamente come lo saranno a casa degli amici.

### 5.1 nmap con i permessi giusti

Per leggere i MAC, nmap ha bisogno di mandare pacchetti "grezzi", che normalmente può fare solo root. Invece di eseguire tutto l'agente come root, diamo **solo a nmap** quei permessi specifici:

```
sudo apt install -y nmap && sudo setcap cap_net_raw,cap_net_admin,cap_net_bind_service+eip "$(command -v nmap)"
```

`setcap` attacca i permessi al file di nmap. Attenzione: quando `apt` aggiorna nmap, il file viene sostituito e i permessi spariscono. Se un giorno `/rete` smette di mostrare i produttori, rilancia questo comando.

### 5.2 La cartella dell'agente

```
mkdir -p ~/july-agent && cd ~/july-agent && git init && bun add croner
```

`bun add` crea da solo il `package.json`. L'agente ha un suo repository git separato da July, perché è il pezzo che darai ai tuoi amici: devono poterlo leggere senza vedere tutto July.

### 5.3 `agent.ts`

Crea `~/july-agent/agent.ts`:

```ts
import { Cron } from 'croner'

// ── 1. Configurazione ──────────────────────────────────
// Bun legge da solo il file .env nella cartella da cui parte: nessuna libreria.
const JULY_URL = process.env.JULY_URL // es. http://mcloud:8787
const AGENT_TOKEN = process.env.AGENT_TOKEN // il token ricevuto con /collega
const SUBNET = process.env.SUBNET // es. 192.168.1.0/24

if (!JULY_URL || !AGENT_TOKEN || !SUBNET) {
  console.error('Mancano JULY_URL, AGENT_TOKEN o SUBNET nel file .env')
  process.exit(1)
}

// Sicurezza: l'agente scansiona solo reti PRIVATE e PICCOLE (/24 o più strette,
// cioè al massimo 256 indirizzi). Così non può diventare uno scanner di internet,
// nemmeno per un errore di battitura nel .env.
const [first = 0, second = 0] = SUBNET.split('.').map(Number)
const isPrivate =
  first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)
const isSmall = /\/(2[4-9]|3[0-2])$/.test(SUBNET)
if (!isPrivate || !isSmall) {
  console.error(`SUBNET non ammessa: ${SUBNET} (serve una rete privata /24 o più piccola)`)
  process.exit(1)
}

// Il formato concordato con July (versione 1 del protocollo)
type Device = { mac: string; ip: string; vendor: string | null }

// ── 2. Scansione ───────────────────────────────────────
async function scanNetwork(): Promise<Device[]> {
  // -sn           → chiede solo "chi c'è?", senza toccare le porte di nessuno
  // --privileged  → usa i permessi dati a nmap con setcap: servono per i MAC
  // -oX -         → stampa il risultato in XML, facile da leggere per un programma
  // .quiet()      → non ripete l'output sul terminale; .text() ce lo dà come stringa
  // Bun.$ passa ${SUBNET} come un unico argomento, mai come codice da eseguire
  const xml = await Bun.$`nmap -sn --privileged -oX - ${SUBNET}`.quiet().text()

  const devices: Device[] = []

  // Nell'XML ogni dispositivo trovato è un blocco <host>…</host>
  for (const [block] of xml.matchAll(/<host[\s>][\s\S]*?<\/host>/g)) {
    // es. <address addr="192.168.1.20" addrtype="ipv4"/>
    const ip = block.match(/addr="([\d.]+)" addrtype="ipv4"/)?.[1]
    // es. <address addr="A4:83:E7:1B:22:9F" addrtype="mac" vendor="Apple"/>  (vendor può mancare)
    const mac = block.match(/addr="([0-9A-F:]{17})" addrtype="mac"(?: vendor="([^"]*)")?/)

    // Il computer che fa la scansione non vede il proprio MAC: lo saltiamo
    if (!ip || !mac?.[1]) continue

    // Nell'XML il carattere "&" è scritto "&amp;": lo rimettiamo normale
    const vendor = mac[2]?.replaceAll('&amp;', '&') ?? null
    devices.push({ ip, mac: mac[1], vendor })
  }

  return devices
}

// ── 3. Invio a July ────────────────────────────────────
async function sendScan(devices: Device[]): Promise<void> {
  const response = await fetch(`${JULY_URL}/agent/v1/scan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${AGENT_TOKEN}`,
    },
    body: JSON.stringify({ version: 1, devices }),
    // Se July non risponde entro 15 secondi, rinunciamo: ci riproviamo al prossimo giro
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    throw new Error(`July ha risposto ${response.status}`)
  }
}

// ── 4. Un giro completo ────────────────────────────────
async function runOnce(): Promise<void> {
  try {
    const devices = await scanNetwork()
    await sendScan(devices)
    console.log(`Scansione inviata: ${devices.length} dispositivi`)
  } catch (err) {
    // Nessun nuovo tentativo immediato: la scansione è idempotente,
    // la prossima arriva tra 5 minuti e porta comunque lo stato aggiornato.
    console.error('Giro fallito:', err)
  }
}

// Ogni 5 minuti. protect: true → se un giro è ancora in corso, il successivo salta.
const job = new Cron('*/5 * * * *', { protect: true }, runOnce)

// Un primo giro subito, senza aspettare 5 minuti
runOnce()

// Spegnimento pulito quando systemd (o Docker) ci chiede di fermarci
process.on('SIGTERM', () => {
  job.stop()
  process.exit(0)
})
```

> 💡 **Momento giusto per timeout e idempotenza.** `AbortSignal.timeout` impedisce che un July bloccato blocchi per sempre l'agente. E siccome mandare due volte la stessa scansione non fa danni (July fa un upsert), l'agente non ha bisogno di logiche di retry complicate: se un giro fallisce, il successivo rimette tutto a posto.

### 5.4 Il file `.env` dell'agente

Scopri la rete di casa tua:

```
ip -4 route | grep -v default
```

Cerca una riga come `192.168.1.0/24 dev eth0 ...`: la prima parte è la tua `SUBNET`. Poi crea il `.env` (metti il token vero e la tua subnet) e proteggilo:

```
cd ~/july-agent && printf 'JULY_URL=http://mcloud:8787\nAGENT_TOKEN=IL_TUO_TOKEN\nSUBNET=192.168.1.0/24\n' > .env && chmod 600 .env && printf '.env\nnode_modules\n' > .gitignore
```

`chmod 600` rende il file leggibile solo da te; il `.gitignore` impedisce che il token finisca su GitHub.

### 5.5 Prova a mano

```
cd ~/july-agent && bun agent.ts
```

**✅ Verifica.** Nel terminale compare `Scansione inviata: N dispositivi` e su Telegram arriva il riepilogo della prima scansione. Scrivi `/rete` a July: vedi la mappa di casa. Ferma l'agente con Ctrl+C.

### 5.6 Avvio automatico con systemd

```
printf '[Unit]\nDescription=July agente radar\nAfter=network-online.target tailscaled.service\nWants=network-online.target\n\n[Service]\nUser=morgan\nWorkingDirectory=/home/morgan/july-agent\nExecStart=/home/morgan/.bun/bin/bun agent.ts\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=multi-user.target\n' | sudo tee /etc/systemd/system/july-agent.service && sudo systemctl daemon-reload && sudo systemctl enable --now july-agent && sudo journalctl -u july-agent -n 20 --no-pager
```

`WorkingDirectory` è importante: è da lì che Bun legge il `.env`. `enable --now` avvia l'agente subito e a ogni accensione del Pi.

**✅ Verifica.** Il log mostra `Scansione inviata`. Dopo 5 minuti ne compare un'altra. Salva:

```
cd ~/july-agent && git add -A && git commit -m "Agente radar v1"
```

Crea su GitHub un repository `july-agent` e collegalo come hai fatto per July (deploy key dedicata, con un nuovo soprannome in `~/.ssh/config`, per esempio `github-agent`). È questo il repository che mostrerai agli amici.

---

## 6. Tailscale pronto per gli amici

### 6.1 La regola di accesso

Oggi la tua rete Tailscale probabilmente ha la regola predefinita "tutti raggiungono tutto". Con dispositivi di altre case dentro, va sostituita. Nel pannello di Tailscale, apri **Access controls**. **Prima di cambiare qualcosa, copia il testo attuale in una nota**: se sbagli, lo rimetti com'era.

Questo è il cuore della policy (sostituisci l'IP con quello di `tailscale ip -4` sul Pi):

```jsonc
{
  // Nomi comodi per gli IP Tailscale
  "hosts": {
    "mcloud": "100.x.y.z"
  },

  // Chi può assegnare l'etichetta "agente" ai dispositivi: solo tu (admin)
  "tagOwners": {
    "tag:agente": ["autogroup:admin"]
  },

  "acls": [
    // Ogni persona raggiunge i propri dispositivi (il tuo iPhone, il Mac, il Pi…)
    { "action": "accept", "src": ["autogroup:member"], "dst": ["autogroup:self:*"] },
    // Ogni persona della tua rete Tailscale raggiunge i servizi del Pi
    { "action": "accept", "src": ["autogroup:member"], "dst": ["mcloud:*"] },
    // Gli agenti raggiungono SOLO la porta del radar. Nessuna regola permette
    // a qualcuno di raggiungere gli agenti: le case degli amici restano chiuse.
    { "action": "accept", "src": ["tag:agente"], "dst": ["mcloud:8787"] }
  ],

  // Test automatici: Tailscale rifiuta di salvare la policy se uno di questi fallisce
  "tests": [
    { "src": "tag:agente", "accept": ["mcloud:8787"], "deny": ["mcloud:22", "mcloud:443", "mcloud:8123"] }
  ]
}
```

Se la tua policy ha già sezioni come `"ssh"`, `"nodeAttrs"` (per esempio per Funnel) o `"grants"`, **lasciale com'erano** e aggiungi solo le parti nuove.

Quella sezione `"tests"` è la cosa più preziosa: se un giorno modifichi le regole e per sbaglio dai agli agenti accesso a qualcos'altro, Tailscale si rifiuta di salvare.

**✅ Verifica.** Dopo aver salvato, dall'iPhone apri Immich, Nextcloud e Home Assistant: devono funzionare come prima. Se hai il Pi del backup o Uptime Kuma, controlla anche quelli. Se qualcosa non va, rimetti il testo che avevi copiato e scrivimi cosa si è rotto.

### 6.2 La chiave per l'agente di un amico

Per ogni amico, nel pannello di Tailscale: **Settings → Keys → Generate auth key**. Lascia *Reusable* spento, *Ephemeral* spento, attiva *Pre-approved* se c'è, e in **Tags** scegli `tag:agente`. Copia la chiave (inizia con `tskey-auth-`): la passerai all'amico, insieme alle istruzioni del prossimo capitolo.

Grazie all'etichetta, il dispositivo dell'amico appartiene alla tua rete come "agente", non come persona: non gli serve un account Tailscale, e la sua chiave non scade.

---

## 7. Installare l'agente da un amico

### 7.1 Cosa serve all'amico

Serve un computer **Linux** sempre acceso, collegato alla rete di casa: un Raspberry Pi, un vecchio PC con Linux, un NAS con Docker. L'agente può girare anche su un PC acceso solo ogni tanto: in quel caso July mostra l'ultima scansione fatta.

**Windows e Mac sono un problema.** Su macOS nmap ha bisogno di root per leggere i MAC, e Docker Desktop (su Mac e su Windows) gira dentro una macchina virtuale che non vede davvero la rete di casa. Si può fare, ma è fragile. Se un amico ha solo Windows o Mac, la soluzione più semplice è un **Raspberry Pi Zero 2 W** dedicato, che costa poco e consuma quasi niente.

Se l'amico usa **già** Tailscale con un suo account, attenzione: un computer sta in una rete Tailscale alla volta. In quel caso meglio un dispositivo dedicato.

### 7.2 L'amico entra in July e collega la casa

1. Mandagli un invito con il sistema di inviti di `auth.ts`.
2. L'amico scrive a July `/collega Casa di Marco` e si salva il token (ha 2 minuti).

Il token è **suo**: le notifiche di casa sua vanno a lui, non a te, e `/rete` gli mostra solo la sua casa.

### 7.3 Tailscale sul dispositivo dell'amico

Sul suo Linux (con la chiave che gli hai dato al capitolo 6.2):

```
curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up --auth-key=tskey-auth-XXXX --hostname=agente-marco
```

**✅ Verifica**, sempre sul suo dispositivo:

```
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://mcloud:8787/agent/v1/scan
```

Deve stampare `401`: raggiunge il radar, e il radar chiede un token. Poi la prova contraria:

```
curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://mcloud:443 || echo "bloccato, bene"
```

Deve dire `bloccato, bene` (o `000`): l'agente non vede nient'altro del tuo server.

### 7.4a Installazione diretta su Linux

Sul dispositivo dell'amico, installa Bun e nmap, dai i permessi a nmap e scarica l'agente:

```
curl -fsSL https://bun.sh/install | bash && sudo apt install -y nmap && sudo setcap cap_net_raw,cap_net_admin,cap_net_bind_service+eip "$(command -v nmap)"
```

```
cd ~ && git clone https://github.com/TUO_UTENTE/july-agent.git && cd july-agent && ~/.bun/bin/bun install
```

Il clone con `https://` funziona se il repository `july-agent` è pubblico, oppure se aggiungi l'amico come collaboratore. Poi `.env` (con il **suo** token e la **sua** subnet, che trova con `ip -4 route | grep -v default`):

```
cd ~/july-agent && printf 'JULY_URL=http://mcloud:8787\nAGENT_TOKEN=IL_SUO_TOKEN\nSUBNET=192.168.1.0/24\n' > .env && chmod 600 .env
```

Infine il servizio systemd, uguale al tuo ma con il suo nome utente al posto di `NOME_UTENTE`:

```
printf '[Unit]\nDescription=July agente radar\nAfter=network-online.target tailscaled.service\nWants=network-online.target\n\n[Service]\nUser=NOME_UTENTE\nWorkingDirectory=/home/NOME_UTENTE/july-agent\nExecStart=/home/NOME_UTENTE/.bun/bin/bun agent.ts\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=multi-user.target\n' | sudo tee /etc/systemd/system/july-agent.service && sudo systemctl daemon-reload && sudo systemctl enable --now july-agent && sudo journalctl -u july-agent -n 20 --no-pager
```

### 7.4b Con Docker (Linux con Docker già installato)

Aggiungi questi due file al repository `july-agent`, così chi ha Docker può usarli.

`Dockerfile`:

```dockerfile
# Immagine ufficiale di Bun (Debian). Meglio fissare una versione precisa
# (quella di `bun --version` sul tuo Pi) invece di "1", che cambia nel tempo.
FROM oven/bun:1

# nmap per la scansione
RUN apt-get update && apt-get install -y --no-install-recommends nmap && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production

# Copiamo solo il codice: il .env NON entra mai nell'immagine
COPY agent.ts ./

CMD ["bun", "agent.ts"]
```

`compose.yaml`:

```yaml
services:
  july-agent:
    build: .
    container_name: july-agent
    # La rete dell'host: senza, il container vedrebbe solo la rete interna di Docker
    network_mode: host
    # Solo i permessi necessari per leggere i MAC, niente "privileged" di Docker
    cap_add:
      - NET_RAW
      - NET_ADMIN
    env_file: .env
    restart: unless-stopped
    # Log a dimensione limitata, così non riempiono il disco col tempo
    logging:
      driver: local
```

> 💡 **Momento giusto per le lezioni su segreti e log dei container.** Il token arriva da `env_file` a runtime e non viene mai copiato nell'immagine; il driver `local` ruota i log da solo invece di farli crescere all'infinito.

L'amico, dopo aver creato il suo `.env` come nel capitolo 7.4a:

```
cd ~/july-agent && docker compose up -d --build && docker compose logs -f --tail=20
```

### 7.5 Verifica finale

**✅** Nel log dell'agente compare `Scansione inviata`, all'amico arriva su Telegram il riepilogo della prima scansione, e `/rete` gli mostra la sua casa. Tu, con `/rete`, continui a vedere solo la tua.

---

## 8. Privacy e fiducia

Anche tra amici, stai facendo girare un tuo programma dentro casa loro e stai raccogliendo dati sulla loro rete: indirizzi MAC, IP, produttori e orari, cioè dati personali. Ecco perché la guida è costruita così.

L'agente fa una cosa sola, una scansione "chi c'è?" della propria rete privata, e non può eseguire comandi che arrivano da July: anche se un giorno qualcuno entrasse nel tuo server, non avrebbe in mano tre computer nelle case dei tuoi amici. Il codice dell'agente è breve e sta in un repository che gli amici possono leggere. Ognuno vede solo la propria casa, e i bottoni controllano sempre che il dispositivo appartenga a chi li preme. I dispositivi spariti da 90 giorni vengono cancellati ogni notte, e `/scollega` cancella subito tutto.

Spiega queste cose agli amici prima di installare l'agente: ci mettono un minuto ad accettare, e la fiducia vale più di qualsiasi funzione.

---

## 9. Problemi comuni

| Sintomo | Causa probabile | Cosa fare |
|---|---|---|
| July non parte, log: `RADAR_HOST mancante` | Manca la riga nel `.env` di July | Aggiungi `RADAR_HOST` come nel capitolo 3.9 |
| July non parte, errore sull'indirizzo (es. `EADDRNOTAVAIL`) | Tailscale non ancora pronto, o IP sbagliato | Controlla `tailscale ip -4` e la regola `After=tailscaled.service` (3.9) |
| L'agente dice `July ha risposto 401` | Token sbagliato o rigenerato | `/scollega`, `/collega`, e metti il nuovo token nel `.env` dell'agente |
| L'agente dice `July ha risposto 429` ogni tanto | Due agenti con lo stesso token, o riavvii ravvicinati | Se è occasionale è normale; se è continuo, c'è un secondo agente con lo stesso token |
| L'agente dice `July ha risposto 400` | Agente e July non parlano la stessa versione | Aggiorna l'agente all'ultima versione del repository |
| L'agente dell'amico non raggiunge `mcloud` | Tailscale spento, o regole di accesso | `tailscale status` sul suo dispositivo; controlla la policy (6.1) |
| Con Docker, `mcloud` non viene trovato | Il container non usa il DNS di Tailscale | Nel `.env` usa l'IP: `JULY_URL=http://100.x.y.z:8787` |
| `/rete` senza produttori, o vuota | nmap ha perso i permessi dopo un aggiornamento | Rilancia il comando `setcap` del capitolo 5.1 |
| Il computer con l'agente non compare in `/rete` | Chi scansiona non vede il proprio MAC | È normale: l'agente salta se stesso |
| Lo stesso telefono notificato più volte come "nuovo" | Indirizzo Wi-Fi privato a rotazione | Sul telefono, imposta l'indirizzo privato su "Fisso" per quella rete |

---

## 10. Idee per dopo

Quando questa versione gira da qualche settimana senza problemi, ci sono estensioni naturali. Un avviso **"agente offline"**, se una casa non manda scansioni da più di un'ora (basta un job croner che guarda `agents.lastSeenAt`). Un bottone **"🚫 Isola"** per la tua sola rete, che chiede ad AdGuard Home di bloccare il dispositivo sconosciuto. Il **rilevamento presenza**, cioè "il tuo telefono è appena arrivato a casa", solo per il tuo telefono o per chi è d'accordo. E un piccolo **storico**: quando un dispositivo è stato visto per la prima volta, e quanto spesso c'è.

Ogni estensione segue le stesse regole di questa guida: il protocollo cambia solo con una nuova versione, ogni modifica dell'utente passa dal lucchetto `agentIdsOf`, e ogni capitolo finisce con una verifica.
