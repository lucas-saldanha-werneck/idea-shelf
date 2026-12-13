import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ResolveInput } from 'claude-code'

import type { Idea, ShelfIdea } from '../types'
import { HOST_CHECKS_MS, STACKED_LINE, hasSection, heading, hostPresent, lookOf, notePrompt, placeSection, showStack } from './stack-guest'
import type { Look, StackHook } from './stack-guest'

// A side shelf: the person parks ideas while Claude works (no model turn),
// edits or deletes them, then sends the whole list to Claude with one press.
// Works alone (its own pane) or as one section of the side-stack pane.

const PANE = 'idea-shelf'
const HEADER = 'Ideas I parked on my idea shelf while we worked:'
const MAX_IDEAS = 200
// In the shared stack the section keeps a row budget, so it never pushes the
// other sections off screen: the first few ideas, then "Show all".
const STACK_SHOWN = 6

const ideas = atom({ plugin: 'idea-shelf', key: 'ideas' } as const, [])
const nextId = atom({ plugin: 'idea-shelf', key: 'nextId' } as const, 1)
const editing = atom({ plugin: 'idea-shelf', key: 'editing' } as const, null)
const expanded = atom({ plugin: 'idea-shelf', key: 'expanded' } as const, false)
// The collapsed empty section's "+ Park" pressed: the input shows.
const adding = atom({ plugin: 'idea-shelf', key: 'adding' } as const, false)
// Counted up to ask side-stack for its pane, silently; side-stack (0.5.1 and
// later) answers with the same number in its `shownBy` entry for this plugin.
// An older one answers nothing.
const showStackAtom = atom({ plugin: 'idea-shelf', key: 'showStack' } as const, 0)
const shownByAtom = atom({ plugin: 'side-stack', key: 'shownBy' } as const, {} as Record<string, number>)
// Published for side-stack: true while this shelf draws inside the stack.
const stackedFlag = atom({ plugin: 'idea-shelf', key: 'stacked' } as const, false)
const loadedFor = atom({ plugin: 'idea-shelf', key: 'loadedFor' } as const, null)

// Line breaks and runs of spaces become one space, so every idea is one line
// of the sent message and the line can be matched when the message enters.
const clean = (raw: string): string => raw.replace(/\s+/g, ' ').trim().slice(0, 1000)

const plain = (i: ShelfIdea): Idea => ({ id: i.id, text: i.text })

// ---- side-stack --------------------------------------------------------------

// side-stack counts as present when its /stack command is live (stack-guest.tsx).
// Checks the host and keeps the published `stacked` flag in step with it. A
// render hook may not write state: there `publish` is false and the write is
// left to a timer.
async function isStacked($: EngineInterface, publish = true): Promise<boolean> {
  const stacked = await hostPresent($)
  try {
    if ((await read($, stackedFlag)) !== stacked) {
      if (publish) await update($, stackedFlag, () => stacked)
      else later($, () => void isStacked($))
    }
  } catch {
    // The flag is a courtesy to side-stack; the shelf works without it.
  }
  return stacked
}

// Runs `fn` as its own dispatch, right after the current one.
function later($: EngineInterface, fn: () => void): void {
  try {
    $.clock.after(0, fn)
  } catch {
    // No clock: the next event does it.
  }
}

// ---- Saved shelf -------------------------------------------------------------
// The shelf is kept in $.store per folder, one key per idea:
// `shelf:<id>:<folder>` holding `{ text }`. The store is one file shared by
// every session of every folder, and Claude Code writes each key under a lock
// on that file, re-reading it first, so two sessions saving at the same moment
// keep both writes. A change therefore never writes the whole shelf back: it
// re-reads the saved shelf, applies itself to that, and then writes only the
// ideas it added or edited and deletes only the ones it removed. Another
// session's idea is never in that write, so it is never lost. Ids are unique
// across sessions (the time in ms, three random digits, then counting up), so
// two sessions never take the same key. Changes in this session run one after
// another. An empty shelf leaves no key. The "sent" marks are never saved.
// Up to 0.3.6 the whole shelf was one key, `ideas:<folder>`: it is read too,
// moved to keys of its own on the first look, and then removed.

type Saved = { items: Idea[]; nextId: number }
/** The saved shelf as one read found it: the shelf, what the per-idea keys
 *  hold, and whether the old single key is still there. */
type Loaded = { saved: Saved; keyed: Map<number, string>; hasOld: boolean }

const SHELF = 'shelf:'
// Claude Code allows store keys of 256 characters at most.
const MAX_KEY = 256
let storeKey = 'ideas:default'
let folderPart = 'default'
let chain: Promise<void> = Promise.resolve()
// Changes this session holds that the store lacks: the store could not be read
// (nothing is written then, it would go over ideas this session never saw), or
// a write failed. `unread` keeps the shelf as this session last knew the
// store, before those changes; the next good read applies the difference
// (adds, edits and deletes, see rebase) to the saved shelf and writes it.
let unread: Saved | null = null
let failureLogged = false

function logOnce($: EngineInterface, text: string): void {
  if (failureLogged) return
  failureLogged = true
  try {
    $.ui.log(text)
  } catch {
    // Nowhere to say it.
  }
}
// The session the shelf was loaded for is kept in the session state itself
// (`loadedFor`), not in a module variable. On a real /clear the engine goes on
// under a new session id, empties $.state and keeps module variables, and
// events can reach the mod between session.end and the emptying; a module
// variable then says "loaded" while the shelf is empty (seen in a real
// session, 0.3.0). A marker in $.state goes when the state goes.

/** A short stable name for a folder path too long to fit in a key. */
function hashed(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0
  }
  return `#${a.toString(16)}${b.toString(16)}`
}

function setFolder(cwd: string): void {
  storeKey = `ideas:${cwd}`
  // A path never starts with '#', so a hashed name never meets a real one.
  folderPart = `${SHELF}${Number.MAX_SAFE_INTEGER}:${cwd}`.length <= MAX_KEY ? cwd : hashed(cwd)
}

const ideaKey = (id: number): string => `${SHELF}${id}:${folderPart}`

/** The idea id in `key` when it is one of this folder's keys. */
function ownId(key: string): number | undefined {
  if (!key.startsWith(SHELF)) return undefined
  const rest = key.slice(SHELF.length)
  const colon = rest.indexOf(':')
  if (colon < 1 || rest.slice(colon + 1) !== folderPart) return undefined
  const id = Number(rest.slice(0, colon))
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function parseSaved(raw: unknown): Saved | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const value = raw as { items?: unknown; nextId?: unknown }
  if (!Array.isArray(value.items)) return undefined
  const seen = new Set<number>()
  const items: Idea[] = []
  for (const one of value.items as Partial<Idea>[]) {
    if (typeof one?.id !== 'number' || typeof one?.text !== 'string' || seen.has(one.id)) continue
    const text = clean(one.text)
    if (text === '') continue
    seen.add(one.id)
    items.push({ id: one.id, text })
  }
  const top = Math.max(Number(value.nextId) || 1, ...items.map(i => i.id + 1))
  return { items: items.slice(-MAX_IDEAS), nextId: top }
}

/** Reads this folder's saved shelf: its own keys, and the old single key. */
async function readShelf($: EngineInterface): Promise<Loaded> {
  const keys = await $.store.keys()
  const keyed = new Map<number, string>()
  for (const key of keys) {
    const id = ownId(key)
    if (id === undefined) continue
    const raw = (await $.store.get(key)) as { text?: unknown } | undefined
    // Gone since the listing (another session deleted it), or not an idea.
    const text = typeof raw?.text === 'string' ? clean(raw.text) : ''
    if (text !== '') keyed.set(id, text)
  }
  const items: Idea[] = [...keyed].map(([id, text]) => ({ id, text }))
  const hasOld = keys.includes(storeKey)
  if (hasOld) {
    for (const one of parseSaved(await $.store.get(storeKey))?.items ?? []) {
      if (!keyed.has(one.id)) items.push(one)
    }
  }
  items.sort((a, b) => a.id - b.id)
  return { saved: { items: items.slice(-MAX_IDEAS), nextId: Math.max(1, ...items.map(i => i.id + 1)) }, keyed, hasOld }
}

// A full store (4 MiB in all): empty shelves of other folders (the old single
// keys) are dropped before one more try. Reported once per process.
async function setWithRoom($: EngineInterface, key: string, value: unknown): Promise<void> {
  try {
    await $.store.set(key, value)
    return
  } catch (first) {
    try {
      for (const other of await $.store.keys()) {
        if (other === storeKey || !other.startsWith('ideas:')) continue
        const shelf = parseSaved(await $.store.get(other))
        if (shelf === undefined || shelf.items.length === 0) await $.store.delete(other)
      }
      await $.store.set(key, value)
    } catch {
      throw first
    }
  }
}

/** Writes the difference between what the keys held and `items`: added and
 *  edited ideas are set, removed ones deleted, and the old single key goes
 *  last. A new id another session took meanwhile moves up. Returns `items`
 *  with the ids as saved. */
async function writeShelf($: EngineInterface, loaded: Loaded, items: Idea[]): Promise<Idea[]> {
  const out: Idea[] = []
  for (const one of items) {
    let id = one.id
    if (loaded.keyed.get(id) !== one.text) {
      const isNew = !loaded.keyed.has(id) && !loaded.saved.items.some(i => i.id === id)
      if (isNew) {
        while (out.some(i => i.id === id) || (await $.store.get(ideaKey(id))) !== undefined) id++
      }
      await setWithRoom($, ideaKey(id), { text: one.text })
    }
    out.push(id === one.id ? one : { id, text: one.text })
  }
  const kept = new Set(out.map(i => i.id))
  for (const id of loaded.keyed.keys()) if (!kept.has(id)) await $.store.delete(ideaKey(id))
  if (loaded.hasOld) await $.store.delete(storeKey)
  return out
}

/** The lowest id a new idea may take now: unique across sessions. */
async function idFloor($: EngineInterface): Promise<number> {
  let now: number
  try {
    now = await $.clock.now()
  } catch {
    now = Date.now()
  }
  return Math.floor(now) * 1000 + Math.floor(Math.random() * 1000)
}

/** `saved` with this session's changes from `before` to `now`: an idea new
 *  here is added with a new id (unless the store already holds it, saved by
 *  an earlier write that stopped halfway), an edit or delete applies only to
 *  an idea the store still holds as this session last saw it. */
function rebase(saved: Saved, before: Idea[], now: Idea[]): Saved {
  const was = new Map(before.map(i => [i.id, i.text]))
  const is = new Map(now.map(i => [i.id, i.text]))
  const has = new Map(saved.items.map(i => [i.id, i.text]))
  const items: Idea[] = []
  for (const i of saved.items) {
    if (was.get(i.id) !== i.text) items.push(i)
    else if (is.has(i.id)) items.push({ id: i.id, text: is.get(i.id)! })
  }
  let next = saved.nextId
  for (const i of now) if (!was.has(i.id) && has.get(i.id) !== i.text) items.push({ id: next++, text: i.text })
  return { items, nextId: next }
}

type Change = (items: Idea[], next: number) => Saved

/** Applies `fn` to the saved shelf (or this session's, without a store) and
 *  shows the result; `write: false` only loads (and moves an old single key). */
function change($: EngineInterface, fn: Change, write = true): Promise<void> {
  const run = chain.then(async () => {
    // Fresh values: a read() answers as of the dispatch's start, and another
    // dispatch may have changed the shelf since; an update that keeps the
    // value resolves with what stands now.
    const local: Saved = { items: (await update($, ideas, c => c)).map(plain), nextId: await update($, nextId, n => n) }
    const floor = await idFloor($)
    let base = local
    let loaded: Loaded | undefined
    let readErr: unknown
    // The store as this read found it: what a failed write leaves `unread` at.
    let seen: Saved = local
    const pending = unread
    try {
      loaded = await readShelf($)
      const fresh: Saved = { items: loaded.saved.items, nextId: Math.max(loaded.saved.nextId, local.nextId, floor) }
      seen = fresh
      base = pending ? rebase(fresh, pending.items, local.items) : fresh
      unread = null
    } catch (err) {
      // No store, or not readable now: this session's shelf is all there is.
      readErr = err
    }
    const result = fn(base.items, Math.max(base.nextId, floor))
    result.items = result.items.slice(-MAX_IDEAS)
    if (loaded === undefined) {
      if (write) {
        // Never written over the store unseen: kept here until the next read.
        unread = unread ?? local
        logOnce($, `idea-shelf could not read the saved shelf (${String(readErr).slice(0, 200)}). Changes stay in this session and are saved once it can be read.`)
      }
    } else if (write || pending || loaded.hasOld) {
      try {
        result.items = await writeShelf($, loaded, result.items)
        result.nextId = Math.max(result.nextId, ...result.items.map(i => i.id + 1))
      } catch (err) {
        // Kept here; the next good read applies it to the saved shelf.
        unread = seen
        logOnce($, `idea-shelf could not save the shelf (${String(err).slice(0, 200)}). Ideas stay for this session only.`)
      }
    }
    // Shown: the result, keeping this session's "sent" marks on ideas it still has.
    await update($, ideas, current =>
      result.items.map(i => {
        const mine = current.find(c => c.id === i.id)
        return mine?.sent !== undefined && mine.text === i.text ? { ...i, sent: mine.sent } : i
      }),
    )
    await update($, nextId, n => Math.max(n, result.nextId))
  })
  chain = run.catch(() => undefined)
  return run
}

async function sessionId($: EngineInterface): Promise<string> {
  try {
    return await $.session.id()
  } catch {
    return ''
  }
}

/** True when the session state holds no shelf loaded for this session id
 *  (a fresh start, or a /clear that emptied the state). */
async function needsLoad($: EngineInterface): Promise<boolean> {
  try {
    return (await read($, loadedFor)) !== (await sessionId($))
  } catch {
    return false
  }
}

/** Loads the saved shelf whenever the state holds none for this session id:
 *  at start, and after a /clear (new id, state emptied, no session.start).
 *  Except at start, it then looks for side-stack again (own pane or stack)
 *  and re-publishes the `stacked` flag. */
async function ensureLoaded($: EngineInterface, atStart = false): Promise<void> {
  const sid = await sessionId($)
  try {
    // Fresh: the value as it stands now, not as this dispatch began.
    if ((await update($, loadedFor, v => v)) === sid) return
  } catch {
    return
  }
  await change($, (items, n) => ({ items, nextId: n }), false).catch(() => undefined)
  await update($, loadedFor, () => sid).catch(() => undefined)
  if (!atStart) await placePane($)
}

// A render may not write state: it schedules the reload and draws what the
// store holds meanwhile. Several scheduled reloads are harmless: the first
// sets the marker and the rest return at once.
async function shelfForRender($: EngineInterface): Promise<ShelfIdea[] | undefined> {
  if (!(await needsLoad($))) return undefined
  later($, () => void ensureLoaded($).catch(() => undefined))
  try {
    return (await readShelf($)).saved.items
  } catch {
    return undefined
  }
}

const registerCommand = ($: EngineInterface) =>
  $.command.register({
    name: 'ideas',
    description: 'Open the idea shelf (or: /ideas <text> to park one, /ideas send)',
    argumentHint: '<idea>|send',
  })

// ---- Pane --------------------------------------------------------------------

const openPane = async ($: EngineInterface, focus = false): Promise<void> => {
  const count = (await update($, ideas, c => c)).length
  await $.ui.open({
    id: PANE,
    title: count > 0 ? `Ideas (${count})` : 'Ideas',
    columns: 21,
    ...(focus ? { focus: true as const } : {}),
  })
}

// Brings the own pane up to date: opened (or retitled) while side-stack is
// absent, closed while it is present. Never costs an idea.
const placePane = async ($: EngineInterface): Promise<void> => {
  try {
    if (await isStacked($)) await $.ui.close({ id: PANE })
    else await openPane($)
  } catch {
    // The engine said no (headless, narrow window): the shelf is unchanged.
  }
}

// Something the person must see: inside the stack, ask side-stack for its pane
// with nothing in the chat (its showStack counter). Not when the pane is open
// already, or the person reads from Remote Control (no pane shows there).
// `asked` (a bare /ideas) always asks. An older side-stack answers nothing:
// then /stack runs, as before, and if that is refused, the own pane.
const bringForward = async ($: EngineInterface, asked = false): Promise<boolean> =>
  showStack(
    $,
    {
      ask: () => update($, showStackAtom, n => (n ?? 0) + 1),
      answer: async () => (await read($, shownByAtom))?.['idea-shelf'] ?? 0,
      fallback: async () => {
        await $.command.run({ command: 'stack' }).catch(() => openPane($, true).catch(() => undefined))
      },
    },
    asked,
  ).catch(() => false)

// ---- Shelf changes -----------------------------------------------------------

const addIdea = async ($: EngineInterface, raw: string): Promise<void> => {
  const text = clean(raw)
  if (text === '') return
  // Queued at once (no await before), so ideas get ids in the order parked.
  // Every change starts from the saved shelf, so no load is needed first.
  await change($, (items, n) => ({ items: [...items, { id: n, text }], nextId: n + 1 }))
  await update($, adding, () => false).catch(() => undefined)
  await placePane($)
}

const editIdea = async ($: EngineInterface, id: number, raw: string): Promise<void> => {
  const text = clean(raw)
  await update($, editing, () => null)
  // A waiting idea is not changed: the message already carries it.
  if ((await read($, ideas)).some(i => i.id === id && i.sent !== undefined)) return
  await change($, (items, n) => ({
    items: text === '' ? items.filter(i => i.id !== id) : items.map(i => (i.id === id ? { ...i, text } : i)),
    nextId: n,
  }))
  await placePane($)
}

const removeIdea = async ($: EngineInterface, id: number): Promise<void> => {
  if ((await read($, ideas)).some(i => i.id === id && i.sent !== undefined)) return
  await update($, editing, v => (v === id ? null : v))
  await change($, (items, n) => ({ items: items.filter(i => i.id !== id), nextId: n }))
  await placePane($)
}

// By id AND text: an idea edited meanwhile (here or in another session), or a
// new idea under a reused id, is not the one that was sent, and stays.
const removeSent = async ($: EngineInterface, gone: Idea[]): Promise<void> => {
  const isGone = (i: Idea) => gone.some(g => g.id === i.id && g.text === i.text)
  await change($, (items, n) => ({ items: items.filter(i => !isGone(i)), nextId: n }))
  await placePane($)
}

// ---- Ideas from outside --------------------------------------------------------
// Another program (a phone page, a chat bridge, the idea-shelf-add script)
// parks an idea for a folder by dropping one JSON file in the inbox folder:
// `{ "folder": "<absolute path>", "text": "...", "source": "<who>" }`, written
// under a temporary name and renamed to `<ms>-<random>.json`, so a file is
// never seen half written and none is ever written over. The inbox is
// $IDEA_SHELF_INBOX, or ~/.local/share/idea-shelf/inbox. A session of that
// folder claims the file by renaming it to a name of its own (a failed rename:
// another session took it), adds the idea with an " [ext]" tag, and removes
// the file. The store is never written by anyone but this mod.

const EXT = ' [ext]'
const INBOX_EVERY_MS = 10_000
// Every third look also re-reads the saved shelf, so the other open sessions
// of the folder show an idea that one of them took in.
const RELOAD_EVERY = 3
// A claimed file still there after this long: its session stopped halfway.
// It goes back to the inbox (a second copy of an idea beats a lost one).
const STALE_CLAIM_MS = 10 * 60_000
const MAX_INBOX_FILE = 64 * 1024

let cwd = ''
// Where each folder named in the inbox really is (links followed), looked up
// once: a writer may spell the folder another way than this session's cwd.
const realOf = new Map<string, string | undefined>()
let inboxTimer: { cancel: () => void } | undefined
let importing = false
let inboxTicks = 0

async function inboxDir($: EngineInterface): Promise<string | undefined> {
  const own = (await $.env.get('IDEA_SHELF_INBOX').catch(() => undefined))?.trim()
  if (own) return own.replace(/\/+$/, '')
  const home = (await $.env.get('HOME').catch(() => undefined))?.trim()
  return home ? `${home.replace(/\/+$/, '')}/.local/share/idea-shelf/inbox` : undefined
}

/** An outside idea as it goes on the shelf: one line, tagged [ext]. */
function extText(raw: string): string {
  const text = clean(raw)
  if (text === '' || /\[ext\]$/.test(text)) return text
  return `${text.slice(0, 1000 - EXT.length).trimEnd()}${EXT}`
}

async function realPath($: EngineInterface, path: string): Promise<string | undefined> {
  if (!realOf.has(path)) {
    if (realOf.size > 200) realOf.clear()
    realOf.set(path, (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath)
  }
  return realOf.get(path)
}

/** True when `folder` is this session's folder, as spelled or where it leads. */
async function isMyFolder($: EngineInterface, folder: unknown): Promise<boolean> {
  if (typeof folder !== 'string' || folder === '') return false
  if (folder === cwd) return true
  const [mine, theirs] = [await realPath($, cwd), await realPath($, folder)]
  return mine !== undefined && mine === theirs
}

/** Takes in this folder's ideas waiting in the inbox. True when one was added. */
async function importInbox($: EngineInterface): Promise<boolean> {
  if (importing || cwd === '') return false
  importing = true
  let added = false
  const requests: SendRequest[] = []
  try {
    const dir = await inboxDir($)
    if (dir === undefined) return false
    const entries = await $.fs.list(dir).catch(() => [])
    if (entries.length === 0) return false
    const sid = (await sessionId($)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'session'
    let now = Date.now()
    try {
      now = await $.clock.now()
    } catch {
      // The process clock will do.
    }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.kind !== 'file') continue
      const path = `${dir}/${entry.name}`
      const stale = /^(.+\.json)\.taken-([A-Za-z0-9_-]+)$/.exec(entry.name)
      if (stale) {
        // This session's own claim: a send still on its way (it removes the file once settled).
        if (stale[2] === sid) continue
        if (entry.mtimeMs > 0 && now - entry.mtimeMs > STALE_CLAIM_MS) await $.fs.rename(path, `${dir}/${stale[1]}`).catch(() => undefined)
        continue
      }
      if (!entry.name.endsWith('.json') || entry.size > MAX_INBOX_FILE) continue
      let one: { folder?: unknown; text?: unknown; send?: unknown }
      try {
        one = JSON.parse(await $.fs.read(path)) as { folder?: unknown; text?: unknown; send?: unknown }
      } catch {
        continue
      }
      if (one === null || typeof one !== 'object') continue
      const request = sendRequestOf(one.send)
      if ((typeof one.text !== 'string' && request === undefined) || !(await isMyFolder($, one.folder))) continue
      const taken = `${path}.taken-${sid}`
      try {
        await $.fs.rename(path, taken)
      } catch {
        continue
      }
      if (request !== undefined) {
        // Sent after the ideas taken in this look, so an idea and a Send for
        // it left together find the idea on the shelf. The claimed file stays
        // until the send settles: if this session stops first (a long turn,
        // then closed), another session puts it back after 10 minutes. Written
        // again so that clock starts now, not when the request was left.
        await $.fs.write(taken, JSON.stringify(one)).catch(() => undefined)
        requests.push({ ...request, taken })
        continue
      }
      const text = extText(String(one.text))
      if (text !== '') {
        try {
          await change($, (items, n) => ({ items: [...items, { id: n, text }], nextId: n + 1 }))
          added = true
        } catch {
          await $.fs.rename(taken, path).catch(() => undefined)
          continue
        }
      }
      await $.fs.remove(taken).catch(() => undefined)
    }
  } catch {
    // The inbox is a courtesy: a look that fails is tried again at the next tick.
  } finally {
    importing = false
  }
  if (added) await placePane($)
  // Not awaited: a prompt from a mod waits until Claude's turn ends.
  for (const request of requests) {
    void sendFromOutside($, request)
      .catch(() => undefined)
      .then(() => (request.taken ? $.fs.remove(request.taken).catch(() => undefined) : undefined))
  }
  return added
}

// ---- Send from outside ---------------------------------------------------------
// Another program can also ask the session of a folder to send one idea to
// Claude, with an optional note: an inbox file without `text` and with
// `"send": { "id": <idea id>, "idea": "<its text>", "note": "..." }`. 0.5.0
// sessions skip such a file (no `text`), so it waits for a session that knows
// it; with no session open in the folder, the next one that opens sends it.
// The idea goes the same way as its own Send button, with a line under the list
// saying it came from outside, plus the note. An idea no longer on the shelf
// (deleted, or already sent) is not sent; a request without an id sends the
// shelf idea with that text, or the text alone when the shelf has none.

type SendRequest = { id?: number; idea: string; note: string; taken?: string }
const OUTSIDE = 'Sent to this session from outside it: please implement this idea now.'
const MAX_NOTE = 2000

function sendRequestOf(raw: unknown): SendRequest | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const value = raw as { id?: unknown; idea?: unknown; note?: unknown }
  const id = typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0 ? value.id : undefined
  const idea = typeof value.idea === 'string' ? clean(value.idea) : ''
  if (id === undefined && idea === '') return undefined
  const note = typeof value.note === 'string' ? value.note.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE) : ''
  return { id, idea, note }
}

const outsideNote = (note: string): string => (note === '' ? OUTSIDE : `${OUTSIDE}\nMy note: ${note}`)

async function sendFromOutside($: EngineInterface, request: SendRequest): Promise<void> {
  await ensureLoaded($)
  // The saved shelf as it stands now (another session may have sent it).
  await change($, (items, n) => ({ items, nextId: n }), false).catch(() => undefined)
  const shelf = await read($, ideas)
  const target =
    request.id !== undefined
      ? shelf.find(i => i.id === request.id)
      : shelf.find(i => i.sent === undefined && (i.text === request.idea || i.text === extText(request.idea)))
  if (target !== undefined) {
    // Already waiting: the message on its way carries it.
    if (target.sent === undefined) await sendAll($, target.id, outsideNote(request.note))
    return
  }
  if (request.id !== undefined || request.idea === '') {
    try {
      $.ui.toast('An idea sent from outside is no longer on the shelf. Nothing was sent.')
    } catch {
      // Nowhere to say it.
    }
    return
  }
  await $.prompt.submit({ text: `${HEADER}\n1. ${request.idea}\n\n${outsideNote(request.note)}` })
}

async function inboxTick($: EngineInterface): Promise<void> {
  if (await importInbox($)) return
  if (++inboxTicks % RELOAD_EVERY !== 0) return
  const before = (await read($, ideas).catch(() => [])).length
  await change($, (items, n) => ({ items, nextId: n }), false).catch(() => undefined)
  if ((await read($, ideas).catch(() => [])).length !== before) await placePane($)
}

function watchInbox($: EngineInterface): void {
  inboxTimer?.cancel()
  try {
    inboxTimer = $.clock.every(INBOX_EVERY_MS, () => void inboxTick($).catch(() => undefined))
  } catch {
    // No clock: the start's one look is all.
    inboxTimer = undefined
  }
}

// ---- Send --------------------------------------------------------------------
// Send does not empty the shelf first. The ideas stay, marked "sent, waiting
// for Claude", until the message enters the chat: the submit resolves (the
// engine resolves it with the prompt that entered; a mod's prompt enters once
// the session is idle), or the mod sees its own prompt pass, or the turn it
// starts. Each Send remembers its own ideas, so two Sends of the same text
// never take each other's ideas. A drop or an error only removes the marks.
// The ideas are claimed in one atomic update of the shelf, so two Sends at
// once never send the same idea twice, and an idea parked meanwhile stays.

type Sent = { ids: number[]; items: Idea[]; message: string; lines: string[] }
const sends = new Map<number, Sent>()
// Sends made before a /clear: their ideas came back as normal ideas. If the
// message enters after all, they still leave (else they would go twice).
const abandoned = new Map<number, Sent>()
let sendCount = 0

const unsentIdeas = async ($: EngineInterface): Promise<ShelfIdea[]> =>
  (await read($, ideas)).filter(i => i.sent === undefined)

// `only`: the one idea a row's Send sends; absent, every idea not sent yet.
// `note`: text set under the list (a Send from outside the session, below).
const sendAll = async ($: EngineInterface, only?: number, note?: string): Promise<void> => {
  await ensureLoaded($)
  // The saved shelf as it stands now: ideas another session already sent (and
  // that left the store) must not go again.
  await change($, (items, n) => ({ items, nextId: n }), false).catch(() => undefined)
  const no = ++sendCount
  let list: Idea[] = []
  await update($, ideas, current => {
    const isPicked = (i: ShelfIdea) => i.sent === undefined && (only === undefined || i.id === only)
    list = current.filter(isPicked).map(plain)
    return list.length === 0 ? current : current.map(i => (isPicked(i) ? { ...i, sent: no } : i))
  })
  if (list.length === 0) return
  const ids = list.map(i => i.id)
  const lines = list.map((i, n) => `${n + 1}. ${i.text}`)
  const message = [HEADER, ...lines].join('\n') + (note ? `\n\n${note}` : '')
  sends.set(no, { ids, items: list, message, lines })
  let delivered = false
  try {
    await update($, editing, v => (v !== null && ids.includes(v) ? null : v))
    await placePane($)
    const result = await $.prompt.submit({ text: message })
    delivered = result.drop === undefined
  } catch {
    delivered = false
  }
  const mine = sends.get(no) ?? abandoned.get(no)
  const wasAbandoned = !sends.has(no)
  sends.delete(no)
  abandoned.delete(no)
  // Already gone: it entered and left through the prompt or turn hook.
  if (mine === undefined) return
  if (delivered) {
    await removeSent($, mine.items)
    return
  }
  if (wasAbandoned) return
  await update($, ideas, current => current.map(i => (i.sent === no ? plain(i) : i)))
  $.ui.toast('Ideas not delivered. They are back on the shelf.')
}

// A message entered the chat (the mod's own prompt, or a turn starting): the
// oldest Send whose message it is leaves the shelf; nothing else does.
const ideasEntered = async ($: EngineInterface, text: string): Promise<void> => {
  if (!text.includes(HEADER)) return
  const textLines = new Set(text.split('\n').map(l => l.trim()))
  const pending = [...sends, ...abandoned].sort((a, b) => a[0] - b[0])
  for (const [no, one] of pending) {
    if (!text.includes(one.message) && !one.lines.every(l => textLines.has(l))) continue
    sends.delete(no)
    abandoned.delete(no)
    await removeSent($, one.items)
    return
  }
}

// ---- Drawing -----------------------------------------------------------------

// One view for both looks (terminal and app, see stack-guest.tsx); today they
// draw the same tree. Inside the stack the keys carry an `idea-` prefix (other
// sections share the tree), a heading names the section, an empty shelf folds
// to that one line, and only the first few ideas show until "Show all".
async function drawShelf<E extends ResolveInput>($: EngineInterface, e: E, look: Look, stacked: boolean) {
  const table = $.ui.resolve(e)
  const { Box, Text, Button } = table
  // The mobile app draws no text field yet: /ideas <text> parks one there.
  const Input = 'Input' in table ? table.Input : undefined
  const k = stacked ? 'idea-' : ''
  const fromStore = await shelfForRender($)
  const list = fromStore ?? (await read($, ideas))
  const editId = await read($, editing)
  const isExpanded = await read($, expanded)
  const isAdding = await read($, adding)
  const unsent = list.filter(i => i.sent === undefined).length
  const shown = stacked && !isExpanded ? list.slice(0, STACK_SHOWN) : list
  // With one idea left to send and its row shown, that row's Send is the shelf's
  // Send. Otherwise a Send button under the list sends every idea not sent yet
  // (also the one idea past the row budget, so it is never without a Send).
  const rowIsSend = unsent === 1 && shown.some(i => i.sent === undefined)

  const hint = <Text key={`${k}hint`} dimColor>Type /ideas your idea to park one.</Text>
  if (stacked && list.length === 0 && !isAdding) {
    // Folded: one line. "+ Park" opens the input; with no input (mobile), the hint.
    const park =
      Input !== undefined ? (
        <Button key="idea-park" plain onPress={() => update($, adding, () => true)}>
          + Park
        </Button>
      ) : undefined
    return (
      <Box flexDirection="column">
        {heading($, e, look, 'idea-shelf', 'Ideas', '0', park)}
        {Input === undefined && hint}
      </Box>
    )
  }

  return (
    <Box key="shelf" flexDirection="column">
      {stacked && heading($, e, look, 'idea-shelf', 'Ideas', String(list.length))}
      {Input !== undefined ? (
        <Input
          key={`${k}new`}
          placeholder="Park an idea"
          submitLabel="park"
          {...(stacked && list.length === 0 ? { autoFocus: true as const } : {})}
          onSubmit={(value: string) => addIdea($, value)}
        />
      ) : (
        hint
      )}
      {list.length === 0 && <Text dimColor>No ideas parked.</Text>}
      {shown.map(i => {
        const isWaiting = i.sent !== undefined
        const sendKey = rowIsSend ? `${k}send` : `${k}send-${i.id}`
        return (
          <Box key={`idea-${i.id}`} flexDirection="column">
            {editId === i.id && Input !== undefined && !isWaiting ? (
              <Input
                key={`${k}edit-input-${i.id}`}
                value={i.text}
                submitLabel="save"
                autoFocus
                onSubmit={(value: string) => editIdea($, i.id, value)}
              />
            ) : (
              <Text wrap="wrap">• {i.text}</Text>
            )}
            {isWaiting ? (
              // Waiting: no Send, Edit or Delete, the message already carries it.
              <Text dimColor>waiting</Text>
            ) : (
              // One row: Send (the main action), Edit, Delete (in red).
              <Box flexDirection="row" gap={1}>
                <Button key={sendKey} variant="primary" onPress={() => sendAll($, i.id)}>
                  Send
                </Button>
                {Input !== undefined && (
                  <Button key={`${k}edit-${i.id}`} plain onPress={() => update($, editing, v => (v === i.id ? null : i.id))}>
                    {editId === i.id ? 'Cancel' : 'Edit'}
                  </Button>
                )}
                <Button key={`${k}del-${i.id}`} label="Delete" plain onPress={() => removeIdea($, i.id)}>
                  <Text color="error">Delete</Text>
                </Button>
              </Box>
            )}
          </Box>
        )
      })}
      {stacked && list.length > STACK_SHOWN && (
        <Button key="idea-more" plain onPress={() => update($, expanded, v => !v)}>
          {isExpanded ? 'Show fewer' : `Show all ${list.length}`}
        </Button>
      )}
      {unsent > 0 && !rowIsSend && (
        <Button key={`${k}send`} variant="primary" onPress={() => sendAll($)}>
          {unsent > 1 ? `Send all ${unsent}` : 'Send 1'}
        </Button>
      )}
    </Box>
  )
}

// ---- Hooks -------------------------------------------------------------------

// Inside the side-stack pane: this section (only while side-stack is really
// there), then every other section below. See stack-guest.tsx for the two
// registrations and the slot side-stack may leave for it.
async function drawStacked<E extends ResolveInput>($: EngineInterface, e: E, look: Look) {
  if (!(await isStacked($, false))) return null
  return drawShelf($, e, look, true)
}
const drawInStack: StackHook = async ($, e, next) => {
  const below = await next(e)
  if (hasSection(below, 'idea-shelf')) return below
  // A broken section never takes the others down.
  return placeSection($, e, below, 'idea-shelf', await drawStacked($, e, lookOf(e.surface)).catch(() => null))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    setFolder(e.cwd)
    cwd = e.cwd
    realOf.clear()
    await ensureLoaded($, true)
    await registerCommand($)
    // Ideas other programs left for this folder, now and every 10 s.
    await importInbox($).catch(() => false)
    watchInbox($)
    // Plugin load order is unknown: the host may set its flag after this
    // start. Look again a moment later, and at 1 s, 5 s, 15 s and 60 s.
    try {
      for (const ms of HOST_CHECKS_MS) $.clock.after(ms, () => void placePane($))
    } catch {
      // No clock: look now.
      void placePane($)
    }
    return next(e)
  })

  // A /clear ends the session; the process goes on under a new id with no
  // session.start. The waiting marks go (the ideas come back as normal ideas)
  // and the shelf is loaded again on the next look, from the store.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      for (const [no, one] of sends) abandoned.set(no, one)
      sends.clear()
      await update($, ideas, current => current.map(plain)).catch(() => undefined)
    }
    return next(e)
  })

  on('command.run', { command: 'ideas' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg.toLowerCase() === 'send') {
      await ensureLoaded($)
      const count = (await unsentIdeas($)).length
      if (count === 0) return { text: 'No ideas to send.' }
      // Not awaited: a prompt from a mod waits until Claude's turn ends.
      void sendAll($).catch(() => undefined)
      return { text: `Sending ${count} idea${count === 1 ? '' : 's'} to Claude.` }
    }
    if (arg !== '') {
      await addIdea($, arg)
      if (await isStacked($)) await bringForward($)
      return { text: 'Idea parked on the shelf.' }
    }
    if (await isStacked($)) {
      await bringForward($, true)
      return { text: 'Stack pane opened.' }
    }
    await openPane($, true)
    return { text: 'Idea shelf opened.' }
  })

  // The mod's own prompt entering: once the hooks beneath let it in (no drop),
  // its ideas leave.
  on('prompt.submit', async ($, e, next) => {
    await ensureLoaded($).catch(() => undefined)
    const origin = e.origin as { kind: string; name?: string } | undefined
    notePrompt(origin?.kind)
    const isMine = origin?.kind === 'plugin' && (origin.name ?? '').split('@')[0] === $.plugin.name.split('@')[0]
    const result = await next(e)
    if (isMine && result.drop === undefined) await ideasEntered($, e.text ?? '').catch(() => undefined)
    return result
  }).catch(($, e, next) => next(e))

  // The sent ideas' turn starting: they entered.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await ensureLoaded($).catch(() => undefined)
      await ideasEntered($, e.text).catch(() => undefined)
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    if (await isStacked($, false)) {
      // Opened before side-stack loaded: a render may not write state or close, so close from a timer.
      try {
        $.clock.after(0, () => void placePane($))
      } catch {
        // No clock: the next check closes it.
      }
      const { Text } = $.ui.resolve(e)
      return <Text dimColor>{STACKED_LINE}</Text>
    }
    return drawShelf($, e, lookOf(e.surface), false)
  })

  on('ui.render', { component: 'Pane', requestId: 'side-stack', plugin: '*' }, drawInStack)
  on('ui.render', { component: 'Pane', requestId: 'side-stack' }, drawInStack)
}
