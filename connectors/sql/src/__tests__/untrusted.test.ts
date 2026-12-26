import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileMapping, State, sweep } from '@nacre.work/connector-kit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openQuery, parseTlsMode, tlsFor } from '../db.js'
import { SqlSource } from '../source.js'

const seen: Record<string, unknown>[] = []
vi.mock('pg', () => ({
  Client: class {
    constructor(config: Record<string, unknown>) {
      seen.push(config)
    }
    async connect() {
      throw new Error('stop here')
    }
    async end() {}
  },
}))
vi.mock('mysql2', () => ({
  createConnection(config: Record<string, unknown>) {
    seen.push(config)
    return { connect: (done: (e: Error) => void) => done(new Error('stop here')) }
  },
}))

afterEach(() => {
  seen.length = 0
  vi.unstubAllEnvs()
})

describe('TLS to the database', () => {
  const drain = async (url: string, mode?: 'off') => {
    try {
      for await (const _ of openQuery(url, 'SELECT 1', mode).rows()) void _
    } catch {
      // The stub refuses the connection; what it was built with is the case.
    }
  }

  it('is asked for and verified where the URL says nothing', async () => {
    await drain('postgres://u:p@db.example.com/app')
    await drain('mysql://u:p@db.example.com/app')
    expect(seen.map((c) => c['ssl'])).toEqual([{ rejectUnauthorized: true }, { rejectUnauthorized: true, verifyIdentity: true }])
  })

  it('is left to the URL, the environment, the operator, or a server on this host', async () => {
    await drain('postgres://u:p@db/app?sslmode=no-verify')
    await drain('postgres://u:p@localhost/app')
    await drain('mysql://u:p@127.0.0.1/app')
    await drain('postgres://u:p@db/app', 'off')
    vi.stubEnv('PGSSLMODE', 'disable')
    await drain('postgres://u:p@db/app')
    expect(seen.map((c) => c['ssl'])).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect(tlsFor('mysql://u:p@[::1]/app', 'verify')).toBeUndefined()
    vi.unstubAllEnvs()
    expect(tlsFor('postgres:///app?host=/var/run/postgresql', 'verify')).toBeUndefined()
    expect(tlsFor('postgres:///app?host=db.example.com', 'verify')).toEqual({ rejectUnauthorized: true })
  })

  it('refuses a SQL_TLS it does not know', () => {
    expect(() => parseTlsMode('require')).toThrow(/^SQL_TLS is "require"/)
  })
})

describe('a row is data', () => {
  it('is not obeyed when a column is called skip', async () => {
    const source = new SqlSource({
      query: {
        async *rows() {
          yield { id: 1, body: 'one', skip: 'unmapped"} 1', skip_detail: 'x' }
        },
      },
      idColumn: 'id',
      versionColumn: undefined,
    })
    const report = await sweep({
      source,
      mapping: compileMapping({ layer: 'docs', externalId: '${id}', title: '${id}', content: '${body}', metadata: {} }),
      index: { add: async () => ({ documentId: 'd', unchanged: false }), remove: async () => true },
      state: new State(join(mkdtempSync(join(tmpdir(), 'sql-u-')), 's.sqlite')),
      provenance: { connector: 'sql', source: 'm' },
      report: { skipped: () => undefined, failed: () => undefined, paused: () => undefined },
    })
    expect(report).toMatchObject({ complete: true, failed: 0, added: 1, skipped: {} })
  })
})
