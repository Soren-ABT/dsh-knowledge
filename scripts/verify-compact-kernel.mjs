// Recompile and compare the optional embedded SIMD kernel, without installing
// WABT as a runtime dependency. Pass the absolute path of wabt@1.0.37 index.js.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import assert from 'node:assert/strict'

assert(process.argv[2] && isAbsolute(process.argv[2]), 'Usage: node scripts/verify-compact-kernel.mjs <absolute path to wabt index.js>')
const wabt = await createRequire(import.meta.url)(process.argv[2])()
const source = readFileSync(new URL('../native/compact-vector.wat', import.meta.url), 'utf8')
const code = readFileSync(new URL('../src/knowledge/compact-vector.ts', import.meta.url), 'utf8')
const mod = wabt.parseWat('compact-vector.wat', source)
mod.validate()
const bytes = mod.toBinary({ write_debug_names: false }).buffer
assert.ok(WebAssembly.validate(bytes))
assert.equal(Buffer.from(bytes).toString('base64'), code.match(/const SIMD = '([^']+)'/)?.[1])
console.log('Reproduced embedded SIMD kernel, ' + bytes.length + ' bytes.')
