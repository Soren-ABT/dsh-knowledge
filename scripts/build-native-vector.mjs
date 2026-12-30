// Optional local build. No network, package lifecycle hooks or prebuilt binaries.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const windows = process.platform === 'win32'
if (process.arch !== 'x64' || (!windows && process.platform !== 'linux')
  || process.versions.electron || (windows && basename(process.execPath).toLowerCase() !== 'node.exe')) {
  throw new Error('Native vectors require x64 Node.js on Windows or Linux. Exact JS scanning remains available.')
}
const source = fileURLToPath(new URL('../native/vector.rs', import.meta.url))
const directory = fileURLToPath(new URL('../lib/knowledge/', import.meta.url))
mkdirSync(directory, { recursive: true })
const temp = mkdtempSync(join(directory, '.vector-build-'))
const binary = join(temp, 'vector-native.node')
try {
  execFileSync('rustc', [source, '--edition', '2021', '--crate-name', 'dsh_knowledge_vector',
    '--crate-type', 'cdylib', '-C', 'opt-level=3', '-C', 'panic=abort', '-C', 'strip=symbols',
    ...(windows ? ['--target', 'x86_64-pc-windows-msvc', '-C', 'linker=rust-lld',
      '-C', 'link-arg=/NODEFAULTLIB', '-C', 'link-arg=/NOENTRY', '-C', 'link-arg=/Brepro'] : []),
    '-o', binary], { stdio: 'inherit' })
  // Run in a child so a failed build cannot replace a working installation
  // and the DLL is unlocked before Windows performs the rename.
  execFileSync(process.execPath, ['--input-type=commonjs', '-e', [
    "const assert = require('node:assert/strict')",
    'const score = require(process.argv[1])',
    "assert.equal(typeof score, 'function', 'AVX is required')",
    'assert.equal(score.maxPages, 64)',
    'const m = Float32Array.from({ length: 32 }, (_, i) => i)',
    'const query = new Float32Array([2, -3])',
    'const output = new Float64Array(16)',
    'assert.equal(score(m, query, output), output)',
    'for (let i = 0; i < 16; i++) assert.equal(output[i], -48 - i)',
    'assert.equal(score(m, output, query), undefined)',
    'assert.equal(score(m, query, output.subarray(1)), undefined)',
    'assert.equal(score(m, query, new Float64Array(m.buffer)), undefined)',
    'assert.equal(score(new Float32Array(new SharedArrayBuffer(m.byteLength)), query, output), undefined)',
    'const both = new Float64Array(32)',
    'assert.equal(score(m, query, both, m), both)',
    'assert.deepEqual(both, Float64Array.from([...output, ...output]))',
    'both.fill(42)',
    'assert.equal(score(m, query, both, new Float32Array(both.buffer, 0, 32)), undefined)',
    'assert.equal(score(m, new Float32Array(both.buffer, 0, 2), both, m), undefined)',
    'assert.equal(score(m, query, both, new Float32Array(new SharedArrayBuffer(m.byteLength))), undefined)',
    'assert.equal(score(m, query, both, m.subarray(1)), undefined)',
    'assert.equal(score(m, query, new Float64Array(16 * 65), ...Array(64).fill(m)), undefined)',
    'assert.ok(both.every(x => x === 42))',
    'if (score.screen) {',
    '  const packed = new Float32Array(64)',
    '  const words = new Uint16Array(packed.buffer)',
    '  const raw = new Uint32Array(m.buffer)',
    '  raw.forEach((x, i) => { words[i] = x >>> 16; words[i + raw.length] = x })',
    '  const exact = new Float64Array(16)',
    '  assert.equal(score.screen(packed, query, exact, 0, 1), exact)',
    '  assert.deepEqual(exact, output)',
    '  assert.equal(score.screen(m, query, output, 0, 1), undefined)',
    '  assert.equal(score.screen(packed, query, output, {}, 1), undefined)',
    '  assert.equal(score.screen(packed, query, new Float64Array(packed.buffer, 128, 16), 0, 1), undefined)',
    '  assert.equal(score.screen(packed, query, both, 0, 1, packed.subarray(1)), undefined)',
    '  assert.ok(both.every(x => x === 42))',
    // Exercise a real positive cutoff. The first tile can be discarded
    // entirely. A single boundary row must force exact reconstruction of
    // the low bits for all 16 rows, even those far below the cutoff.
    '  const unit = new Float32Array([1, 0])',
    '  const norms = new Float64Array(packed.buffer, 128, 16)',
    '  m.fill(0.1234567, 0, 16); m.fill(1, 16)',
    '  function pack() {',
    '    raw.forEach((x, i) => { words[i] = x >>> 16; words[i + raw.length] = x })',
    '    norms.forEach((_, i) => { norms[i] = Math.sqrt(m[i] * m[i] + m[16 + i] * m[16 + i]) })',
    '  }',
    '  pack(); exact.fill(1)',
    '  assert.equal(score.screen(packed, unit, exact, 0.5, 1), exact)',
    '  assert.ok(exact.every(x => x === 0))',
    '  m[15] = 0.577351; pack()',
    '  assert.equal(score.screen(packed, unit, exact, 0.5, 1), exact)',
    '  assert.deepEqual(exact, Float64Array.from(m.subarray(0, 16)))',
    '}',
    'm.buffer.transfer(0)',
    'assert.equal(score(m, query, output), undefined)',
  ].join('\n'), binary], { stdio: 'inherit' })
  renameSync(binary, join(directory, 'vector-native.node'))
  console.log('Built lib/knowledge/vector-native.node. Set DSH_KNOWLEDGE_NATIVE_VECTOR=1 before starting Node.js.')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
