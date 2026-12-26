import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileMapping, IndexBusy, ItemUnreadable, Skipped, sweep, type Index, type Item, type Mapped, type Source } from '../engine.js'
import { globToRegExp } from '../glob.js'
import { redactUrl } from '../log.js'
import { readCapped } from '../read.js'
import { State } from '../state.js'
import { StatusBook } from '../status.js'

/**
 * What a source's writers choose — field names, names that collide, items that
 * cannot be read — and what none of it may do: speak for the engine, replace
 * another item's document, or stop the sweep for everybody else.
 */
class FakeIndex implements Index {
  readonly adds: Mapped[] = []
  readonly removes: string[] = []
  #n = 0
  async add(doc: Mapped) {
    this.adds.push(doc)
    return { documentId: `doc-${String(++this.#n)}`, unchanged: false }
  }
  async remove(id: string) {
    this.removes.push(id)
    return true
  }
}

type Row = Item & { readonly text?: string; readonly throws?: Error }
const row = (id: string, text: string, extra: Partial<Row> = {}): Row => ({ id, version: text, fields: { path: id }, text, ...extra })
function sourceOf(rows: readonly Row[]): Source {
  return {
    async *list() {
      for (const { id, version, fields, former } of rows) {
        yield { id, ...(version === undefined ? {} : { version }), fields, ...(former === undefined ? {} : { former }) }
      }
    },
    async fetch(item: Item) {
      const found = rows.find((r) => r.id === item.id && r.version === item.version)
      if (found?.throws !== undefined) throw found.throws
      return { content: found?.text ?? '' }
    },
  }
}

const mapping = compileMapping({ layer: 'docs', externalId: '${path}', title: '${path}', content: '${content}', metadata: {} })
const provenance = { connector: 'test', source: 'memory' }
const quiet = { skipped: () => undefined, failed: () => undefined, paused: () => undefined }
const fresh = () => new State(join(mkdtempSync(join(tmpdir(), 'kit-untrusted-')), 's.sqlite'))
const run = (state: State, index: Index, rows: readonly Row[]) => sweep({ source: sourceOf(rows), mapping, index, state, provenance, report: quiet })

describe('a source field is data', () => {
  it('counts no skip because a field is called skip', async () => {
    const index = new FakeIndex()
    const report = await run(fresh(), index, [row('a', 'one', { fields: { path: 'a', skip: 'evil" 1\nforged', skip_detail: 'x' } })])
    expect(report).toMatchObject({ added: 1, skipped: {} })
  })
})

describe('two items naming one document', () => {
  it('sends the first and skips the second, on every sweep', async () => {
    const index = new FakeIndex()
    const state = fresh()
    const rows = [row('a', 'original'), row('b', 'impostor', { fields: { path: 'a' } })]
    expect(await run(state, index, rows)).toMatchObject({ added: 1, changed: 0, skipped: { duplicate: 1 } })
    expect(await run(state, index, rows)).toMatchObject({ changed: 0, unchanged: 1, skipped: { duplicate: 1 } })
    expect(index.adds.map((d) => d.content)).toEqual(['original'])
  })
})

describe('one item that cannot be read', () => {
  it('fails that item, keeps its document, and still removes what left', async () => {
    const index = new FakeIndex()
    const state = fresh()
    await run(state, index, [row('a', 'one'), row('b', 'two'), row('gone', 'three')])
    const report = await run(state, index, [row('a', 'changed', { throws: new ItemUnreadable('403') }), row('b', 'two')])
    expect(report).toMatchObject({ complete: true, failed: 1, removed: 1 })
    expect(index.removes).toEqual(['doc-3'])
  })

  it('removes nothing where nothing says which document it was', async () => {
    const late = compileMapping({ layer: '${found}', externalId: '${path}', title: '${path}', content: '${content}', metadata: {} })
    const index = new FakeIndex()
    const state = fresh()
    const source = (fail: boolean): Source => ({
      async *list() {
        yield { id: 'a', fields: { path: 'a' } }
        if (!fail) yield { id: 'gone', fields: { path: 'gone' } }
      },
      async fetch() {
        if (fail) throw new ItemUnreadable('403')
        return { found: 'docs', content: 'x' }
      },
    })
    await sweep({ source: source(false), mapping: late, index, state, provenance, report: quiet })
    const report = await sweep({ source: source(true), mapping: late, index, state, provenance, report: quiet })
    expect(report).toMatchObject({ complete: true, failed: 1, removed: 0 })
  })

  it('still ends the sweep, removing nothing, when the source itself fails', async () => {
    const index = new FakeIndex()
    const state = fresh()
    await run(state, index, [row('a', 'one'), row('b', 'two')])
    const report = await run(state, index, [row('a', 'changed', { throws: new Error('token expired') })])
    expect(report).toMatchObject({ complete: false, removed: 0, error: 'token expired' })
    expect(index.removes).toEqual([])
  })

  it('keeps the document of an item the source calls unreadable, and remembers it by version', async () => {
    const index = new FakeIndex()
    const state = fresh()
    await run(state, index, [row('a', 'one')])
    let fetches = 0
    const unreadable: Source = {
      async *list() {
        yield { id: 'a', version: 'two', fields: { path: 'a' } }
      },
      async fetch() {
        fetches += 1
        return new Skipped('unreadable', 'cannot parse')
      },
    }
    for (let i = 0; i < 2; i += 1) {
      const report = await sweep({ source: unreadable, mapping, index, state, provenance, report: quiet })
      expect(report).toMatchObject({ complete: true, removed: 0, skipped: { unreadable: 1 } })
    }
    expect(fetches).toBe(1)
  })
})

describe('an item that was named differently before', () => {
  it('keeps the name the state holds it under, and uses the new one for what is new', async () => {
    const index = new FakeIndex()
    const state = fresh()
    await run(state, index, [row('a', 'one')])
    const report = await run(state, index, [
      row('ns:a', 'one', { fields: { path: 'ns:a' }, former: { path: 'a' } }),
      row('ns:b', 'two', { fields: { path: 'ns:b' }, former: { path: 'b' } }),
    ])
    expect(report).toMatchObject({ added: 1, unchanged: 1, removed: 0 })
    expect(index.adds.map((d) => d.externalId)).toEqual(['a', 'ns:b'])
  })
})

describe('a pause on ingest', () => {
  it('does not hold removals back', async () => {
    const index = new FakeIndex()
    const state = fresh()
    await run(state, index, [row('old', 'one')])
    index.add = async () => {
      throw new IndexBusy(3600, '429')
    }
    const report = await run(state, index, [row('new', 'two')])
    expect(report).toMatchObject({ complete: true, deferred: 1, removed: 1 })
  })
})

describe('what is published', () => {
  it('keeps the listing error out of /status', () => {
    const book = new StatusBook({ connector: 'sql', version: '0', source: 'x' }, () => ({ layers: [], documents: 0 }))
    book.end({ complete: false, error: 'invalid input syntax for type integer: "salary 90000"', listed: 0, added: 0, changed: 0, unchanged: 0, removed: 0, failed: 0, deferred: 0, resumeAt: null, skipped: {}, startedAt: '', finishedAt: '' } as never)
    expect(JSON.stringify(book.status())).not.toContain('salary')
    expect(book.status().sweep?.complete).toBe(false)
  })

  it('publishes no part of a credential the URL parser reads as a path, or of an ssl parameter', () => {
    for (const url of ['mysql://user:12#34@host/db', 'mysql://user:12?34@host/db', 'mysql://user:12/34@host/db']) {
      expect(redactUrl(url)).toBe('mysql://[redacted]')
    }
    expect(redactUrl('mysql://host/db?ssl={"key":"SECRET"}')).not.toContain('SECRET')
    expect(redactUrl('https://api.example.com/a@b')).toContain('/a@b')
    expect(redactUrl('http://[::1]/a@b')).toContain('/a@b')
  })

  it('matches ** across a newline', () => {
    expect(globToRegExp('private/**').test('private/a\nb')).toBe(true)
  })
})

describe('a capped read', () => {
  it('stops at the first byte too many', async () => {
    let pulled = 0
    async function* chunks() {
      for (let i = 0; i < 100; i += 1) {
        pulled += 1
        yield new Uint8Array(4)
      }
    }
    expect(await readCapped(chunks(), 10)).toBeUndefined()
    expect(pulled).toBe(3)
    expect((await readCapped(chunks(), 400))?.byteLength).toBe(400)
  })
})
