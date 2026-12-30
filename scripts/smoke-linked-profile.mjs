#!/usr/bin/env node
// Exercise the DSH 0.4 linked-root peer gate with real app-boot interception (#104).
// The source checkout's devDependencies would hide undeclared peers, so copy
// only distributable files and link ordinary dependencies into a temporary root.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const sdk = resolve(process.env.DSH_SDK_DIR ?? '../dsh')
const installAnchor = join(sdk, 'apps/cli/package.json')
const home = await mkdtemp(join(tmpdir(), 'knowledge-link-'))
process.env.DSH_HOME = home
const link = async (source, target) => {
  await mkdir(dirname(target), { recursive: true })
  await symlink(await realpath(source), target, process.platform === 'win32' ? 'junction' : 'dir')
}

const fibers = []
try {
  const { Context } = await import('@deepseek-ai/cordis')
  const { PluginPackages, loadProfileDirectory, createRuntimeResolution } =
    await import(pathToFileURL(join(sdk, 'packages/boot/app-boot/lib/index.js')).href)
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const target = join(home, 'external')
  const dir = join(home, 'profiles', 'test')
  await mkdir(target)
  for (const file of ['lib', 'package.json', 'cordis.patch.yml', 'dsh.plugin.json']) {
    await cp(file, join(target, file), { recursive: true })
  }
  for (const name of Object.keys(pkg.dependencies)) {
    await link(resolve('node_modules', name), join(target, 'node_modules', name))
  }
  await link(target, join(dir, 'node_modules', pkg.name))
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'test', dependencies: { [pkg.name]: 'link:../../external' },
    dsh: { profile: { bundles: [pkg.name] } },
  }))
  const externalRequire = createRequire(join(target, 'package.json'))
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-storage-domain', 'zod']) {
    assert.throws(() => externalRequire.resolve(name), { code: 'MODULE_NOT_FOUND' })
  }
  const profile = loadProfileDirectory('dsh', dir, installAnchor)
  assert.deepEqual(profile.skippedBundles, [])
  const resolution = await createRuntimeResolution({ home, installAnchor, profile })
  assert.ok(resolution.linkedRoots.some(root => root.name === pkg.name))
  const ctx = new Context()
  fibers.push(await ctx.plugin(PluginPackages, { resolution }))
  const entry = join(dir, 'probe.mjs')
  await writeFile(entry, `import 'dsh-knowledge'
    export { KnowledgeService } from 'dsh-knowledge/knowledge'
    export * as tools from 'dsh-knowledge/tool-knowledge'`)
  const { KnowledgeService, tools } = await import(pathToFileURL(entry).href)
  const routes = []
  ctx.provide('webServer', { register(route) { routes.push(route); return () => {} } })
  fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-session-data-persisted')).default))
  fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-session-projection')).default))
  fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-system-prompt')).default))
  fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-tools')).default))
  fibers.push(await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native')))
  fibers.push(await ctx.plugin(KnowledgeService, {}))
  fibers.push(await ctx.plugin(tools))
  await ctx.knowledge.whenReady()
  const route = routes.find(route => route.kind === 'prefix' && route.path === '/knowledge')
  assert.ok(route)
  const server = createServer(route.handler)
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/knowledge/bases`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).value, [])
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  assert.ok(ctx.tools.get('knowledge_search'))
  assert.ok(ctx.tools.get('knowledge_research'))
  assert.ok(ctx.tools.get('knowledge_omit_results'))
  const names = ctx.tools.getAll().map(tool => tool.name).filter(name => name.startsWith('knowledge_'))
  assert.equal(names.length, 17)
  console.log('Linked bundle resolved via DSH app-boot, /knowledge and 17 tools registered')
} finally {
  try { for (const fiber of fibers.reverse()) await fiber.dispose() }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }) }
}
