import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { offlineHubFetch, readHubRevision, startHubSnapshot } from '../src/knowledge/hf-snapshot.js'

const endpoint = 'https://hub.example/path'
const id = 'example/model'
const prefix = endpoint + '/' + id + '/resolve/'
const commit = 'a'.repeat(40)
let root: string
const fetch = vi.fn<typeof globalThis.fetch>()
const reply = (revision?: string) => new Response('fixture', { headers: revision ? { 'x-repo-commit': revision } : {} })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-revision-'))
  vi.stubGlobal('fetch', fetch.mockReset())
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

describe('one revision per Hub download', () => {
  it('pins later requests without changing the cache key or writing request data to disk', async () => {
    fetch.mockResolvedValueOnce(reply(commit)).mockResolvedValueOnce(reply())
    const snapshot = await startHubSnapshot(root, id, endpoint)
    await snapshot.fetch(prefix + 'main/config.json')
    await snapshot.fetch(prefix + 'main/onnx/model_quantized.onnx')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      prefix + 'main/config.json', prefix + commit + '/onnx/model_quantized.onnx',
    ])
    await mkdir(join(root, id), { recursive: true })
    await snapshot.record()
    snapshot.close()
    expect(await readHubRevision(root, id)).toBe(commit)
    const files = await readdir(join(root, id))
    expect(files).toHaveLength(1)
    expect((await readFile(join(root, id, files[0]), 'utf8')).trim()).toBe(id + '\n' + commit)
    const recovered = await startHubSnapshot(root, id, endpoint)
    fetch.mockResolvedValueOnce(reply(commit))
    await recovered.fetch(prefix + 'main/tokenizer.json')
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(prefix + commit + '/tokenizer.json')
    await recovered.record()
    recovered.close()
  })

  it('fails the installation if the server supplies two incompatible revisions', async () => {
    fetch.mockResolvedValueOnce(reply(commit)).mockResolvedValueOnce(reply('b'.repeat(40)))
    const snapshot = await startHubSnapshot(root, id, endpoint)
    await snapshot.fetch(prefix + 'main/config.json')
    await expect(snapshot.fetch(prefix + 'main/tokenizer.json')).rejects.toThrow('changed')
    await expect(snapshot.record()).rejects.toThrow('changed')
    snapshot.close()
    expect(await readHubRevision(root, id)).toBeUndefined()
  })

  it('never claims a pinned revision for pre-existing unversioned data', async () => {
    await mkdir(join(root, id), { recursive: true })
    await writeFile(join(root, id, 'config.json'), '{}')
    const snapshot = await startHubSnapshot(root, id, endpoint)
    fetch.mockResolvedValueOnce(reply(commit))
    await snapshot.fetch(prefix + 'main/tokenizer.json')
    await snapshot.record()
    snapshot.close()
    expect(await readHubRevision(root, id)).toBeUndefined()
  })

  it('retains main for unversioned mirrors and rejects other repositories and offline requests', async () => {
    const snapshot = await startHubSnapshot(root, id, endpoint)
    fetch.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply())
    await snapshot.fetch(prefix + 'main/config.json')
    await snapshot.fetch(prefix + 'main/tokenizer.json')
    expect(fetch.mock.calls[1][0]).toBe(prefix + 'main/tokenizer.json')
    await expect(snapshot.fetch(endpoint + '/another/id/resolve/main/tokenizer.json')).rejects.toThrow('selected Hub')
    await snapshot.record()
    snapshot.close()
    await expect(offlineHubFetch(prefix + 'main/config.json')).rejects.toThrow('disabled')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await readHubRevision(root, id)).toBeUndefined()
  })
})
