import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseLayerRules } from '@nacre.work/connector-kit'
import { describe, expect, it } from 'vitest'
import { GitSource } from '../source.js'

const root = mkdtempSync(join(tmpdir(), 'connector-git-u-'))
function repository(name: string, file: string): string {
  const work = join(root, name)
  mkdirSync(work)
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: work, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(work, file), 'x\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  return work
}
const source = (url: string, dir: string) =>
  new GitSource({ url, ref: 'main', dir, include: ['**'], exclude: [], rules: parseLayerRules('**=docs', 'GIT_LAYERS'), maxBytes: 1024, credential: undefined })

describe('GIT_URL changed under an existing mirror', () => {
  it('is what the next sweep reads', async () => {
    const dir = join(root, 'mirror.git')
    await source(repository('one', 'one.md'), dir).open()
    const moved = source(repository('two', 'two.md'), dir)
    await moved.open()
    const paths: string[] = []
    for await (const item of moved.list()) paths.push(item.id)
    expect(paths).toEqual(['two.md'])
  })
})

describe('a credential written into GIT_URL', () => {
  it('is not in the error a failed clone throws', async () => {
    const error = await source('http://user:s3cr3t-token@127.0.0.1:1/x.git', join(root, 'none.git'))
      .open()
      .then(
        () => '',
        (e: unknown) => String((e as Error).message) + String((e as { cmd?: string }).cmd),
      )
    expect(error).toContain('127.0.0.1')
    expect(error).not.toContain('s3cr3t')
  })
})
