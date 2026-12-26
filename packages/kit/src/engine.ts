/**
 * The sync: one full listing of the source, three verbs against the index.
 *
 * **Add** and **change** are the easy half, because ingest is idempotent on
 * `(layer, external_id)` plus the content hash: everything the source offers
 * is mapped, hashed, and sent only when the hash moved. **Remove** is the
 * whole reason the state exists — the index cannot know the source dropped
 * something, so the engine compares what a *complete* listing contained with
 * what it remembered, and removes the difference. A listing that did not
 * complete removes nothing; see `State.unseen`.
 *
 * The index is behind a four-method port so the engine is driven against a
 * fake in the suite and against the real SDK in the connector. The fake is
 * for the engine's own arithmetic; what the real index does with a request is
 * measured in the live run, where a connector's three verbs are checked by
 * searching.
 */
import { createHash } from 'node:crypto'
import { compile, MissingField, type Fields, type Template } from './expression.js'
import type { State } from './state.js'

/** One thing the source offers: an identity, a cheap version when it has one, and its fields. */
export interface Item {
  readonly id: string
  /** Something that changes when the content changes — a blob hash, an ETag, an updated_at. Lets an unchanged item skip its fetch. */
  readonly version?: string
  readonly fields: Fields
  /** The listing already decided this item is not to be sent. */
  readonly skip?: Skipped
  /**
   * Field values this item was rendered with before, for a source that changed
   * how it names a document: where the state holds a row under the former name
   * and none under the present one, the former is kept, so an upgrade neither
   * removes nor duplicates what is already indexed.
   */
  readonly former?: Fields
}

/**
 * "Count this item, do not send it", with why. A class rather than a field name,
 * because fields are the source's data — a column, a document key, a header —
 * and nothing in that data may be able to say this.
 */
export class Skipped {
  constructor(
    readonly reason: SkipReason,
    readonly detail: string,
  ) {}
}

/**
 * The source could not read **this one item**, and reading the others is not in
 * question: an object the store refuses, a file that may not be downloaded. The
 * sweep counts it as failed, keeps what the index holds of it, and goes on.
 * Anything else `fetch` throws is the source itself failing, which ends the
 * sweep without removing anything.
 */
export class ItemUnreadable extends Error {
  override readonly name = 'ItemUnreadable'
}

export interface Source {
  /** A complete listing. Ending normally is what licenses removal; throwing does not. */
  list(): AsyncIterable<Item>
  /**
   * The expensive part — fields the listing did not carry, the content among
   * them — or a `Skipped`. `bytes` (a `Uint8Array`) with `content_type` carries
   * a binary document — a PDF, an office file — which goes to the index as a
   * file under that type instead of through the `content` template.
   */
  fetch(item: Item): Promise<Fields | Skipped>
}

export type MetadataValue = string | number | boolean | readonly (string | number | boolean)[]

export interface Mapped {
  readonly layer: string
  readonly externalId: string
  readonly title: string | undefined
  /** The document as text; absent for a binary document, which carries `bytes` instead. */
  readonly content: string | undefined
  /** A binary document: the bytes and the type the index is told, never sniffed. */
  readonly bytes?: Uint8Array
  readonly contentType?: string
  readonly metadata: Readonly<Record<string, MetadataValue>>
}

export interface MappingSpec {
  readonly layer: string
  readonly externalId: string
  readonly title?: string
  readonly content: string
  readonly metadata?: Readonly<Record<string, string>>
}

export interface Mapping {
  readonly layer: Template
  readonly externalId: Template
  readonly title: Template | undefined
  readonly content: Template
  readonly metadata: Readonly<Record<string, Template>>
  /** Every field any template reads. */
  readonly fields: readonly string[]
}

const METADATA_KEY = /^[a-z][a-z0-9_]{0,63}$/

export function compileMapping(spec: MappingSpec, where = 'mapping'): Mapping {
  const metadata: Record<string, Template> = {}
  for (const [key, source] of Object.entries(spec.metadata ?? {})) {
    if (!METADATA_KEY.test(key)) {
      throw new Error(`${where}: metadata key ${JSON.stringify(key)} must be lower-case letters, digits and underscores`)
    }
    metadata[key] = compile(source, `${where}.metadata.${key}`)
  }
  const layer = compile(spec.layer, `${where}.layer`)
  const externalId = compile(spec.externalId, `${where}.external_id`)
  const title = spec.title === undefined ? undefined : compile(spec.title, `${where}.title`)
  const content = compile(spec.content, `${where}.content`)
  const fields = [...new Set([layer, externalId, title, content, ...Object.values(metadata)].flatMap((t) => t?.fields ?? []))]
  return { layer, externalId, title, content, metadata, fields }
}

export interface Index {
  add(doc: Mapped): Promise<{ documentId: string; unchanged: boolean }>
  /** `false` when the index no longer has it, which is the outcome wanted either way. */
  remove(documentId: string): Promise<boolean>
}

/** How the index refused one document, as the engine classifies it. */
export class IndexRefusal extends Error {
  override readonly name = 'IndexRefusal'
  constructor(
    readonly reason: 'layer_missing' | 'rejected',
    message: string,
  ) {
    super(message)
  }
}

/**
 * The index has no room for this request now, and said when it will: a `429`
 * with its `Retry-After`. Not a refusal of the document — the same request
 * succeeds later — and not a failure of the index, which is working exactly
 * as configured. `retryAfterSeconds` is undefined when the index named no time.
 */
export class IndexBusy extends Error {
  override readonly name = 'IndexBusy'
  constructor(
    readonly retryAfterSeconds: number | undefined,
    message: string,
  ) {
    super(message)
  }
}

/**
 * The longest wait sat through inside a sweep. The core's per-caller budget
 * refills in seconds and is worth waiting for; its ingest budget is hourly,
 * and sitting on an open listing — a cursor, an IMAP session, a bucket
 * page — for most of an hour is how that listing times out under the sweep.
 */
export const MAX_WAIT_SECONDS = 60
/** How many short waits one request is given before the sweep pauses instead. */
export const MAX_WAITS = 3

export type SkipReason = 'layer_missing' | 'rejected' | 'missing_field' | 'empty' | 'oversize' | 'binary' | 'unmapped' | 'unreadable' | 'duplicate'

/** The skips an item's own bytes decide, which are the only ones worth remembering by version. */
const REMEMBERED: ReadonlySet<string> = new Set<SkipReason>(['missing_field', 'empty', 'oversize', 'binary', 'unreadable'])

export interface SweepReport {
  readonly sweep: number
  readonly startedAt: string
  readonly finishedAt: string
  /** The listing ended normally, so removal ran. */
  readonly complete: boolean
  readonly listed: number
  readonly added: number
  readonly changed: number
  readonly unchanged: number
  readonly removed: number
  readonly skipped: Readonly<Record<string, number>>
  /** Adds and removes the index could not take this time; retried next sweep. */
  readonly failed: number
  /**
   * Adds and removes held back because the index said it had no room until
   * later. Nothing about them is remembered, so the next sweep sends them;
   * they are not failures, and a run that only deferred did nothing wrong.
   */
  readonly deferred: number
  /** When the index said it would take documents again, while it was still refusing at the end of the sweep. */
  readonly resumeAt: string | null
  readonly error: string | undefined
}

export interface Reporter {
  skipped(reason: SkipReason, item: string, detail: string): void
  failed(verb: 'read' | 'add' | 'remove', item: string, detail: string): void
  /** Once per pause: the index refused for longer than a sweep waits, and sending stops until `resumeAt`. */
  paused(verb: 'add' | 'remove', item: string, retryAfterSeconds: number | undefined, detail: string): void
}

/** Fixed metadata every document carries, merged under the mapping's own. */
export interface Provenance {
  readonly connector: string
  readonly source: string
}

export interface SweepOptions {
  readonly source: Source
  readonly mapping: Mapping
  readonly index: Index
  readonly state: State
  readonly provenance: Provenance
  readonly report: Reporter
  readonly now?: () => Date
  /** How a short wait is slept; a seam so the suite does not sit through one. */
  readonly sleep?: (ms: number) => Promise<void>
  readonly maxBytes?: number
}

export async function sweep(options: SweepOptions): Promise<SweepReport> {
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const { source, mapping, index, state, report } = options
  const id = state.beginSweep(now())
  const startedAt = now().toISOString()
  const skipped: Record<string, number> = {}
  const skip = (reason: SkipReason, item: string, detail: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
    report.skipped(reason, item, detail)
  }
  let listed = 0
  let added = 0
  let changed = 0
  let unchanged = 0
  let removed = 0
  let failed = 0
  let deferred = 0
  let complete = false
  let error: string | undefined

  // While the index is out of room for a verb, nothing of it is sent and the
  // listing goes on: a listing that completes is what licenses removal, and it
  // costs the index nothing. `Infinity` is a refusal that named no time —
  // paused for the rest of this sweep. A pause that expires mid-sweep resumes
  // sending, so a long listing over a busy index still moves as fast as the
  // index allows. Adds and removes pause apart: a spent ingest budget says
  // nothing about removals, and a steady inflow must not hold them back forever.
  const pausedUntil: { add?: number; remove?: number } = {}
  const paused = (verb: 'add' | 'remove'): boolean => {
    const until = pausedUntil[verb]
    if (until === undefined) return false
    if (now().getTime() < until) return true
    delete pausedUntil[verb]
    return false
  }
  const DEFERRED = Symbol('deferred')
  /** One request to the index, sitting through a short refusal and pausing on a long one. */
  const withRoom = async <T>(verb: 'add' | 'remove', item: string, call: () => Promise<T>): Promise<T | typeof DEFERRED> => {
    for (let waits = 0; ; waits++) {
      if (paused(verb)) return DEFERRED
      try {
        return await call()
      } catch (e) {
        if (!(e instanceof IndexBusy)) throw e
        const seconds = e.retryAfterSeconds
        if (seconds !== undefined && seconds <= MAX_WAIT_SECONDS && waits < MAX_WAITS) {
          // At least a second: a `Retry-After: 0` is the index saying "now",
          // and a request sent in the same instant meets the same count.
          await sleep(Math.max(1, seconds) * 1000)
          continue
        }
        pausedUntil[verb] = seconds === undefined ? Number.POSITIVE_INFINITY : now().getTime() + seconds * 1000
        report.paused(verb, item, seconds, e.message)
        return DEFERRED
      }
    }
  }

  // Which document each item of this sweep named. A second item naming one
  // already taken is not sent: it would replace the first one's text, and a
  // name a source's writer can choose — a header, a key, a file name — would
  // let them replace somebody else's.
  const claimed = new Set<string>()
  const claim = (key: DocumentKey): boolean => {
    const k = JSON.stringify([key.layer, key.externalId])
    if (claimed.has(k)) return false
    claimed.add(k)
    return true
  }
  const keep = (key: DocumentKey | undefined): void => {
    if (key !== undefined) state.markSeen(id, key.layer, key.externalId)
  }
  // Set where an item could not be read and nothing names its document: any
  // row might be its, so this sweep removes none.
  let blind = false
  const unreadable = (itemId: string, key: DocumentKey | undefined, e: unknown): void => {
    if (key === undefined) blind = true
    keep(key)
    failed += 1
    report.failed('read', itemId, e instanceof Error ? e.message : String(e))
  }

  try {
    for await (const listedItem of source.list()) {
      listed += 1
      const item = underFormerName(state, mapping, listedItem)
      const key = keyFromListing(mapping, item)
      if (item.skip !== undefined) {
        if (item.skip.reason === 'unreadable') {
          if (key === undefined) blind = true
          keep(key)
        }
        skip(item.skip.reason, item.id, item.skip.detail)
        continue
      }
      if (key !== undefined && !claim(key)) {
        skip('duplicate', item.id, duplicateOf(key))
        continue
      }
      // Where a cheap version is offered and the row remembers it, the fetch
      // and the hash are both skipped: a git tree lists thousands of blobs and
      // reads none that did not move.
      if (item.version !== undefined && key !== undefined) {
        const row = state.get(key.layer, key.externalId)
        if (row?.sourceVersion === item.version) {
          keep(key)
          unchanged += 1
          continue
        }
      }

      // A skip the source decided last time, from these same bytes: a
      // bucket of images is not downloaded on every sweep to be found binary
      // on every sweep. Only what the bytes decided — the index's refusals
      // are asked again, because a missing layer may exist next sweep.
      const known = item.version === undefined ? undefined : state.skipFor(item.id, item.version)
      if (known !== undefined && REMEMBERED.has(known.reason)) {
        state.rememberSkip(id, item.id, item.version as string, known.reason, known.detail)
        if (known.reason === 'unreadable') keep(key)
        skip(known.reason as SkipReason, item.id, known.detail)
        continue
      }
      // Paused, and the listing alone names the document: keep its row from
      // being removed and fetch nothing — a bucket of a hundred thousand
      // objects is not downloaded every sweep only to be held back.
      if (paused('add') && key !== undefined) {
        keep(key)
        deferred += 1
        continue
      }
      // Decided by the bytes, so remembered by the version where there is one.
      const skipByBytes = (reason: SkipReason, detail: string): void => {
        if (item.version !== undefined) state.rememberSkip(id, item.id, item.version, reason, detail)
        // Unreadable is not gone: what the index holds of it stays.
        if (reason === 'unreadable') keep(key)
        skip(reason, item.id, detail)
      }

      let fetched: Fields | Skipped
      try {
        fetched = await source.fetch(item)
      } catch (e) {
        if (!(e instanceof ItemUnreadable)) throw e
        unreadable(item.id, key, e)
        continue
      }
      if (fetched instanceof Skipped) {
        skipByBytes(fetched.reason, fetched.detail)
        continue
      }
      let mapped: Mapped
      try {
        mapped = render(mapping, { ...item.fields, ...fetched }, options.provenance)
      } catch (e) {
        if (e instanceof MissingField) {
          skipByBytes('missing_field', e.field)
          continue
        }
        unreadable(item.id, key, e)
        continue
      }
      // A name only the fetched fields could give is claimed now.
      if ((key === undefined || key.layer !== mapped.layer || key.externalId !== mapped.externalId) && !claim(mapped)) {
        skip('duplicate', item.id, duplicateOf(mapped))
        continue
      }
      // What the index is sent is either text or bytes, and the bounds are
      // asked of whichever it is: an empty file is as much nothing as an
      // empty string, and a size cap on the text alone would let a binary
      // document of any size through.
      const size = mapped.bytes !== undefined ? mapped.bytes.byteLength : Buffer.byteLength(mapped.content ?? '')
      if (mapped.bytes === undefined ? (mapped.content ?? '').trim() === '' : mapped.bytes.byteLength === 0) {
        skipByBytes('empty', mapped.bytes === undefined ? 'the mapped content is empty' : 'the file is empty')
        continue
      }
      if (options.maxBytes !== undefined && size > options.maxBytes) {
        skipByBytes('oversize', `${String(size)} bytes`)
        continue
      }
      state.forgetSkip(item.id)

      const hash = contentHash(mapped)
      const row = state.get(mapped.layer, mapped.externalId)
      if (row !== undefined && row.contentHash === hash) {
        state.upsert(id, { ...row, sourceVersion: item.version ?? null })
        unchanged += 1
        continue
      }
      // Listed, whatever the index says next: a changed document the index
      // refuses this sweep is still in the source and must not be removed.
      if (row !== undefined) state.markSeen(id, row.layer, row.externalId)
      try {
        const outcome = await withRoom('add', item.id, () => index.add(mapped))
        if (outcome === DEFERRED) {
          deferred += 1
          continue
        }
        state.upsert(id, {
          layer: mapped.layer,
          externalId: mapped.externalId,
          documentId: outcome.documentId,
          contentHash: hash,
          sourceVersion: item.version ?? null,
        })
        if (row === undefined) added += 1
        else changed += 1
      } catch (e) {
        if (e instanceof IndexRefusal) {
          skip(e.reason, item.id, e.message)
          continue
        }
        failed += 1
        report.failed('add', item.id, e instanceof Error ? e.message : String(e))
      }
    }
    complete = true
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }

  if (complete) {
    state.finishSweep(id, now())
    state.pruneSkips(id)
    for (const row of blind ? [] : state.unseen(id)) {
      try {
        // A removal held back stays in the state, unseen, and the next
        // complete sweep finds it gone again and removes it then.
        if ((await withRoom('remove', `${row.layer}/${row.externalId}`, () => index.remove(row.documentId))) === DEFERRED) {
          deferred += 1
          continue
        }
        state.remove(row.layer, row.externalId)
        removed += 1
      } catch (e) {
        failed += 1
        report.failed('remove', `${row.layer}/${row.externalId}`, e instanceof Error ? e.message : String(e))
      }
    }
  }

  return {
    sweep: id,
    startedAt,
    finishedAt: now().toISOString(),
    complete,
    listed,
    added,
    changed,
    unchanged,
    removed,
    skipped,
    failed,
    deferred,
    resumeAt: resumeAt(paused('add') ? pausedUntil.add : undefined, paused('remove') ? pausedUntil.remove : undefined),
    error,
  }
}

interface DocumentKey {
  readonly layer: string
  readonly externalId: string
}

const duplicateOf = (key: DocumentKey): string => `another item of this sweep is already ${key.layer}/${key.externalId}`

/** The later of the pauses still standing that named a time. */
function resumeAt(...until: (number | undefined)[]): string | null {
  const times = until.filter((t): t is number => t !== undefined && Number.isFinite(t))
  return times.length === 0 ? null : new Date(Math.max(...times)).toISOString()
}

/** See `Item.former`. */
function underFormerName(state: State, mapping: Mapping, item: Item): Item {
  if (item.former === undefined) return item
  const before: Item = { ...item, fields: { ...item.fields, ...item.former } }
  const now = keyFromListing(mapping, item)
  const then = keyFromListing(mapping, before)
  if (now === undefined || then === undefined) return item
  return state.get(now.layer, now.externalId) === undefined && state.get(then.layer, then.externalId) !== undefined ? before : item
}

/** The document an item names, from its listing fields alone — or undefined where the mapping needs a fetched field to say. */
function keyFromListing(mapping: Mapping, item: Item): DocumentKey | undefined {
  try {
    return { layer: mapping.layer.render(item.fields), externalId: mapping.externalId.render(item.fields) }
  } catch {
    // Whatever is wrong with the fields is said again, by name, when the item is mapped.
    return undefined
  }
}

function render(mapping: Mapping, fields: Fields, provenance: Provenance): Mapped {
  const metadata: Record<string, MetadataValue> = { connector: provenance.connector, source: provenance.source }
  for (const [key, template] of Object.entries(mapping.metadata)) metadata[key] = template.render(fields)
  const head = {
    layer: mapping.layer.render(fields),
    externalId: mapping.externalId.render(fields),
    title: mapping.title?.render(fields),
    metadata,
  }
  // A binary document bypasses the content template: the bytes are the
  // document and the type is what the index is told. The type is required
  // rather than guessed, because the index refuses to sniff and so does this.
  const bytes = fields['bytes']
  if (bytes instanceof Uint8Array) {
    const contentType = fields['content_type']
    if (typeof contentType !== 'string' || contentType === '') throw new MissingField('content_type')
    return { ...head, content: undefined, bytes, contentType }
  }
  return { ...head, content: mapping.content.render(fields) }
}

/**
 * Over everything the index is sent, so a title or a tag changing re-sends.
 * A binary document hashes its bytes and its type in place of the text; the
 * two cannot collide, because the shape of the list differs.
 */
export function contentHash(doc: Mapped): string {
  const h = createHash('sha256')
  if (doc.bytes !== undefined) {
    const body = createHash('sha256').update(doc.bytes).digest('hex')
    h.update(JSON.stringify([doc.layer, doc.externalId, doc.title ?? null, { bytes: body, contentType: doc.contentType }, doc.metadata]))
  } else {
    h.update(JSON.stringify([doc.layer, doc.externalId, doc.title ?? null, doc.content, doc.metadata]))
  }
  return h.digest('hex')
}
