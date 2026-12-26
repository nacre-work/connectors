/**
 * A git repository as a source. A bare mirror is kept in the state volume and
 * fetched on every sweep; the listing is `git ls-tree` of the commit the ref
 * points at, and a file's **blob hash is its version** — so a sweep over a
 * repository with ten thousand files reads the content of exactly the ones
 * whose blob moved, and sends those. A path that left the tree is a document
 * that leaves the index, and that is safe here where it is not for the core's
 * `nacre ingest --watch`: that one never deletes because a file vanishing is
 * indistinguishable from the first half of an editor's save, and a commit has
 * no such race.
 *
 * Only blobs. Symlinks and submodules are listed by `ls-tree` too and are
 * skipped by mode, because the content of the first is a path and the content
 * of the second is a commit hash.
 */
import { execFile } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ItemUnreadable, matchesGlob, pathFields, Skipped, type Fields, type Item, type LayerRule, type Source } from '@nacre.work/connector-kit'

const run = promisify(execFile)

export interface GitSourceOptions {
  readonly url: string
  /** A branch or tag; absent means the remote's HEAD. */
  readonly ref: string | undefined
  readonly dir: string
  readonly include: readonly string[]
  readonly exclude: readonly string[]
  readonly rules: readonly LayerRule[]
  readonly maxBytes: number
  readonly credential: { readonly username: string; readonly token: string } | undefined
}

export class GitSource implements Source {
  #commit = ''
  readonly #url: string
  readonly #credential: GitSourceOptions['credential']

  constructor(private readonly o: GitSourceOptions) {
    const split = splitCredential(o.url)
    this.#url = split.url
    this.#credential = o.credential ?? split.credential
  }

  /** The commit the last listing read, for the log. */
  get commit(): string {
    return this.#commit
  }

  /**
   * git refuses a repository owned by another uid, and a source mounted into
   * this container is owned by whoever mounted it — the live run meets that
   * exactly, as `node` reading the runner's bare repository. Trusting the
   * mirror and a local source is the operator's decision, made when they
   * mounted it; the set is those two paths and never `*`.
   *
   * A file rather than `-c`, and that was measured: the local transport
   * starts `upload-pack` with a scrubbed environment, so command-line config
   * never reaches the process that refuses. `GIT_CONFIG_GLOBAL` does.
   */
  get configFile(): string {
    return join(dirname(this.o.dir), 'git.config')
  }

  /** Clone the mirror if it is not there, or point the one there at `GIT_URL`; the ref is fetched on every sweep. */
  async open(): Promise<void> {
    const trusted = [this.o.dir]
    if (this.#url.startsWith('/') || this.#url.startsWith('file://')) trusted.push(this.#url.replace(/^file:\/\//, ''))
    writeFileSync(this.configFile, `[safe]\n${trusted.map((d) => `\tdirectory = ${d}\n`).join('')}`)
    if (!existsSync(this.o.dir)) {
      await this.git(['clone', '--bare', '--quiet', this.#url, this.o.dir], { withCredential: true, cwd: undefined })
    } else {
      // The mirror remembers the address it was cloned from, and a changed
      // `GIT_URL` must not leave the old repository feeding the index.
      await this.git(['remote', 'set-url', 'origin', this.#url])
    }
  }

  async *list(): AsyncIterable<Item> {
    const ref = this.o.ref ?? 'HEAD'
    const refspec = this.o.ref === undefined ? '+HEAD:refs/remotes/origin/HEAD' : `+refs/heads/${this.o.ref}:refs/heads/${this.o.ref}`
    await this.git(['fetch', '--quiet', '--force', 'origin', refspec], { withCredential: true })
    const target = this.o.ref === undefined ? 'refs/remotes/origin/HEAD' : `refs/heads/${ref}`
    this.#commit = (await this.git(['rev-parse', target])).trim()

    const { stdout } = await run('git', ['ls-tree', '-r', '-l', '-z', this.#commit], { cwd: this.o.dir, env: this.env(), maxBuffer: 256 * 1024 * 1024 })
    for (const entry of stdout.split('\0')) {
      if (entry === '') continue
      const tab = entry.indexOf('\t')
      const [mode, type, sha, sizeText] = entry.slice(0, tab).split(/\s+/) as [string, string, string, string]
      const path = entry.slice(tab + 1)
      if (type !== 'blob' || mode === '120000') continue
      if (!this.o.include.some((g) => matchesGlob(path, g))) continue
      if (this.o.exclude.some((g) => matchesGlob(path, g))) continue
      const fields = pathFields(path)
      const rule = this.o.rules.find((r) => matchesGlob(path, r.glob))
      const size = Number(sizeText)
      yield {
        id: path,
        version: sha,
        ...(rule === undefined ? { skip: new Skipped('unmapped', 'no GIT_LAYERS rule matches') } : {}),
        fields: {
          ...fields,
          size,
          blob: sha,
          // Decided at listing time so the engine's unchanged-version path can
          // name the layer without reading the file.
          layer: rule === undefined ? undefined : rule.layer.render(fields),
        },
      }
    }
  }

  async fetch(item: Item): Promise<Fields | Skipped> {
    const size = Number(item.fields['size'])
    if (size > this.o.maxBytes) return new Skipped('oversize', `${String(size)} bytes, GIT_MAX_BYTES is ${String(this.o.maxBytes)}`)
    const { stdout } = await run('git', ['cat-file', 'blob', String(item.fields['blob'])], {
      cwd: this.o.dir,
      env: this.env(),
      encoding: 'buffer',
      maxBuffer: this.o.maxBytes + 1024,
    }).catch((e: unknown) => {
      // The tree was just listed, so it is this blob that cannot be read.
      throw new ItemUnreadable(redactText(e instanceof Error ? e.message : String(e)))
    })
    const bytes = stdout as unknown as Buffer
    if (bytes.subarray(0, 8000).includes(0)) return new Skipped('binary', 'a NUL byte in the first 8000')
    return { content: bytes.toString('utf8') }
  }

  /** Every git this source starts: no prompt, and the config file above. */
  env(): NodeJS.ProcessEnv {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: this.configFile }
  }

  async git(args: string[], opts: { withCredential?: boolean; cwd?: string | undefined } = {}): Promise<string> {
    const env = this.env()
    const argv = [...args]
    if (opts.withCredential && this.#credential !== undefined) {
      // Through a helper reading the child's own environment, so the token is
      // in no argument list and no remote URL: `ps` and the mirror's config
      // both show nothing.
      env['GIT_CONNECTOR_USERNAME'] = this.#credential.username
      env['GIT_CONNECTOR_TOKEN'] = this.#credential.token
      argv.unshift('-c', 'credential.helper=!f() { echo "username=$GIT_CONNECTOR_USERNAME"; echo "password=$GIT_CONNECTOR_TOKEN"; }; f')
    }
    const cwd = 'cwd' in opts ? opts.cwd : this.o.dir
    try {
      const { stdout } = await run('git', argv, { ...(cwd === undefined ? {} : { cwd }), env, maxBuffer: 64 * 1024 * 1024 })
      return stdout
    } catch (e) {
      // Node's message carries the whole command line, so it is not kept as the cause either.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(redactText(e instanceof Error ? e.message : String(e)))
    }
  }
}

/** Every `scheme://user:secret@` in a text loses what is before the `@`. */
function redactText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]*@/gi, '$1')
}

/**
 * `https://user:token@host/repo` → the address without the credential, and the
 * credential for the helper: in the URL it would be in an argument list, in the
 * mirror's config and in git's own error messages. Only HTTP — the user in
 * `ssh://git@host` is part of the address.
 */
function splitCredential(value: string): { url: string; credential: GitSourceOptions['credential'] } {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { url: value, credential: undefined }
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || (url.username === '' && url.password === '')) return { url: value, credential: undefined }
  const credential = { username: decodeURIComponent(url.username), token: decodeURIComponent(url.password) }
  url.username = ''
  url.password = ''
  return { url: url.toString(), credential }
}
