#!/usr/bin/env node
/** Offline diagnostics for a source checkout. No package imports, subprocesses,
 * downloads or edits. The SQLite probes use a private in-memory database. */
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = path => readFileSync(path, 'utf8')
const manifest = path => JSON.parse(read(join(path, 'package.json')))
const file = path => statSync(path, { throwIfNoEntry: false })?.isFile() === true
const canonical = path => {
  try { return realpathSync.native(path) } catch { return undefined }
}

// Only the exact, ^, ~ and >= ranges used in this repository. Reject unknown
// forms rather than treating missing or unsupported constraints as satisfied.
function satisfies(version, range) {
  const parse = value => /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(value)
  const actual = parse(version)
  if (!actual || typeof range !== 'string') return false
  return range.split('||').some(part => {
    const [, op, minimum] = /^(\^|~|>=)?(.+)$/.exec(part.trim()) ?? []
    const target = parse(minimum)
    if (!target) return false
    if (!op) return version === minimum
    const diff = [1, 2, 3].map(i => Number(actual[i]) - Number(target[i]))
    if (actual[4]) {
      if (!target[4] || diff.some(Boolean)) return false
      const a = actual[4].split('.')
      const b = target[4].split('.')
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] === b[i]) continue
        if (a[i] === undefined || b[i] === undefined) return b[i] === undefined
        const numeric = value => /^\d+$/.test(value)
        if (numeric(a[i]) && numeric(b[i])) return +a[i] > +b[i]
        if (numeric(a[i]) !== numeric(b[i])) return numeric(b[i])
        return a[i] > b[i]
      }
    }
    if (diff.find(Boolean) < 0) return false
    if (op === '>=') return true
    if (diff[0] !== 0) return false
    if ((op === '~' || target[1] === '0') && diff[1] !== 0) return false
    return op !== '^' || target[1] !== '0' || target[2] !== '0' || diff[2] === 0
  })
}

function readPins(source) {
  const lines = source.replaceAll('\r', '').split('\n')
  const start = lines.findIndex(line => /^env:\s*$/.test(line))
  const pins = {}
  if (start !== -1) {
    for (const line of lines.slice(start + 1)) {
      if (/^[^\s#]/.test(line)) break
      const match = /^  (DSH_CLI_VERSION|DSH_COMMIT):\s*['"]?([\w.-]+)['"]?\s*(?:#.*)?$/.exec(line)
      if (!match) continue
      if (pins[match[1]]) throw new Error('Duplicate CI pin ' + match[1])
      pins[match[1]] = match[2]
    }
  }
  if (!/^[a-f0-9]{40}$/.test(pins.DSH_COMMIT) || !satisfies(pins.DSH_CLI_VERSION, pins.DSH_CLI_VERSION)) {
    throw new Error('Missing or invalid DSH_COMMIT / DSH_CLI_VERSION in .github/workflows/ci.yml')
  }
  return { version: pins.DSH_CLI_VERSION, commit: pins.DSH_COMMIT }
}

// Git metadata is optional for archives. Handle detached CI checkouts, local
// branches, packed refs and worktrees without invoking git or repository hooks.
function headOf(path) {
  try {
    const dotGit = join(path, '.git')
    const git = file(dotGit) ? resolve(path, read(dotGit).trim().replace(/^gitdir: /, '')) : dotGit
    const head = read(join(git, 'HEAD')).trim()
    if (/^[a-f0-9]{40}$/.test(head)) return head
    const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1]
    if (!ref || ref.includes('..')) return undefined
    const common = join(git, 'commondir')
    const dir = file(common) ? resolve(git, read(common).trim()) : git
    const loose = join(dir, ref)
    if (file(loose)) return read(loose).trim()
    return read(join(dir, 'packed-refs')).split(/\r?\n/).find(line => line.endsWith(' ' + ref))?.split(' ')[0]
  } catch { return undefined }
}

function checkPackage(name, path, ranges) {
  const issues = []
  try {
    const pkg = manifest(path)
    if (pkg.name !== name) issues.push(name + ' links to ' + pkg.name)
    for (const range of new Set(ranges.filter(Boolean))) {
      if (!satisfies(pkg.version, range)) issues.push(name + '@' + pkg.version + ' does not satisfy ' + range)
    }
    const main = pkg.main || pkg.exports?.['.']?.default
    if (typeof main === 'string') {
      const target = join(path, main)
      if (![target, target + '.js', join(target, 'index.js')].some(file)) issues.push(name + ' missing ' + main)
    }
    if (pkg.types && !file(join(path, pkg.types))) issues.push(name + ' missing ' + pkg.types)
  } catch (error) {
    issues.push(name + ' missing or unreadable (' + (error.code ?? error.name) + ')')
  }
  return issues
}

function englishIndex(db) {
  db.exec("CREATE VIRTUAL TABLE english USING fts5(text, tokenize='porter unicode61', content='', contentless_delete=1)")
  db.exec("INSERT INTO english(rowid,text) VALUES (1,'documents')")
  const match = () => db.prepare("SELECT rowid FROM english WHERE english MATCH 'document'").get()
  if (match()?.rowid !== 1) throw new Error('Porter stemming failed')
  db.exec('DELETE FROM english WHERE rowid=1')
  if (match()) throw new Error('Contentless delete failed')
}

function probeSqlite(report, optional = englishIndex) {
  let db
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    db = new DatabaseSync(':memory:')
    db.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE docs USING fts5(text, tokenize='trigram')")
    db.exec("INSERT INTO docs VALUES ('本地知识库')")
    for (const mode of ['row', 'instance']) {
      db.exec("CREATE VIRTUAL TABLE temp.vocab_" + mode + " USING fts5vocab(main, docs, '" + mode + "')")
      const hit = db.prepare("SELECT term FROM vocab_" + mode + " WHERE term='知识库'").get()
      if (!hit) throw new Error('fts5vocab ' + mode + ' failed')
    }
    if (!db.prepare("SELECT rowid FROM docs WHERE docs MATCH '知识库'").get()) throw new Error('FTS5 trigram search failed')
    report('sqlite', 'pass', db.prepare('SELECT sqlite_version() AS version').get().version + ' with FTS5 trigram and fts5vocab')
    try {
      optional(db)
      report('english-index', 'pass', 'FTS5 porter unicode61 with contentless delete')
    } catch (error) {
      report('english-index', 'warn', 'Optional English index unavailable. Existing retrieval remains available. ' + error.message)
    }
  } catch (error) {
    report('sqlite', 'fail', 'node:sqlite requires FTS5 trigram and fts5vocab. ' + error.message)
  } finally {
    db?.close()
  }
}

function doctor() {
  const checks = []
  const report = (id, status, detail, issues = []) => checks.push({ id, status, detail, issues })
  const check = (id, detail, issues) => report(id, issues.length ? 'fail' : 'pass', detail, issues)
  const pkg = manifest(root)
  const nodeRange = pkg.engines?.node
  report('node', satisfies(process.versions.node, nodeRange) ? 'pass' : 'fail',
    process.version + ' on ' + process.platform + '/' + process.arch + ', required ' + nodeRange)
  probeSqlite(report)
  const sibling = resolve(root, '../dsh')
  const sdk = canonical(sibling)
  const configured = process.env.DSH_SDK_DIR && resolve(process.env.DSH_SDK_DIR)
  const paths = []
  if (!sdk) paths.push('Missing sibling checkout ' + sibling)
  if (configured && (!sdk || canonical(configured) !== sdk)) {
    paths.push('DSH_SDK_DIR=' + configured + ' does not select the SDK used by package.json link: dependencies')
  }
  check('sdk-path', sibling + (sdk && sibling !== sdk ? ' -> ' + sdk : ''), paths)

  const { version, commit } = readPins(read(join(root, '.github/workflows/ci.yml')))
  const peers = pkg.peerDependencies ?? {}
  const versions = []
  let actual
  try {
    const installed = manifest(sibling)
    actual = installed.version
    if (installed.name !== '@deepseek-ai/dsh-root') versions.push('Expected a DSH source checkout at ../dsh')
    if (actual !== version) versions.push('Expected DSH ' + version + ', found ' + actual)
  } catch {
    versions.push('Cannot read ../dsh/package.json')
  }
  for (const [name, range] of Object.entries(peers)) {
    if (name.startsWith('@deepseek-ai/dsh-') && !satisfies(version, range)) {
      versions.push(name + ' peer ' + range + ' excludes the CI pin ' + version)
    }
  }
  check('sdk-version', 'CI requires ' + version + ', SDK ' + (actual ?? 'unavailable'), versions)
  const head = headOf(sibling)
  report('sdk-commit', head ? head === commit ? 'pass' : 'fail' : 'warn',
    head === commit ? head : 'Expected ' + commit + ', found ' + (head || 'no verifiable Git metadata'))

  const links = []
  const dependencies = []
  let linked = 0
  let ordinary = 0
  for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const path = join(root, 'node_modules', name)
    if (spec.startsWith('link:')) {
      linked++
      const intended = resolve(root, spec.slice(5))
      const target = canonical(intended)
      if (!target) links.push(name + ' requires ' + spec.slice(5))
      else {
        const installed = canonical(path)
        if (installed !== target) links.push(name + ' resolves to ' + (installed ?? 'nothing') + ', expected ' + target)
        links.push(...checkPackage(name, intended, [name.startsWith('@deepseek-ai/dsh-') ? version : peers[name]]))
      }
    } else {
      ordinary++
      dependencies.push(...checkPackage(name, path, [spec, peers[name]]))
    }
  }
  check('sdk-links', linked + ' declared links, including SDK entry points and types', links)
  check('dependencies', ordinary + ' direct runtime and development packages', dependencies)
  const failed = new Set(checks.filter(check => check.status === 'fail').map(check => check.id))
  const fixes = []
  if (failed.has('node') || failed.has('sqlite')) fixes.push('Use an official Node 24 build with node:sqlite enabled. Required Node range ' + nodeRange)
  if (failed.has('sdk-path') || failed.has('sdk-version') || failed.has('sdk-commit')) {
    fixes.push('Use a separate source workspace. Keep installed DSH applications untouched. Place deepseek-ai/deepseek-harness at ../dsh and check out ' + commit)
    if (configured) fixes.push('Unset DSH_SDK_DIR or point it to that checkout. It only affects smoke and benchmark scripts.')
  }
  if ([...failed].some(id => id.startsWith('sdk-'))) {
    fixes.push('In the matching ../dsh checkout run pnpm install --frozen-lockfile then pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries')
  }
  if (failed.size) {
    fixes.push('In the plugin checkout use ' + pkg.packageManager + ' to run pnpm install --frozen-lockfile then node scripts/doctor.mjs')
  }
  return { ok: failed.size === 0, checks, fixes }
}

function selfTest() {
  const nodeRange = '^24.22.3 || >=26.13.1'
  assert.equal(satisfies('24.22.2', nodeRange), false)
  assert.equal(satisfies('24.22.3', nodeRange), true)
  assert.equal(satisfies('25.10.0', nodeRange), false)
  assert.equal(satisfies('26.13.0', nodeRange), false)
  assert.equal(satisfies('26.13.1', nodeRange), true)
  assert.equal(satisfies('0.4.0-rc.10', '^0.4.0-rc.2'), true)
  assert.equal(satisfies('0.4.0-rc.1', '^0.4.0-rc.2'), false)
  assert.equal(satisfies('0.3.0', '^0.4.0-rc.2'), false)
  assert.equal(satisfies('0.5.0', '^0.4.0-rc.2'), false)
  assert.equal(satisfies('4.3.0', '~4.3.0'), true)
  assert.equal(satisfies('4.4.0', '~4.3.0'), false)
  const commit = 'a'.repeat(40)
  const pins = 'env:\n  DSH_CLI_VERSION: "0.4.0-rc.2"\n  DSH_COMMIT: ' + commit + '\njobs:\n  DSH_CLI_VERSION: 0.0.0'
  assert.deepEqual(readPins(pins), { version: '0.4.0-rc.2', commit })
  assert.throws(() => readPins('env:\n  DSH_CLI_VERSION: unknown'))
  assert.equal(checkPackage('dsh-knowledge', join(root, 'package.json'), []).length, 1)
  const checks = []
  probeSqlite((id, status) => checks.push([id, status]), () => { throw new Error('optional index unavailable') })
  assert.deepEqual(checks, [['sqlite', 'pass'], ['english-index', 'warn']])
  console.log('Doctor self-test passed')
}

function main(args) {
  if (args.length === 1 && args[0] === '--self-test') return selfTest()
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    console.log('Usage  node scripts/doctor.mjs [--json | --self-test | --help]')
    if (args[0] !== '--help' || args.length !== 1) process.exitCode = 2
    return
  }
  let result
  try {
    result = doctor()
  } catch (error) {
    result = { ok: false, checks: [{ id: 'source', status: 'fail', detail: error.message, issues: [] }],
      fixes: ['Run from a complete plugin source checkout with package.json and .github/workflows/ci.yml.'] }
  }
  if (args[0] === '--json') console.log(JSON.stringify(result, null, 2))
  else {
    for (const { id, status, detail, issues } of result.checks) {
      console.log('[' + status.toUpperCase() + '] ' + id + '  ' + detail)
      for (const issue of issues) console.log('  - ' + issue)
    }
    if (result.ok) console.log('Required environment checks passed')
    else result.fixes.forEach((fix, index) => console.log((index + 1) + '. ' + fix))
  }
  if (!result.ok) process.exitCode = 1
}

main(process.argv.slice(2))
