#!/usr/bin/env node
/** Source-only runtime graph. No output files or third-party modules loaded
 * from the inspected code. Every file is a root, including isolated workers. */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const { default: ts } = await import('typescript').catch(error => {
  if (!['ERR_MODULE_NOT_FOUND', 'EACCES', 'EPERM'].includes(error.code)) throw error
  console.error('TypeScript is unavailable (' + error.code + '). Run node scripts/doctor.mjs to check this workspace.')
  process.exit(1)
})

const root = fileURLToPath(new URL('../', import.meta.url))
const service = 'src/knowledge/index.ts'
const selfImports = new Map([
  ['dsh-knowledge', 'src/index.ts'],
  ['dsh-knowledge/knowledge', service],
  ['dsh-knowledge/tool-knowledge', 'src/tool-knowledge/index.ts'],
  ['dsh-knowledge/client', 'src/ui/client/index.tsx'],
])
const compilerOptions = {
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, allowJs: true,
}

// Inspect emitted JS so inline type specifiers and values used solely as
// types disappear. Also retain side-effect imports and literal lazy imports.
function runtimeImports(fileName, source) {
  const { outputText } = ts.transpileModule(source, { fileName, compilerOptions })
  const syntax = ts.createSourceFile(fileName, outputText, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const imports = new Set()
  function visit(node) {
    let specifier
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0]
    if (specifier && ts.isStringLiteralLike(specifier)) imports.add(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  return [...imports]
}

const projectPath = path => relative(root, path).split(sep).join('/')

function sourceGraph() {
  const graph = new Map()
  const source = join(root, 'src')
  const files = readdirSync(source, { recursive: true }).sort()
  for (const name of files) {
    if (!/\.[cm]?[jt]sx?$/.test(name) || /\.d\.[cm]?ts$/.test(name)) continue
    const path = join(source, name)
    const edges = runtimeImports(path, readFileSync(path, 'utf8')).map(specifier => {
      if (!specifier.startsWith('.')) return selfImports.get(specifier) ?? specifier
      const { resolvedModule } = ts.resolveModuleName(specifier, path, compilerOptions, ts.sys)
      if (!resolvedModule) throw new Error('Unresolved import ' + projectPath(path) + ' -> ' + specifier)
      return projectPath(resolvedModule.resolvedFileName)
    })
    graph.set(projectPath(path), edges)
  }
  return graph
}

function violations(graph) {
  const issues = []
  const seen = new Set()
  const stack = new Map()
  function visit(file) {
    if (stack.has(file)) {
      issues.push(['cycle', [...stack.keys()].slice(stack.get(file)).concat(file)])
      return
    }
    if (seen.has(file) || !graph.has(file)) return
    seen.add(file)
    stack.set(file, stack.size)
    for (const child of graph.get(file)) visit(child)
    stack.delete(file)
  }
  for (const file of graph.keys()) visit(file)

  // Multi-source BFS gives one short witness for each forbidden dependency,
  // including indirect paths through otherwise shareable pure helpers.
  function boundary(rule, starts, forbidden) {
    const paths = new Map()
    for (const file of graph.keys()) if (starts(file)) paths.set(file, [file])
    for (const [file, path] of paths) {
      for (const child of graph.get(file) ?? []) {
        if (paths.has(child)) continue
        const route = path.concat(child)
        paths.set(child, route)
        if (forbidden(child)) issues.push([rule, route])
      }
    }
  }

  // The service composes the knowledge layer. Leaf storage, retrieval and
  // transport modules can refer to its types, never its runtime entry point.
  boundary('service-backlink', file => file.startsWith('src/knowledge/') && file !== service, file => file === service)
  boundary('client-backend', file => file.startsWith('src/ui/client/'), file =>
    file === service || file.startsWith('src/tool-knowledge/') || file.startsWith('node:') || isBuiltin(file)
    || /^@deepseek-ai\/dsh-(?!client-)/.test(file)
    || /^(?:@huggingface\/(?:tokenizers|transformers)|onnxruntime-node|@napi-rs\/canvas|undici)(?:\/|$)/.test(file))
  // Standalone tokenization must stay usable without initializing ONNX.
  boundary('tokenizer-inference', file => file === 'src/knowledge/local-tokenizer-worker.mjs',
    file => /^(?:@huggingface\/transformers|onnxruntime-node)(?:\/|$)/.test(file))
  return issues
}

function selfTest() {
  const imports = runtimeImports('fixture.ts', [
    "import type { A } from './a.js'",
    "import { type B } from './b.js'",
    "export { type C } from './c.js'",
    "import { D } from './d.js'; export type T = D",
    "import './side.js'; export * from './shared.js'",
    "export const read = () => import('node:fs/promises')",
    "const os = require('os')",
  ].join('\n'))
  assert.deepEqual(imports, ['./side.js', './shared.js', 'node:fs/promises', 'os'])
  const client = 'src/ui/client/example.tsx'
  const store = 'src/knowledge/store.ts'
  const helper = 'src/shared/helper.ts'
  const graph = new Map([[client, [helper]], [store, [helper]], [helper, ['react']], [service, [store]]])
  assert.deepEqual(violations(graph), [])
  graph.set(helper, [service, 'node:fs', 'path'])
  const issues = violations(graph)
  assert(issues.some(([rule, route]) => rule === 'cycle' && route[0] === route.at(-1)))
  assert.deepEqual(issues.find(([rule]) => rule === 'service-backlink')[1], [store, helper, service])
  for (const target of ['node:fs', 'path', service]) {
    assert.deepEqual(issues.find(([rule, route]) => rule === 'client-backend' && route.at(-1) === target)[1], [client, helper, target])
  }
  const worker = 'src/knowledge/local-tokenizer-worker.mjs'
  const tokenizer = '@huggingface/tokenizers'
  const inference = '@huggingface/transformers'
  const modelGraph = new Map([[client, [helper]], [worker, [tokenizer]], [helper, [tokenizer]]])
  assert.deepEqual(violations(modelGraph), [['client-backend', [client, helper, tokenizer]]])
  modelGraph.set(worker, [helper])
  modelGraph.set(helper, [inference])
  assert.deepEqual(violations(modelGraph), [
    ['client-backend', [client, helper, inference]], ['tokenizer-inference', [worker, helper, inference]],
  ])
  console.log('Architecture checks self-test passed')
}

if (process.argv.length === 3 && process.argv[2] === '--self-test') {
  selfTest()
} else if (process.argv.length !== 2) {
  console.error('Usage  node scripts/verify-architecture.mjs [--self-test]')
  process.exitCode = 2
} else {
  const graph = sourceGraph()
  const count = [...graph.values()].reduce((total, edges) => total + edges.filter(file => graph.has(file)).length, 0)
  console.log('Checked ' + graph.size + ' source modules and ' + count + ' internal runtime dependencies')
  const issues = violations(graph)
  for (const [rule, route] of issues) console.error('[' + rule + '] ' + route.join(' -> '))
  if (issues.length) process.exitCode = 1
  else console.log('No runtime cycles or layer violations found')
}
