/**
 * A bucket as a source. The listing is every object under a prefix, an
 * object's **ETag is its version** — so a sweep over a bucket of a hundred
 * thousand objects downloads exactly the ones that changed — and a key that
 * left the listing is a document that leaves the index. An object store has
 * no editor-save race: a key absent from a complete listing was deleted by
 * somebody who meant it.
 *
 * What an object *is* decides how it reaches the index. A key whose extension
 * is in the kit's binary table goes up as a file under that type — the index
 * is told the type and never sniffs — and so does an object whose own
 * `Content-Type` is in the table; anything else is read as UTF-8 text, and
 * refused as `binary` if it is not. The size is known from the listing, so an
 * object over the cap is never downloaded at all.
 *
 * The store is behind a port so the source is driven against a map in the
 * suite and against a real bucket — MinIO in CI — in the live run; the AWS
 * SDK sits on the other side of that port and nowhere else.
 */
import {
  binaryContentType,
  contentTypeForExtension,
  ItemUnreadable,
  matchesGlob,
  pathFields,
  Skipped,
  type Fields,
  type Item,
  type LayerRule,
  type Source,
} from '@nacre.work/connector-kit'

export interface StoredObject {
  readonly key: string
  readonly etag: string
  readonly size: number
  readonly lastModified: Date | undefined
}

/** What the source needs of a bucket, and all it needs. */
export interface ObjectStore {
  list(prefix: string): AsyncIterable<StoredObject>
  /** `'oversize'` where the object turns out to be larger than asked for; nothing past the cap is held. */
  get(key: string, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string | undefined } | 'oversize'>
}

/**
 * The refusals that are about one object: gone since the listing, archived,
 * encrypted with a key this connector was not given. Everything else — an
 * expired credential, a throttle, a `5xx`, a socket — is the store, and ends
 * the sweep.
 */
export function isObjectRefusal(e: unknown): boolean {
  const name = e instanceof Error ? e.name : ''
  return ['NoSuchKey', 'AccessDenied', 'InvalidObjectState', 'InvalidRequest'].includes(name) || (name.startsWith('KMS.') && !name.includes('Throttl'))
}

export interface S3SourceOptions {
  readonly store: ObjectStore
  /** Listed under this; stripped from the path the rules and fields see. */
  readonly prefix: string
  readonly include: readonly string[]
  readonly exclude: readonly string[]
  readonly rules: readonly LayerRule[]
  readonly maxBytes: number
}

export class S3Source implements Source {
  constructor(private readonly o: S3SourceOptions) {}

  async *list(): AsyncIterable<Item> {
    for await (const object of this.o.store.list(this.o.prefix)) {
      // A "folder" placeholder some consoles write; it has no content.
      if (object.key.endsWith('/')) continue
      const path = underPrefix(object.key, this.o.prefix)
      if (path === '') continue
      if (!this.o.include.some((g) => matchesGlob(path, g))) continue
      if (this.o.exclude.some((g) => matchesGlob(path, g))) continue
      const fields: Record<string, unknown> = {
        ...pathFields(path),
        key: object.key,
        size: object.size,
        etag: object.etag,
        ...(object.lastModified === undefined ? {} : { last_modified: object.lastModified.toISOString() }),
      }
      // The layer is decided here, from the listing's fields, so an unchanged
      // ETag never costs a download; a key no rule matches is counted rather
      // than guessed into a layer.
      const rule = this.o.rules.find((r) => matchesGlob(path, r.glob))
      if (rule === undefined) {
        yield { id: object.key, skip: new Skipped('unmapped', 'no layer rule matches'), fields }
        continue
      }
      fields['layer'] = rule.layer.render(fields)
      yield { id: object.key, version: object.etag, fields }
    }
  }

  async fetch(item: Item): Promise<Fields | Skipped> {
    const size = Number(item.fields['size'])
    const tooBig = (what: string): Skipped => new Skipped('oversize', `${what}, S3_MAX_BYTES is ${String(this.o.maxBytes)}`)
    // Before the download, because the listing already said how big it is.
    if (size > this.o.maxBytes) return tooBig(`${String(size)} bytes`)

    let object
    try {
      object = await this.o.store.get(item.id, this.o.maxBytes)
    } catch (e) {
      if (!isObjectRefusal(e)) throw e
      throw new ItemUnreadable(`${(e as Error).name}: ${(e as Error).message}`)
    }
    if (object === 'oversize') return tooBig('grew since the listing')
    const { bytes, contentType } = object
    const declared = contentType?.split(';')[0]?.trim().toLowerCase()
    const binaryType = contentTypeForExtension(String(item.fields['ext'] ?? '')) ?? (declared === undefined ? undefined : binaryContentType(declared))
    if (binaryType !== undefined) return { bytes, content_type: binaryType }

    try {
      return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    } catch {
      return new Skipped('binary', `not UTF-8 text and not a format the index reads (${declared ?? 'no content type'})`)
    }
  }
}

/**
 * The key as a path below the prefix. Only the one slash a prefix written
 * without it leaves behind is taken off: stripping every leading slash made
 * `p//a` and `p/a` one document.
 */
function underPrefix(key: string, prefix: string): string {
  if (prefix === '' || !key.startsWith(prefix)) return key
  const rest = key.slice(prefix.length)
  return !prefix.endsWith('/') && rest.startsWith('/') ? rest.slice(1) : rest
}
