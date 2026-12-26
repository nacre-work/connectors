import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileMapping, parseLayerRules, State, sweep } from '@nacre.work/connector-kit'
import { describe, expect, it } from 'vitest'
import { awsStore } from '../aws.js'
import { S3Source, type ObjectStore } from '../source.js'

const text = (s: string) => ({ bytes: new TextEncoder().encode(s), contentType: 'text/plain' })
const storeOf = (keys: string[], get: ObjectStore['get'], version = () => 'v'): ObjectStore => ({
  async *list() {
    for (const key of keys) yield { key, etag: version(), size: 3, lastModified: undefined }
  },
  get,
})
const source = (store: ObjectStore, prefix = '') =>
  new S3Source({ store, prefix, include: ['**'], exclude: [], rules: parseLayerRules('**=docs', 'S3_LAYERS'), maxBytes: 16 })
const mapping = compileMapping({ layer: '${layer}', externalId: '${path}', title: '${name}', content: '${content}', metadata: {} })
const fresh = () => new State(join(mkdtempSync(join(tmpdir(), 's3-u-')), 's.sqlite'))
const run = (store: ObjectStore, state: State) => {
  const removes: string[] = []
  let n = 0
  return sweep({
    source: source(store),
    mapping,
    index: { add: async () => ({ documentId: `d${String(++n)}`, unchanged: false }), remove: async (id) => removes.push(id) > 0 },
    state,
    provenance: { connector: 's3', source: 'm' },
    report: { skipped: () => undefined, failed: () => undefined, paused: () => undefined },
  })
}
const named = (name: string) => Object.assign(new Error(name), { name })

describe('one object the store refuses', () => {
  it('fails by itself, and removals still happen', async () => {
    const state = fresh()
    await run(storeOf(['a', 'b', 'gone'], async () => text('one')), state)
    for (const name of ['AccessDenied', 'NoSuchKey', 'InvalidRequest', 'KMS.DisabledException']) {
      const report = await run(
        storeOf(['a', 'b'], async (key) => {
          if (key === 'a') throw named(name)
          return text('one')
        }, () => name),
        state,
      )
      expect(report).toMatchObject({ complete: true, failed: 1 })
    }
  })

  it('but a refusal of the store itself ends the sweep and removes nothing', async () => {
    const state = fresh()
    await run(storeOf(['a', 'b'], async () => text('one')), state)
    for (const name of ['ExpiredToken', 'SlowDown', 'InternalError', 'KMS.ThrottlingException', 'TimeoutError']) {
      const report = await run(
        storeOf(['a'], async () => {
          throw named(name)
        }, () => name),
        state,
      )
      expect(report).toMatchObject({ complete: false, removed: 0 })
    }
  })
})

describe('the path under a prefix', () => {
  it('keeps a doubled slash, so two keys stay two documents', async () => {
    const paths: unknown[] = []
    for await (const item of source(storeOf(['p/a', 'p//a'], async () => text('x')), 'p/').list()) paths.push(item.fields['path'])
    expect(paths).toEqual(['a', '/a'])
  })
})

describe('a download is bounded', () => {
  it('stops at the cap, whether or not the size is announced', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, req.url?.includes('chunked') === true ? {} : { 'content-length': '64' })
      res.end('x'.repeat(64))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const store = awsStore({
      bucket: 'b',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      forcePathStyle: true,
      credentials: { accessKeyId: 'a', secretAccessKey: 's' },
    })
    try {
      expect(await store.get('announced', 16)).toBe('oversize')
      expect(await store.get('chunked', 16)).toBe('oversize')
      expect(await store.get('chunked', 64)).toMatchObject({ bytes: { byteLength: 64 } })
    } finally {
      server.close()
    }
  })
})
