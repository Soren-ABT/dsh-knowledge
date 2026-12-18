// Loopback-only local fixture. Never expose this profile through a proxy.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { start } from './server.mjs'
import { importDemoPdfs } from './demo-pdfs.mjs'
const { values } = parseArgs({ options: { 'pdf-dir': { type: 'string' }, 'ocr-dir': { type: 'string' } } })
for (const path of Object.values(values)) if (!path.trim()) throw Error('Specify a directory path')
process.umask(0o077)
for (const key of Object.keys(process.env)) if (key.startsWith('DSH_KNOWLEDGE_')) delete process.env[key]
const home = await mkdtemp(join(tmpdir(), 'kb-preview-'))
let instance, stopping
function close() {
  return stopping ??= (async () => {
    await instance?.close()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  })()
}
try {
  instance = await start({ home, port: 0, knowledge: {
    authMode: 'none',
    ...(values['ocr-dir'] && { ocrInstallDir: resolve(values['ocr-dir']) }),
  } })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void close().then(() => process.exit(0)))
  console.log('Temporary local demo', instance.origin + '/knowledge/')
  const count = await importDemoPdfs(instance.service, values['pdf-dir'] && resolve(values['pdf-dir']))
  console.log('Indexed PDFs', count)
} catch (error) {
  const cancelled = !!stopping
  await close()
  if (!cancelled) throw error
}
