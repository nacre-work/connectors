import { generateKeyPairSync } from 'node:crypto'
import { parseLayerRules } from '@nacre.work/connector-kit'
import { describe, expect, it } from 'vitest'
import { googleDrive } from '../google.js'
import { DriveSource, FOLDER, type Drive, type DriveFile } from '../source.js'

const file = (id: string, name: string, mimeType = 'text/plain'): DriveFile => ({ id, name, mimeType, modifiedTime: undefined, md5Checksum: id, size: 3, version: '1' })
const tree: Record<string, DriveFile[]> = {
  root: [file('1', 'a/b.txt'), file('2', 'a', FOLDER), file('3', 'odd', 'constructor')],
  '2': [file('4', 'b.txt')],
}
const exports: string[] = []
const drive: Drive = {
  async *children(id) {
    yield* tree[id] ?? []
  },
  async download() {
    return new TextEncoder().encode('one')
  },
  async export(id) {
    exports.push(id)
    return new Uint8Array()
  },
}
const source = new DriveSource({ drive, folder: 'root', include: ['**'], exclude: [], rules: parseLayerRules('**=docs', 'DRIVE_LAYERS'), maxBytes: 16 })

describe('names and types are the uploader’s', () => {
  it('keeps a slash in a name from making one file’s path another’s', async () => {
    const paths: unknown[] = []
    for await (const item of source.list()) paths.push(item.fields['path'])
    expect(paths).toEqual(['a%2Fb.txt', 'a/b.txt', 'odd'])
  })

  it('does not export a type that only names a property every object has', async () => {
    for await (const item of source.list()) if (item.id === '3') await source.fetch(item)
    expect(exports).toEqual([])
  })
})

const key = { clientEmail: 'a@b', privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }
const refusal = (status: number, reason: string) => new Response(JSON.stringify({ error: { code: status, errors: [{ reason }] } }, null, 2), { status })
const client = (answer: () => Response, urls: URL[] = []) =>
  googleDrive({
    key,
    subject: undefined,
    api: 'https://api.example',
    tokenUrl: 'https://token.example/',
    sharedDrive: undefined,
    fetch: (async (input: URL | string) => {
      const url = new URL(String(input))
      if (url.host === 'token.example') return Response.json({ access_token: 't', expires_in: 3600 })
      urls.push(url)
      return answer()
    }) as typeof fetch,
  })

describe('a refusal about one file', () => {
  it('is that file’s failure', async () => {
    for (const [status, reason] of [[404, 'notFound'], [403, 'cannotDownloadFile'], [403, 'insufficientFilePermissions']] as const) {
      await expect(client(() => refusal(status, reason)).download('f', 16)).rejects.toMatchObject({ name: 'ItemUnreadable' })
      await expect(client(() => refusal(status, reason)).export('f', 'x/y', 16)).rejects.toMatchObject({ name: 'ItemUnreadable' })
    }
    expect(await client(() => refusal(403, 'exportSizeLimitExceeded')).export('f', 'x/y', 16)).toBeUndefined()
  })

  it('and a refusal of the Drive itself is not', async () => {
    for (const [status, reason] of [[403, 'userRateLimitExceeded'], [403, 'dailyLimitExceeded'], [401, 'authError']] as const) {
      await expect(client(() => refusal(status, reason)).download('f', 16)).rejects.toMatchObject({ name: 'Error' })
    }
  })
})

describe('a download', () => {
  it('is read no further than the cap', async () => {
    expect(await client(() => new Response('x'.repeat(64))).download('f', 16)).toBeUndefined()
    expect((await client(() => new Response('abc')).download('f', 16))?.byteLength).toBe(3)
  })

  it('and a listing asks for the older file first', async () => {
    const urls: URL[] = []
    for await (const _ of client(() => Response.json({ files: [] }), urls).children('root')) void _
    expect(urls[0]?.searchParams.get('orderBy')).toBe('createdTime')
  })
})
