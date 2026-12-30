#!/usr/bin/env node

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { npmInvocation } from './npm-cli.mjs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatUninstallWarning, runSupervised, verifyUninstallOutcome } from './smoke-packed-lifecycle.mjs'

const STARTUP_TIMEOUT_MS = 120_000
const SHUTDOWN_TIMEOUT_MS = 15_000
const UNINSTALL_TIMEOUT_MS = 120_000

function command(name) {
  return process.platform === 'win32' ? `${name}.cmd` : name
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32' && executable.endsWith('.cmd'),
    ...options,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`
    throw new Error(`${executable} ${args.join(' ')} failed (${result.status ?? result.signal ?? 'unknown'})\n${detail}`)
  }
  return result.stdout ?? ''
}

// Match the official web CLI's browser flow in the disposable test home.
// Only use this child process's loopback URL. Never print a launch link.
export function redactLaunch(output) {
  return output.replace(/([?&]token=)[^\s)]+/gu, '$1<redacted>')
}

export function smokeClient(port, output, request = fetch) {
  const origin = 'http://127.0.0.1:' + port
  let cookie
  return async (url, options = {}) => {
    const target = new URL(url)
    if (target.origin !== origin || (target.pathname !== '/' && !target.pathname.startsWith('/knowledge/'))) {
      throw new Error('Unexpected smoke request destination')
    }
    if (!cookie) {
      const launch = /dsh web: (http:\/\/[^\s]+)/u.exec(output())?.[1]
      if (launch === undefined) throw new Error('Waiting for DSH web readiness')
      const entry = new URL(launch)
      if (entry.origin !== origin || entry.pathname !== '/' || !entry.searchParams.get('token')) {
        throw new Error('Unexpected DSH web launch URL')
      }
      const exchange = await request(entry, { redirect: 'manual', signal: options.signal })
      if (exchange.status !== 303 || exchange.headers.get('location') !== './') throw new Error('DSH web sign-in failed')
      cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]
      if (!cookie) throw new Error('DSH web sign-in did not issue a cookie')
    }
    const headers = new Headers(options.headers)
    headers.set('cookie', cookie)
    headers.set('origin', origin)
    return request(target, { ...options, headers, redirect: 'error' })
  }
}

async function verifyKnowledge(port, client) {
  const page = await client('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(15_000) })
  assert.equal(page.status, 200)
  const boot = /globalThis\["__DSH_BOOT__"\]\s*=\s*([^<]+)<\/script>/u.exec(await page.text())
  assert.ok(boot, 'DSH did not render a web module graph')
  const { entries } = JSON.parse(boot[1])
  const plugin = entries.find(row => row.id === 'dsh-knowledge')
  assert.ok(plugin?.url, 'Knowledge panel missing from the DSH web client')
  assert.ok(plugin.inject?.includes('@deepseek-ai/dsh-client-ui-react'), 'Missing host React dependency')
  for (const id of plugin.inject) assert.ok(entries.some(row => row.id === id), 'Missing web module ' + id)
  console.log('DSH web client lists the knowledge panel and all its dependencies')

  const post = async (path, data) => {
    const response = await client('http://127.0.0.1:' + port + '/knowledge' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(15_000),
    })
    assert.ok(response.ok, path + ' returned HTTP ' + response.status)
    const result = await response.json()
    assert.equal(result.ok, true, path)
    return result.value
  }
  const base = await post('/bases', { name: 'Packed smoke', config: { embeddingProvider: 'none' } })
  const doc = await post('/bases/' + base.id + '/documents', {
    baseId: base.id, title: 'Equipment log', content: 'The cooling pump needs inspection every five weeks.',
  })
  const search = baseIds => post('/search', { query: 'cooling pump', mode: 'lexical', baseIds, groupByDocument: true })
  const { hits } = await search([base.id])
  assert.equal(hits[0]?.docId, doc.id)
  assert.equal(hits[0].baseId, base.id)
  assert.ok(hits[0].text.includes('five weeks'))
  assert.deepEqual((await search([])).hits, [])
}

export async function waitForKnowledge(port, child, logs, options = {}) {
  const {
    timeoutMs = STARTUP_TIMEOUT_MS,
    stableMs = 1_000,
    pollMs = 250,
    fetchImpl = fetch,
  } = options
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  let readySince
  let spawnError
  const onError = error => { spawnError = error }
  const assertRunning = () => {
    if (spawnError !== undefined) throw new Error(`DSH could not start: ${spawnError.message}\n\n${logs()}`)
    if (child.exitCode !== null || child.signalCode != null) {
      throw new Error(`DSH exited during startup (${child.exitCode ?? child.signalCode})\n\n${logs()}`)
    }
  }
  child.on('error', onError)
  try {
    while (Date.now() < deadline) {
      assertRunning()
      let ready = false
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/knowledge/bases`, { signal: AbortSignal.timeout(2_000) })
        const body = await response.text()
        if (response.ok) {
          const parsed = JSON.parse(body)
          ready = parsed?.ok === true && Array.isArray(parsed.value)
          if (!ready) lastError = `unexpected response: ${body.slice(0, 500)}`
        } else {
          lastError = `HTTP ${response.status}: ${body.slice(0, 500)}`
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      assertRunning()
      if (ready) {
        readySince ??= Date.now()
        if (Date.now() - readySince >= stableMs) return
      } else {
        readySince = undefined
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, Math.min(pollMs, Math.max(0, deadline - Date.now()))))
    }
    assertRunning()
    throw new Error(`DSH knowledge route did not become ready: ${lastError}\n\n${logs()}`)
  } finally {
    child.removeListener('error', onError)
  }
}

async function stopProcess(child) {
  if (child.exitCode !== null) return
  const exited = new Promise(resolvePromise => {
    if (child.exitCode !== null) resolvePromise(undefined)
    else child.once('exit', resolvePromise)
  })
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGTERM')
  }
  let timer
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DSH did not stop within the shutdown deadline')), SHUTDOWN_TIMEOUT_MS)
      }),
    ])
  } finally { clearTimeout(timer) }
}

async function main() {
  const configuredDsh = process.env.DSH_CMD
  const dshIsScript = configuredDsh !== undefined && /\.(?:mjs|cjs|js)$/i.test(configuredDsh)
  const dsh = dshIsScript ? process.execPath : configuredDsh ?? command('dsh')
  const dshPrefix = dshIsScript ? [resolve(configuredDsh)] : []
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-smoke-'))
  const packDir = join(root, 'pack')
  const home = join(root, 'home')
  const profiles = join(home, 'profiles')
  const port = Number(process.env.DSH_SMOKE_PORT ?? 31879)
  await mkdir(packDir, { recursive: true })
  await mkdir(profiles, { recursive: true })
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|SECRET|TOKEN|PASSWORD/i.test(key))),
    DSH_AGENTS_HOME: join(root, '.agents'),
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    NO_COLOR: '1',
    PATH: process.env.PATH ?? process.env.Path ?? '',
  }
  let child
  let output = ''
  try {
    // Let the official CLI create the built-in profile manifest and bundle
    // stack first. We then extend its own workspace file with this plugin's
    // native build approvals — writing a workspace one directory above the
    // profile would not affect the pnpm command whose cwd is profiles/web.
    run(dsh, [...dshPrefix, '--profile', 'web', '--dump-config'], { env })
    await writeFile(join(profiles, 'web', 'pnpm-workspace.yaml'), [
      'packages:',
      '  - .',
      '',
      'nodeLinker: hoisted',
      'autoInstallPeers: false',
      '',
      'allowBuilds:',
      '  esbuild: true',
      '  onnxruntime-node: true',
      '  protobufjs: true',
      '  sharp: true',
      '  tesseract.js: false',
      '',
    ].join('\n'))
    const [npmCommand, npmArgs] = npmInvocation([
      'pack', '--json', '--ignore-scripts', '--pack-destination', packDir, '--cache', join(root, 'npm-cache'),
    ])
    const packedOutput = run(npmCommand, npmArgs)
    const packed = JSON.parse(packedOutput)[0]
    if (packed?.filename === undefined) throw new Error('npm pack did not return a tarball filename')
    const tarball = resolve(packDir, packed.filename)
    console.log('Packed smoke artifact integrity', packed.integrity)
    run(dsh, [...dshPrefix, 'plugin', '--profile', 'web', 'add', tarball], {
      env,
      stdio: 'inherit',
      timeout: 10 * 60_000,
    })

    child = spawn(dsh, [...dshPrefix, '--profile', 'web', '--no-open', '--port', String(port)], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && dsh.endsWith('.cmd'),
    })
    child.stdout?.on('data', chunk => { output += chunk.toString() })
    child.stderr?.on('data', chunk => { output += chunk.toString() })
    child.once('error', error => { output += `\nspawn error: ${error.message}` })
    const client = smokeClient(port, () => output)
    await waitForKnowledge(port, child, () => redactLaunch(output), { fetchImpl: client })
    await verifyKnowledge(port, client)
    console.log('Authenticated import, source and empty-scope checks passed')
    console.log(`packed DSH smoke passed at http://127.0.0.1:${port}/knowledge/bases`)
    await stopProcess(child)
    const uninstall = await runSupervised(dsh, [...dshPrefix, 'plugin', '--profile', 'web', 'remove', 'dsh-knowledge'], {
      env,
      stdio: 'inherit',
      timeoutMs: Number(process.env.DSH_SMOKE_UNINSTALL_TIMEOUT_MS ?? UNINSTALL_TIMEOUT_MS),
    })
    const profilePackagePath = join(profiles, 'web', 'package.json')
    const profilePackage = JSON.parse(await readFile(profilePackagePath, 'utf8'))
    const uninstallWarning = verifyUninstallOutcome(uninstall, profilePackage, {
      strictBundleCleanup: process.env.DSH_SMOKE_STRICT_UNINSTALL === '1',
    })
    if (uninstallWarning !== undefined) {
      console.warn(formatUninstallWarning(uninstallWarning, {
        githubActions: process.env.GITHUB_ACTIONS === 'true',
      }))
    }
    console.log('official DSH remove round-trip passed')
  } catch (error) {
    if (output !== '') console.error(`\n--- captured DSH output ---\n${redactLaunch(output)}`)
    throw error
  } finally {
    if (child !== undefined && child.exitCode === null) {
      try { await stopProcess(child) } catch (error) { console.error(error instanceof Error ? error.message : String(error)) }
    }
    await rm(root, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
