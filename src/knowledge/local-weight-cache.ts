/** Shared installation rules for embedding and reranking weights. */
import { lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { validateHuggingFaceRepoId } from './hf-repo.js'
import { isDownloadedAt } from './embedding-readiness.js'

type WeightStaging = '.staging' | '.rerank-staging'

/** The user-selected root may be a junction. Descendants that we modify
 * must be real directories, never links to a different tree. */
export async function checkWeightDirectory(root: string, id: string, staging?: WeightStaging): Promise<string> {
  const parts = validateHuggingFaceRepoId(id).split('/')
  if (staging) parts.unshift(staging)
  let current = root
  for (const part of [...parts, 'onnx']) {
    current = join(current, part)
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (entry && !entry.isDirectory()) throw new Error('A local model cache path is not a directory or is a link')
  }
  return dirname(current)
}

async function entriesAt(path: string) {
  return readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
}

/** Fail before contacting the Hub if promotion would displace a user's files. */
export async function requireVacantWeightDirectory(path: string): Promise<void> {
  if ((await entriesAt(path)).length) {
    throw new Error('The destination contains an incomplete model or other files. Back up and move those files, or remove the model in Local Models, then retry.')
  }
  // Windows cannot rename a directory over an existing empty directory.
  await rmdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}

/** A failed promotion can leave only a staged model, including after restart.
 * Restrict deletion to one known cache key. A legacy single-part ID must
 * never cause removal of a whole owner directory. */
export async function removeWeightFiles(root: string, id: string, staging: WeightStaging): Promise<void> {
  const final = await checkWeightDirectory(root, id)
  const source = await checkWeightDirectory(root, id, staging)
  const entries = await entriesAt(final)
  const model = entries.some(item => item.isDirectory() ? item.name === 'onnx'
    : item.isFile() && item.name.endsWith('.onnx')) || entries.every(item => item.isFile()
      && /^(?:config|tokenizer|tokenizer_config|generation_config)\.json$/.test(item.name))
  if (entries.length && (!model || (!id.includes('/') && entries.some(item => item.isDirectory() && item.name !== 'onnx')))) {
    throw new Error('The destination contains unrelated files. Move them out of the model cache before removing this model.')
  }
  await rm(source, { recursive: true, force: true })
  if (entries.length) await rm(final, { recursive: true, force: true })
}

// Transformers.js can leave a .tmp.<pid>.<suffix> after an interrupted
// transfer. Only discard such a file when its completed sibling exists.
async function pruneStagedTransfers(root: string): Promise<void> {
  for (const dir of [root, join(root, 'onnx')]) {
    const files = new Set((await entriesAt(dir)).filter(entry => entry.isFile()).map(entry => entry.name))
    for (const name of files) {
      const sibling = /^(.+\.(?:onnx(?:_data)?|json|txt|model))\.tmp\.\d+\.[a-z0-9]+$/.exec(name)?.[1]
      if (sibling && files.has(sibling)) await rm(join(dir, name), { force: true })
    }
  }
}

// A transient Windows scanner lock can outlive every ONNX handle by seconds.
// Preserve the validated staging directory on failure for a subsequent retry.
const PROMOTION_RETRY_DELAYS_MS = [100, 250, 500, 1000, 1000, 2000, 2000, 3000] as const

export async function promoteDownload(stagingPath: string, finalPath: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await pruneStagedTransfers(stagingPath)
  await mkdir(dirname(finalPath), { recursive: true })
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    try {
      // Do not erase a complete concurrent installation or unrelated files
      // in a custom cache. A damaged cache can be removed explicitly.
      if (await isDownloadedAt(finalPath)) return
      signal.throwIfAborted()
      await rename(stagingPath, finalPath)
      return
    } catch (error) {
      const wait = PROMOTION_RETRY_DELAYS_MS[attempt]
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (wait === undefined || !code || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(code)) throw error
      await delay(wait, undefined, { signal })
    }
  }
}
