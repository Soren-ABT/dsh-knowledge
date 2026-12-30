import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setAddressResolver } from '../src/knowledge/net.js'
import { downloadPinnedAsset } from '../src/knowledge/ocr3-download.js'
import { prepareManagedPython } from '../src/knowledge/ocr3-python.js'
import { ocr3Bootstrap, ocr3ReleaseBase } from '../src/knowledge/ocr3-release.js'

let root: string
const source = ocr3ReleaseBase() + 'test.whl'
const cdn = 'https://release-assets.githubusercontent.com/asset?signed=1'
const signal = new AbortController().signal
const publicIp = { address: '93.184.216.34', family: 4 as const }
const request = vi.fn<typeof fetch>()
const pin = (value: Buffer) => ({ bytes: value.length, sha256: createHash('sha256').update(value).digest('hex') })
const download = (url = source) => downloadPinnedAsset(url, join(root, 'worker.whl'), pin(Buffer.from('abc')), () => {}, signal)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ocr3-download-'))
  setAddressResolver(async () => [publicIp])
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(async () => {
  setAddressResolver(undefined)
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

it('rechecks DNS and pins each GitHub hop while preserving resume headers', async () => {
  const hosts: string[] = []
  setAddressResolver(async host => { hosts.push(host); return [publicIp] })
  await writeFile(join(root, 'worker.whl.part'), 'a')
  request.mockResolvedValueOnce(Response.redirect(cdn))
    .mockResolvedValueOnce(new Response('bc', { status: 206, headers: { 'content-range': 'bytes 1-2/3' } }))
  await download()
  expect(hosts).toEqual(['github.com', 'release-assets.githubusercontent.com'])
  expect(request.mock.calls.map(([url]) => url)).toEqual([source, cdn])
  for (const [, options] of request.mock.calls) {
    expect(options).toMatchObject({ dispatcher: expect.anything(), redirect: 'manual', headers: { Range: 'bytes=1-' } })
  }
  expect(await readFile(join(root, 'worker.whl'), 'utf8')).toBe('abc')
  await download()
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(['https://example.org', 'http://github.com', 'https://github.com:8443', 'https://user@github.com', 'https://169.254.169.254',
  'https://release-assets.githubusercontent.com.example.org', 'https://files.pythonhosted.org/unrelated'])(
  'cancels the redirect body and rejects unapproved target %s before another request', async location => {
    const redirect = new Response('stop', { status: 302, headers: { location } })
    request.mockResolvedValueOnce(redirect)
    await expect(download()).rejects.toThrow(/redirect/)
    expect(redirect.bodyUsed).toBe(true)
    expect(request).toHaveBeenCalledTimes(1)
  })

it('rejects unsupported sources and mixed public and private DNS responses, including same-host redirects', async () => {
  await expect(download('https://unknown.example')).rejects.toThrow(/source/)
  const unsafe = [publicIp, { address: '169.254.169.254', family: 4 as const }]
  setAddressResolver(async () => unsafe)
  await expect(download()).rejects.toThrow(/private address/)
  expect(request).not.toHaveBeenCalled()
  let lookup = 0
  setAddressResolver(async () => lookup++ === 0 ? [publicIp] : unsafe)
  request.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/redirect' } }))
  await expect(download()).rejects.toThrow(/private address/)
  expect(request).toHaveBeenCalledTimes(1)
})

it('caps redirect loops and rejects changed content', async () => {
  request.mockImplementation(async () => Response.redirect(source))
  await expect(download()).rejects.toThrow(/redirect/)
  expect(request).toHaveBeenCalledTimes(5)
  request.mockResolvedValueOnce(new Response('xyz'))
  await expect(download()).rejects.toThrow(/Checksum mismatch/)
  await expect(stat(join(root, 'worker.whl.part'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(process.platform === 'win32')('never resumes writes through a symlink', async () => {
  const original = join(root, 'other')
  await writeFile(original, 'a')
  await symlink(original, join(root, 'worker.whl.part'))
  await expect(download()).rejects.toThrow(/Unsafe/)
  expect(request).not.toHaveBeenCalled()
  expect(await readFile(original, 'utf8')).toBe('a')
})

it('rejects a hard link planted during a request before truncating the original', async () => {
  const original = join(root, 'other')
  await writeFile(original, 'private')
  request.mockImplementationOnce(async () => {
    await link(original, join(root, 'worker.whl.part'))
    return new Response('abc')
  })
  await expect(download()).rejects.toThrow(/Unsafe/)
  expect(await readFile(original, 'utf8')).toBe('private')
})

it('rebuilds a substituted uv executable from the pinned wheel without downloading it again', async () => {
  const saved = { ...ocr3Bootstrap }
  const wheel = join(root, 'downloads', `uv-${saved.uv_version}-${saved.platform}.whl`)
  const uv = join(root, `bootstrap-${saved.uv_version}`, 'uv')
  const python = join(root, 'interpreters', `cpython-${saved.python_version}-test`, 'bin', 'python3.12')
  await Promise.all([wheel, uv, python].map(file => mkdir(dirname(file), { recursive: true })))
  const archive = new JSZip().file(`uv-${saved.uv_version}.data/scripts/uv`, 'verified')
  const bytes = await archive.generateAsync({ type: 'nodebuffer' })
  await Promise.all([writeFile(wheel, bytes), writeFile(uv, 'tampered'), writeFile(python, 'fixture')])
  try {
    Object.assign(ocr3Bootstrap, pin(bytes))
    const result = await prepareManagedPython(root, () => {}, signal)
    expect(result.python).toBe(python)
    expect(await readFile(result.uv, 'utf8')).toBe('verified')
    expect(request).not.toHaveBeenCalled()
  } finally { Object.assign(ocr3Bootstrap, saved) }
})
