#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatUninstallWarning, runSupervised, terminateProcessTree, verifyUninstallOutcome } from './smoke-packed-lifecycle.mjs'

const STARTUP_TIMEOUT_MS = 120_000
const SHUTDOWN_TIMEOUT_MS = 15_000
const UNINSTALL_TIMEOUT_MS = 120_000

function command(name) {
  return process.platform === 'win32' ? `${name}.cmd` : name
}

/** `pack` uses npm-only flags (`--ignore-scripts`, `--cache`), which pnpm's own
 *  CLI rejects, so an `npm_execpath` pointing at pnpm cannot be reused here. */
function npmInvocation(args) {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && !/^pnpm/i.test(basename(execpath))) return [process.execPath, [execpath, ...args]]
  return [command('npm'), args]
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

// Ask the OS for a per-run loopback port immediately before launch. An
// explicit override must be unused too. Verify release after the child exits.
export async function availableSmokePort(requested = 0) {
  if (!Number.isInteger(requested) || requested < 0 || requested > 65535) throw new Error('Invalid smoke port')
  const probe = createServer(socket => socket.destroy())
  return new Promise((resolvePort, reject) => {
    probe.once('error', reject)
    probe.listen({ host: '127.0.0.1', port: requested, exclusive: true }, () => {
      const { port } = probe.address()
      probe.close(error => error ? reject(error) : resolvePort(port))
    })
  })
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

async function main() {
  const configuredDsh = process.env.DSH_CMD
  const dshIsScript = configuredDsh !== undefined && /\.(?:mjs|cjs|js)$/i.test(configuredDsh)
  const dsh = dshIsScript ? process.execPath : configuredDsh ?? command('dsh')
  const dshPrefix = dshIsScript ? [resolve(configuredDsh)] : []
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-smoke-'))
  const packDir = join(root, 'pack')
  const home = join(root, 'home')
  const profiles = join(home, 'profiles')
  await mkdir(packDir, { recursive: true })
  await mkdir(profiles, { recursive: true })
  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    NO_COLOR: '1',
    PATH: process.env.PATH ?? process.env.Path ?? '',
  }
  let child
  let cleanupPending = false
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
    run(dsh, [...dshPrefix, 'plugin', '--profile', 'web', 'add', tarball], {
      env,
      stdio: 'inherit',
      timeout: 10 * 60_000,
    })

    const installedGuides = join(profiles, 'web', 'node_modules', packed.name, 'scripts', 'check-guides.mjs')
    run(process.execPath, [installedGuides], { env, stdio: 'inherit' })

    const port = await availableSmokePort(Number(process.env.DSH_SMOKE_PORT ?? 0))
    child = spawn(dsh, [...dshPrefix, '--profile', 'web', '--no-open', '--port', String(port)], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32' && dsh.endsWith('.cmd'),
    })
    child.stdout?.on('data', chunk => { output += chunk.toString() })
    child.stderr?.on('data', chunk => { output += chunk.toString() })
    child.once('error', error => { output += `\nspawn error: ${error.message}` })
    await waitForKnowledge(port, child, () => output)
    cleanupPending = true
    await terminateProcessTree(child, SHUTDOWN_TIMEOUT_MS)
    await availableSmokePort(port)
    cleanupPending = false
    console.log(`packed DSH smoke passed at http://127.0.0.1:${port}/knowledge/bases`)
    const uninstall = await runSupervised(dsh, [...dshPrefix, 'plugin', '--profile', 'web', 'remove', 'dsh-knowledge'], {
      env,
      stdio: 'inherit',
      timeoutMs: Number(process.env.DSH_SMOKE_UNINSTALL_TIMEOUT_MS ?? UNINSTALL_TIMEOUT_MS),
    })
    if (uninstall.cleanupFailed) {
      cleanupPending = true
      throw uninstall.error
    }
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
    if (output !== '') console.error(`\n--- captured DSH output ---\n${output}`)
    throw error
  } finally {
    try {
      if (!cleanupPending && child !== undefined && child.exitCode === null && child.signalCode == null) {
        cleanupPending = true
        await terminateProcessTree(child, SHUTDOWN_TIMEOUT_MS)
        cleanupPending = false
      }
    } finally {
      if (cleanupPending) console.error(`Process cleanup unconfirmed. Preserved temporary profile at ${root}`)
      else await rm(root, { recursive: true, force: true })
    }
  }
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
