import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileMapping, State, sweep, type Index, type Mapped } from '@nacre.work/connector-kit'
import { describe, expect, it } from 'vitest'
import { MongoSource, plain, type Collection, type Document } from '../source.js'

const collection = (docs: Document[]): Collection => ({
  async *find() {
    yield* docs
  },
})
class FakeIndex implements Index {
  readonly adds: Mapped[] = []
  async add(doc: Mapped) {
    this.adds.push(doc)
    return { documentId: `doc-${String(this.adds.length)}`, unchanged: false }
  }
  async remove() {
    return true
  }
}
const mapping = compileMapping({ layer: 'docs', externalId: '${doc_id}', title: '${doc_id}', content: '${body}', metadata: {} })
const run = async (docs: Document[]) => {
  const index = new FakeIndex()
  const source = new MongoSource({ collection: collection(docs), filter: {}, projection: undefined, id: ['_id'], version: undefined })
  const state = new State(join(mkdtempSync(join(tmpdir(), 'mongo-u-')), 's.sqlite'))
  const report = await sweep({ source, mapping, index, state, provenance: { connector: 'mongo', source: 'm' }, report: { skipped: () => undefined, failed: () => undefined, paused: () => undefined } })
  return { report, index }
}

describe('a document is data', () => {
  it('is not obeyed when a field is called skip', async () => {
    const { report } = await run([{ _id: 'a', body: 'one', skip: 'binary', skip_detail: { toString: 1 } }])
    expect(report).toMatchObject({ complete: true, added: 1, skipped: {} })
  })

  it('renders a sub-document that imitates a BSON value, and a date JavaScript cannot hold', async () => {
    const forged = { _bsontype: 'Long', toString: 0 }
    expect(plain(forged)).toEqual({ _bsontype: 'Long', toString: 0 })
    const { report } = await run([
      { _id: 'a', body: 'one', n: forged, when: new Date(Number.NaN) },
      { _id: 'b', body: 'two' },
    ])
    expect(report).toMatchObject({ complete: true, added: 2 })
  })

  it('that cannot be rendered at all is one skip, not the end of the listing', async () => {
    const broken = new (class {
      readonly _bsontype = 'Long'
      toString(): string {
        throw new TypeError('cannot')
      }
    })()
    const { report } = await run([
      { _id: 'a', body: 'one', n: broken },
      { _id: 'b', body: 'two' },
    ])
    expect(report).toMatchObject({ complete: true, added: 1, skipped: { unreadable: 1 } })
  })
})
