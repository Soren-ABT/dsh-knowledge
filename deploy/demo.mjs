// Loopback-only local fixture. Never expose this profile through a proxy.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from './server.mjs'
process.umask(0o077)
for (const key of Object.keys(process.env)) if (key.startsWith('DSH_KNOWLEDGE_')) delete process.env[key]
const home = await mkdtemp(join(tmpdir(), 'kb-preview-'))
const instance = await start({ home, port: 0, knowledge: { authMode: 'none' } })
try {
  const base = await instance.service.createBase({ name: 'Aster project · local demo' })
  for (const [title, content] of [
    ['Handover', 'The Aster site handover was signed on May 10, 2026.'],
    [
      'Commissioning',
      'The Aster site may open three calendar days after handover, but only once the Cedar clearance is effective. Both conditions apply.',
    ],
    ['Clearance', 'The Cedar clearance takes effect on May 16, 2026.'],
  ])
    await instance.service.addFileDocument({
      baseId: base.id, fileName: title + '.txt', contentBase64: Buffer.from(content).toString('base64'),
    })
  console.log('Temporary local demo, no external services:', instance.origin)
} catch (error) {
  await instance.close()
  throw error
}
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    await instance.close()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
    process.exit(0)
  })
