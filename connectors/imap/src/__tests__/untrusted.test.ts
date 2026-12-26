import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, compileMapping, State, sweep, type Index, type Mapped } from '@nacre.work/connector-kit'
import { describe, expect, it, vi } from 'vitest'
import { imapMailbox } from '../imap.js'
import { ImapSource, namespaceOf, parseAllowedLayers, type Folder, type Mailbox, type MailboxMessage } from '../source.js'

/** What the adapter asked imapflow for, and what the next `fetchOne` answers. */
const asked: unknown[] = []
vi.mock('imapflow', () => ({
  ImapFlow: class {
    mailbox = { exists: 1, uidValidity: 1n }
    async connect() {}
    async getMailboxLock() {
      return { release() {} }
    }
    async search() {
      return [7]
    }
    async fetchAll(_uids: number[], query: unknown) {
      asked.push(query)
      return [{ uid: 7, size: 1, headers: Buffer.from('X-Layer: a') }]
    }
    async fetchOne() {
      return false
    }
    async logout() {}
  },
}))

/** Messages as a server describes them: the listing is written out, the source is a text. */
class Box implements Mailbox {
  messages: { uid: number; messageId?: string; layer?: string; body: string; raw?: string; attachment?: string }[] = []
  async open(): Promise<Folder> {
    const { messages } = this
    return {
      uidValidity: '1',
      async *messages(): AsyncIterable<MailboxMessage> {
        for (const m of messages) {
          yield {
            uid: m.uid,
            size: 10,
            messageId: m.messageId === undefined ? undefined : `<${m.messageId}>`,
            subject: 's',
            from: [],
            to: [],
            date: undefined,
            headers: `X-Layer: ${m.layer ?? 'handbook'}`,
            attachments: m.attachment === undefined ? [] : [{ filename: m.attachment, contentType: 'application/pdf' }],
          }
        }
      },
      async source(uid: number) {
        const m = messages.find((x) => x.uid === uid)
        if (m === undefined) throw new Error('gone')
        return new TextEncoder().encode(m.raw ?? `Subject: s\r\nContent-Type: text/plain\r\n\r\n${m.body}`)
      },
      async close() {},
    }
  }
}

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

const mapping = compileMapping({ layer: '${layer}', externalId: '${id}', title: '${title}', content: '${text}', metadata: {} })
const quiet = { skipped: () => undefined, failed: () => undefined, paused: () => undefined }
const provenance = { connector: 'imap', source: 'memory' }
const fresh = () => new State(join(mkdtempSync(join(tmpdir(), 'imap-u-')), 's.sqlite'))
const NS = namespaceOf('me@example.com', 'INBOX')
const source = (mailbox: Mailbox, allowed?: string) =>
  new ImapSource({
    mailbox,
    folder: 'INBOX',
    namespace: NS,
    allowedLayers: allowed === undefined ? undefined : new Set(allowed.split(',')),
    since: undefined,
    layer: compile('${header_x_layer}', 'IMAP_LAYER'),
    title: compile('t', 'IMAP_TITLE'),
    attachments: true,
    maxBytes: 100_000_000,
  })
const run = (box: Box, state: State, index: Index, allowed?: string) => sweep({ source: source(box, allowed), mapping, index, state, provenance, report: quiet })

describe('a Message-ID is the sender’s word', () => {
  it('does not let a later message replace an earlier one that claims the same id', async () => {
    const box = new Box()
    box.messages = [{ uid: 1, messageId: 'a@x', body: 'original' }]
    const index = new FakeIndex()
    const state = fresh()
    await run(box, state, index)
    box.messages.push({ uid: 2, messageId: 'a@x', body: 'forged' })
    expect(await run(box, state, index)).toMatchObject({ added: 1, changed: 0, removed: 0 })
    expect(index.adds.map((d) => [d.externalId, d.content?.trim()])).toEqual([
      [`${NS}:a@x`, 'original'],
      [`${NS}:a@x#1:2`, 'forged'],
    ])
    // And the forged one leaving takes only its own document.
    box.messages.pop()
    expect(await run(box, state, index)).toMatchObject({ removed: 1 })
    expect(index.removes).toEqual(['doc-2'])
  })

  it('cannot name another writer’s document, another message’s, or another’s attachment', async () => {
    const box = new Box()
    box.messages = [
      { uid: 1, messageId: 'handbook/leave.md', body: 'x' },
      { uid: 2, messageId: 'a@x', body: 'x', attachment: 'f.pdf' },
      { uid: 3, messageId: 'a@x/f.pdf', body: 'x' },
      { uid: 4, messageId: 'a@x#1:2', body: 'x' },
    ]
    const ids: string[] = []
    for await (const item of source(box).list()) ids.push(item.id)
    expect(ids.every((id) => id.startsWith(`${NS}:`))).toBe(true)
    expect(ids).not.toContain('handbook/leave.md')
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('a state written before the id was namespaced', () => {
  it('keeps the old external ids: nothing removed, nothing added twice', async () => {
    const box = new Box()
    box.messages = [
      { uid: 1, messageId: 'a@x', body: 'one' },
      { uid: 2, body: 'two' },
    ]
    const state = fresh()
    // What 0.x stored: the bare Message-ID, or uidvalidity:uid.
    for (const [externalId, version] of [['a@x', '1:1'], ['1:2', '1:2']] as const) {
      state.upsert(1, { layer: 'handbook', externalId, documentId: `old-${externalId}`, contentHash: 'h', sourceVersion: version })
    }
    const index = new FakeIndex()
    expect(await run(box, state, index)).toMatchObject({ unchanged: 2, added: 0, removed: 0 })
    expect(index.removes).toEqual([])
  })
})

describe('one message the parser refuses', () => {
  it('is skipped by itself, keeps its document, and the rest of the sweep goes on', async () => {
    const box = new Box()
    box.messages = [
      { uid: 1, messageId: 'a@x', body: 'one' },
      { uid: 2, messageId: 'b@x', body: 'two' },
    ]
    const index = new FakeIndex()
    const state = fresh()
    await run(box, state, index)
    const parts = '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n'.repeat(1100)
    box.messages = [
      { uid: 3, messageId: 'a@x', body: '', raw: `Content-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n` },
      { uid: 4, messageId: 'c@x', body: 'three' },
    ]
    const report = await run(box, state, index)
    expect(report).toMatchObject({ complete: true, added: 1, removed: 1, skipped: { unreadable: 1 } })
    expect(index.removes).toEqual(['doc-2'])
  })
})

describe('a layer a sender names', () => {
  it('must be one the operator listed', async () => {
    const box = new Box()
    box.messages = [
      { uid: 1, messageId: 'a@x', body: 'x', layer: 'board-minutes' },
      { uid: 2, messageId: 'b@x', body: 'x' },
    ]
    const index = new FakeIndex()
    expect(await run(box, fresh(), index, 'handbook')).toMatchObject({ added: 1, skipped: { unmapped: 1 } })
    expect(index.adds.map((d) => d.layer)).toEqual(['handbook'])
  })

  it('makes the list required where the template reads the message, and not otherwise', () => {
    expect(() => parseAllowedLayers('', compile('${header_x_layer|inbox}', 'IMAP_LAYER'))).toThrow(/^IMAP_ALLOWED_LAYERS is not set.*header_x_layer/)
    expect(() => parseAllowedLayers(' , ', compile('${to_user}', 'IMAP_LAYER'))).toThrow(/IMAP_ALLOWED_LAYERS/)
    expect(parseAllowedLayers('', compile('mail-${folder}', 'IMAP_LAYER'))).toBeUndefined()
    expect(parseAllowedLayers('a, b', compile('${to_user}', 'IMAP_LAYER'))).toEqual(new Set(['a', 'b']))
  })
})

describe('the adapter', () => {
  it('asks for a bounded header block, and calls a message it cannot download that message’s failure', async () => {
    const folder = await imapMailbox({ host: 'h', port: 1, secure: false, user: 'u', password: 'p', folder: 'INBOX' }).open()
    const messages: MailboxMessage[] = []
    for await (const m of folder.messages(undefined)) messages.push(m)
    expect(messages[0]?.headers).toBe('X-Layer: a')
    expect(asked[0]).toMatchObject({ bodyParts: [{ key: 'header', start: 0, maxLength: 65_536 }] })
    expect(asked[0]).not.toHaveProperty('headers')
    await expect(folder.source(7)).rejects.toMatchObject({ name: 'ItemUnreadable' })
  })
})
