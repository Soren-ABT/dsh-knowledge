import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setHfEndpoint, setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { LOCAL_TOKENIZER_RUNTIME } from '../src/knowledge/local-model-runtime.js'
import { readConfiguredTokenizer, tokenizerDigest, TOKENIZER_MARKER, type TokenizerManifest } from '../src/knowledge/local-tokenizer-cache.js'
import {
  cancelLocalTokenizerDownload, deleteLocalTokenizer, disposeLocalTokenizers, downloadLocalTokenizer,
  hasActiveLocalTokenizerDownload, inspectLocalTokenizer, selfTestLocalTokenizer, tokenizeLocalText,
} from '../src/knowledge/local-tokenizer.js'
import { configuredCounter } from '../src/tool-knowledge/token-budget.js'

const id = 'Example/wordpiece'
const endpoint = 'https://models.example.org/prefix'
const commit = 'a'.repeat(40)
const definition = {
  version: '1.0', added_tokens: [], decoder: null,
  normalizer: { type: 'BertNormalizer', clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true },
  pre_tokenizer: { type: 'BertPreTokenizer' },
  post_processor: { type: 'BertProcessing', sep: ['[SEP]', 3], cls: ['[CLS]', 2] },
  model: {
    type: 'WordPiece', unk_token: '[UNK]', continuing_subword_prefix: '##', max_input_chars_per_word: 100,
    vocab: { '[PAD]': 0, '[UNK]': 1, '[CLS]': 2, '[SEP]': 3, hello: 4, 世: 5, 界: 6, '!': 7 },
  },
}
const config = { unk_token: '[UNK]' }
const fixture = async (url: string) => {
  if (url.endsWith('/tokenizer_config.json')) return Response.json(config)
  if (url.endsWith('/tokenizer.json')) return Response.json(definition)
  throw new Error('Unexpected attempt to fetch a non-tokenizer file')
}
const fetcher = vi.fn(fixture)
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-tokenizer-'))
  setLocalModelCacheDir(root)
  setHfEndpoint(endpoint + '///')
  vi.stubGlobal('fetch', fetcher.mockReset().mockImplementation(fixture))
})

afterEach(async () => {
  await disposeLocalTokenizers()
  setLocalModelCacheDir(undefined)
  setHfEndpoint(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function finish(model = id) {
  await vi.waitFor(() => expect(hasActiveLocalTokenizerDownload()).toBe(false), { interval: 10, timeout: 8000 })
  return inspectLocalTokenizer(model)
}

async function install(model = id) {
  const started = await downloadLocalTokenizer(model)
  expect(started.status).toBe('downloading')
  const result = await finish(model)
  expect(result, result.message).toMatchObject({ status: 'ready', health: 'healthy', progress: 100 })
  const directory = result.tokenizerDir!
  const path = join(directory, TOKENIZER_MARKER)
  const marker = JSON.parse(await readFile(path, 'utf8')) as TokenizerManifest
  return { directory, path, marker }
}

describe('explicit, independent Hugging Face tokenizers', () => {
  it('never fetches missing files during inspection, self-test, preview or removal', async () => {
    expect((await inspectLocalTokenizer(id)).status).toBe('not_downloaded')
    await expect(tokenizeLocalText(id, 'hello')).rejects.toThrow(/not downloaded/)
    expect((await selfTestLocalTokenizer(id)).health).toBe('unhealthy')
    expect((await deleteLocalTokenizer(id)).status).toBe('not_downloaded')
    expect(fetcher).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  })

  it('pins matching Hub files to one revision and uses the same offline counter after restart', async () => {
    fetcher.mockResolvedValueOnce(Response.json(config, { headers: { 'x-repo-commit': commit } }))
    const { directory, marker } = await install()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `${endpoint}/${id}/resolve/main/tokenizer_config.json`,
      `${endpoint}/${id}/resolve/${commit}/tokenizer.json`,
    ])
    expect(marker).toMatchObject({ modelId: id, runtime: LOCAL_TOKENIZER_RUNTIME, revision: commit })
    expect((await readdir(join(directory, marker.snapshot))).sort()).toEqual(['tokenizer.json', 'tokenizer_config.json'])
    await disposeLocalTokenizers()
    setHfEndpoint('invalid mirror ignored offline')
    expect((await inspectLocalTokenizer(id)).status).toBe('ready')
    expect(await tokenizeLocalText(id, 'Hello 世界!')).toEqual({
      count: 4, ids: [4, 5, 6, 7], tokens: ['hello', '世', '界', '!'], truncated: false,
    })
    const long = 'hello '.repeat(160)
    expect(await tokenizeLocalText(id, long)).toEqual({
      count: 160, ids: Array(128).fill(4), tokens: Array(128).fill('hello'), truncated: true,
    })
    expect((await tokenizeLocalText(id, '   ')).count).toBe(0)
    await expect(tokenizeLocalText(id, '中'.repeat(8193))).rejects.toThrow(/8192/)
    vi.stubEnv('DSH_KNOWLEDGE_TOKENIZER_DIR', directory)
    expect(configuredCounter()?.(long)).toBe(160)
    expect(configuredCounter()?.('Hello 世界!')).toBe(4)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('uses HF_ENDPOINT for a local mirror without revision headers and never fetches weights', async () => {
    setHfEndpoint(undefined)
    vi.stubEnv('HF_ENDPOINT', 'http://127.0.0.1:8282/hub/')
    await install()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `http://127.0.0.1:8282/hub/${id}/resolve/main/tokenizer_config.json`,
      `http://127.0.0.1:8282/hub/${id}/resolve/main/tokenizer.json`,
    ])
  })

  it('revalidates obsolete runtime metadata entirely offline', async () => {
    const { path, directory, marker } = await install()
    await writeFile(path, JSON.stringify({ ...marker, runtime: 'old-runtime' }))
    expect((await inspectLocalTokenizer(id)).health).toBe('unhealthy')
    expect(() => readConfiguredTokenizer(directory)).toThrow(/self-test/)
    await expect(tokenizeLocalText(id, 'hello')).rejects.toThrow(/self-test/)
    expect((await selfTestLocalTokenizer(id)).status).toBe('ready')
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ runtime: LOCAL_TOKENIZER_RUNTIME, snapshot: marker.snapshot })
    expect(readConfiguredTokenizer(directory)).toEqual({ definition, config })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('detects same-size file changes, refuses corrupt bytes offline and can repair on explicit download', async () => {
    const { marker, directory } = await install()
    const file = join(directory, marker.snapshot, 'tokenizer.json')
    await writeFile(file, (await readFile(file, 'utf8')).replace('hello', 'hullo'))
    expect((await inspectLocalTokenizer(id)).status).toBe('unhealthy')
    expect((await selfTestLocalTokenizer(id)).health).toBe('unhealthy')
    await expect(tokenizeLocalText(id, 'hello')).rejects.toThrow(/digest/)
    expect(() => readConfiguredTokenizer(directory)).toThrow(/digest/)
    expect(fetcher).toHaveBeenCalledTimes(2)
    const next = await install()
    expect(next.directory).toBe(directory)
    expect(next.marker.snapshot).not.toBe(marker.snapshot)
    expect((await readdir(directory)).sort()).toEqual([TOKENIZER_MARKER, next.marker.snapshot].sort())
  })

  it('a failing compatibility probe vetoes an apparently intact snapshot', async () => {
    const { marker, directory, path } = await install()
    const file = join(directory, marker.snapshot, 'tokenizer.json')
    const incompatible = JSON.stringify({ model: { type: 'unsupported' } })
    await writeFile(file, incompatible)
    marker.files['tokenizer.json'] = { bytes: Buffer.byteLength(incompatible), sha256: tokenizerDigest(incompatible) }
    await writeFile(path, JSON.stringify(marker))
    const result = await selfTestLocalTokenizer(id)
    expect(result).toMatchObject({ status: 'unhealthy', health: 'unhealthy' })
    expect((await inspectLocalTokenizer(id)).status).toBe('unhealthy')
    await expect(tokenizeLocalText(id, 'hello')).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('keeps the previous pair intact after invalid JSON, failed compatibility, or mismatched revisions', async () => {
    const { marker, directory } = await install()
    for (const badResponse of [
      () => fetcher.mockResolvedValueOnce(new Response('<html>bad gateway</html>')),
      () => fetcher.mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({ model: { type: 'unsupported' } })),
      () => fetcher.mockResolvedValueOnce(Response.json(config, { headers: { 'x-repo-commit': commit } }))
        .mockResolvedValueOnce(Response.json(definition, { headers: { 'x-repo-commit': 'b'.repeat(40) } })),
    ]) {
      badResponse()
      await downloadLocalTokenizer(id)
      const result = await finish()
      expect(result.status).toBe('ready')
      expect(result.message).toBeTruthy()
      expect((await readdir(directory)).sort()).toEqual([TOKENIZER_MARKER, marker.snapshot].sort())
      expect((await tokenizeLocalText(id, 'HELLO')).ids).toEqual([4])
    }
  })

  it('isolates same-name embeddings, single-segment repositories and case variants during deletion', async () => {
    const weights = join(root, id, 'tokenizer.json')
    await mkdir(join(root, id), { recursive: true })
    await writeFile(weights, 'embedding')
    const folders = new Set<string>()
    for (const name of [id, 'Example', id.toLowerCase()]) folders.add((await install(name)).directory)
    expect(folders.size).toBe(3)
    await deleteLocalTokenizer('Example')
    await deleteLocalTokenizer(id.toLowerCase())
    expect((await inspectLocalTokenizer(id)).status).toBe('ready')
    await deleteLocalTokenizer(id)
    expect((await inspectLocalTokenizer(id)).status).toBe('not_downloaded')
    expect(await readFile(weights, 'utf8')).toBe('embedding')
  })
})

function stallDownload() {
  const cancel = vi.fn()
  let release!: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(config)))
        controller.close()
      }
    },
    cancel,
  })
  fetcher.mockResolvedValueOnce(new Response(body))
  return { cancel, release, started: () => vi.waitFor(() => expect(body.locked).toBe(true)) }
}

describe('bounded and cancellable tokenizer lifecycle', () => {
  it('coalesces active transfers and cancellation cannot delete a healthy snapshot', async () => {
    const { directory, marker } = await install()
    const stall = stallDownload()
    await Promise.all([downloadLocalTokenizer(id), downloadLocalTokenizer(id)])
    await stall.started()
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(hasActiveLocalTokenizerDownload()).toBe(true)
    expect((await cancelLocalTokenizerDownload(id)).status).toBe('ready')
    expect(stall.cancel).toHaveBeenCalledOnce()
    expect((await cancelLocalTokenizerDownload(id)).status).toBe('ready')
    expect(hasActiveLocalTokenizerDownload()).toBe(false)
    expect((await readdir(directory)).sort()).toEqual([TOKENIZER_MARKER, marker.snapshot].sort())
  })

  it.each(['remove', 'dispose'] as const)('drains transfers on %s and permits a clean restart', async operation => {
    const stall = stallDownload()
    await downloadLocalTokenizer(id)
    await stall.started()
    if (operation === 'remove') await deleteLocalTokenizer(id)
    else await disposeLocalTokenizers()
    expect(stall.cancel).toHaveBeenCalledOnce()
    expect((await inspectLocalTokenizer(id)).status).toBe('not_downloaded')
    expect(hasActiveLocalTokenizerDownload()).toBe(false)
    await install()
  })

  it('does not publish into either root if the cache is switched during a transfer', async () => {
    const stall = stallDownload()
    await downloadLocalTokenizer(id)
    await stall.started()
    setLocalModelCacheDir(join(root, 'other'))
    expect((await inspectLocalTokenizer(id)).status).toBe('not_downloaded')
    stall.release()
    expect((await finish()).status).toBe('not_downloaded')
    setLocalModelCacheDir(root)
    expect((await inspectLocalTokenizer(id)).status).toBe('not_downloaded')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('enforces the total deadline while reading a stalled response', async () => {
    const stall = stallDownload()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const clock = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 180_000 ? clock.signal : timeout(ms))
    await downloadLocalTokenizer(id)
    await stall.started()
    clock.abort(new DOMException('Timed out', 'TimeoutError'))
    expect(await finish()).toMatchObject({ status: 'error', message: 'Timed out' })
    expect(stall.cancel).toHaveBeenCalledOnce()
  })

  it('respects caller cancellation of local previews and self-tests', async () => {
    await install()
    const controller = new AbortController()
    const preview = tokenizeLocalText(id, 'hello', controller.signal)
    controller.abort(new Error('Cancelled by caller'))
    await expect(preview).rejects.toThrow(/Cancelled by caller/)
    await expect(selfTestLocalTokenizer(id, controller.signal)).rejects.toThrow(/Cancelled by caller/)
    expect((await inspectLocalTokenizer(id)).status).toBe('ready')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('caps both declared and actual sizes and reports empty files or missing Hub resources', async () => {
    for (const [response, pattern] of [
      [new Response('tiny', { headers: { 'content-length': '999999999' } }), /size limit/],
      [new Response(new Uint8Array(2 * 1024 * 1024 + 1)), /size limit/],
      [new Response(''), /Empty tokenizer_config/],
      [new Response('sensitive response body', { status: 404 }), /HTTP 404/],
    ] as const) {
      fetcher.mockResolvedValueOnce(response)
      await downloadLocalTokenizer(id)
      const result = await finish()
      expect(result.status).toBe('error')
      expect(result.message).toMatch(pattern)
      expect(result.message).not.toContain('sensitive')
    }
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('rejects unsupported sources, unsafe IDs and snapshot path traversal before use', async () => {
    await expect(downloadLocalTokenizer('../unsafe')).rejects.toThrow(/repository id/)
    await expect(deleteLocalTokenizer('owner/..')).rejects.toThrow(/repository id/)
    setHfEndpoint('https://example.org/?query=invalid')
    await downloadLocalTokenizer(id)
    expect((await finish()).status).toBe('error')
    expect(fetcher).not.toHaveBeenCalled()
    setHfEndpoint(endpoint)
    const { directory, path, marker } = await install()
    await writeFile(path, JSON.stringify({ ...marker, snapshot: '../../unrelated' }))
    await expect(tokenizeLocalText(id, 'test')).rejects.toThrow(/metadata/)
    expect(() => readConfiguredTokenizer(directory)).toThrow(/metadata/)
    expect((await inspectLocalTokenizer(id)).status).toBe('unhealthy')
  })

  it('never follows a linked managed directory on install or removal', async () => {
    const external = join(root, 'unrelated')
    const link = join(root, '.dsh-tokenizers')
    await mkdir(external)
    await symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await downloadLocalTokenizer(id)
      expect((await finish()).health).toBe('unhealthy')
      await expect(deleteLocalTokenizer(id)).rejects.toThrow(/directory/)
      expect(await readdir(external)).toEqual([])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      await unlink(link)
    }
  })
})
