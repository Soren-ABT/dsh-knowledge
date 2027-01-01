/** A revision belongs to the installation, not to the repository name.
 * Keep the Transformers cache path stable when pinning Hub requests. */
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validateHuggingFaceRepoId } from './hf-repo.js'
import { fetchModelFile } from './net.js'

const RECEIPT = '.dsh-hf-revision'
const COMMIT = /^[0-9a-f]{40}$/i

export async function readHubRevision(root: string, id: string): Promise<string | undefined> {
  try {
    const file = join(root, validateHuggingFaceRepoId(id), RECEIPT)
    const info = await lstat(file)
    if (!info.isFile() || info.size > 256) return
    const [repo, revision] = (await readFile(file, 'utf8')).split('\n')
    if (repo === id && COMMIT.test(revision)) return revision
  } catch { /* Local and older installations may have no revision metadata. */ }
}

export const offlineHubFetch: typeof fetchModelFile = async () => {
  throw new Error('Model networking is disabled outside an explicit download')
}

/** Pin subsequent requests when the Hub identifies the first response.
 * Mirrors without a revision header can still serve /resolve/main/.
 * Do not label unknown files left over from an older installation. */
export async function startHubSnapshot(root: string, id: string, endpoint: string) {
  const directory = join(root, validateHuggingFaceRepoId(id))
  const prefix = endpoint + '/' + id + '/resolve/'
  const main = prefix + 'main/'
  const existing = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  let revision = existing.length ? await readHubRevision(root, id) : undefined
  const stop = new AbortController()
  let mixed = false
  let unversioned = existing.length > 0
  const fetch: typeof fetchModelFile = async (url, options = {}) => {
    const source = String(url)
    if (!source.startsWith(main)) throw new Error('Unexpected model file outside the selected Hub repository')
    const pinned = revision
    const target = pinned ? prefix + pinned + '/' + source.slice(main.length) : source
    const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal
    const response = await fetchModelFile(target, { ...options, signal })
    if (!response.ok) return response
    const commit = response.headers.get('x-repo-commit')
    if (commit && COMMIT.test(commit)) {
      if (revision && revision !== commit) {
        mixed = true
        await response.body?.cancel().catch(() => {})
        throw new Error('Hugging Face repository changed during download. Retry the download.')
      }
      revision = commit
    } else if (!pinned && response.status === 200) {
      unversioned = true
    }
    return response
  }
  return {
    fetch,
    close: () => stop.abort(),
    async record() {
      if (mixed) throw new Error('Hugging Face repository changed during download. Retry the download.')
      if (revision && !unversioned) {
        // Never store signed URLs, request headers or the mirror address.
        await writeFile(join(directory, RECEIPT), id + '\n' + revision + '\n', { flag: 'wx' })
      }
    },
  }
}
