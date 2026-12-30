import { copyModelGroups, info, stamp, type ModelGroup } from './model-migration-stage.js'
import { mkdir, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

const registry = '.dsh-rerank-models.json'
const sidecar = /^(?:(?:tokenizer(?:_config)?|config|generation_config|special_tokens_map|added_tokens|preprocessor_config|vocab|sentence_bert_config|modules|chat_template|\.dsh-(?:rerank|embedding)-ready)\.json|vocab\.txt|merges\.txt|(?:sentencepiece(?:\.bpe)?|spiece|tokenizer)\.model|chat_template\.jinja)$/
const weights = /^[\w.-]+\.onnx(?:_data(?:_\d+)?|\.data)?$/
const ocrFile = /^ppocrv\d+_[\w.-]+\.(?:txt|onnx)$/

function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function modelFiles(source: string, ocr: boolean): Promise<string[]> {
  const entries = await readdir(source, { withFileTypes: true })
  const names = entries.filter(e => e.isFile()).map(e => e.name)
  if (ocr) return names.filter(name => ocrFile.test(name))
  const direct = names.filter(name => weights.test(name))
  const nested = entries.some(e => e.isDirectory() && e.name === 'onnx')
    ? (await readdir(join(source, 'onnx'), { withFileTypes: true }))
        .filter(e => e.isFile() && weights.test(e.name)).map(e => join('onnx', e.name))
    : []
  // Support the original flat model.onnx layout and namespaced transformers
  // caches. Never move a directory simply because it is below the cache root.
  if (!names.includes('model.onnx') && !(names.includes('config.json') && [...direct, ...nested].some(name => name.endsWith('.onnx')))) return []
  return [...names.filter(name => sidecar.test(name)), ...direct, ...nested]
}

/** Copy only recognized artifacts, switch the durable pointer, then remove
 * unchanged originals one file at a time. A crash can leave two good copies. */
export async function migrateModelFiles(from: string, to: string, commit: () => Promise<void>, warn: (message: string) => void): Promise<number> {
  for (const path of [from, to]) {
    if (dirname(path) === path || relative(homedir(), path) === '') throw new Error('Choose a dedicated model cache directory')
    const dir = await info(path)
    if (dir && !dir.isDirectory()) throw new Error('Cache roots must be real directories')
  }
  const firstCreated = await mkdir(to, { recursive: true })
  if (!await info(from)) { await commit(); return 0 }
  const [root, target] = await Promise.all([realpath(from), realpath(to)])
  if (!relative(root, target)) { await commit(); return 0 }

  const groups: ModelGroup[] = []
  async function visit(model: string, depth: number) {
    const path = join(root, model)
    if (contains(root, target) && contains(target, path)) return
    const entries = await modelFiles(path, model === 'ocr')
    if (entries.length) {
      const dest = join(target, model)
      if (contains(dest, root) || contains(path, target)) throw new Error('Model destination overlaps its source: ' + model)
      const files = []
      for (const name of entries.sort()) {
        const source = join(path, name)
        files.push({ source, relative: name, signature: await stamp(source) })
      }
      groups.push({ name: model, directory: true, files })
    } else if (depth === 1) {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) await visit(join(model, entry.name), 2)
      }
    }
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) await visit(entry.name, 1)
    if (entry.name === registry) {
      const source = join(root, registry)
      groups.push({ name: registry, directory: false, files: [{ source, relative: '', signature: await stamp(source) }] })
    }
  }
  groups.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const durable = await copyModelGroups(root, target, groups, commit, firstCreated ? await realpath(dirname(firstCreated)) : target)
  if (!durable) {
    warn('Active model cache moved. The destination cannot confirm durable directory writes, so the original files were retained.')
    return groups.filter(group => group.directory).length
  }
  const parents = new Set<string>()
  const files = groups.flatMap(group => group.files)
  for (const { source, signature } of files) {
    try {
      if (await realpath(source) !== source || await stamp(source) !== signature) throw new Error('changed')
      await unlink(source)
      for (let dir = dirname(source); dir !== root; dir = dirname(dir)) parents.add(dir)
    } catch { warn(`Retained source file after model migration: ${source}`) }
  }
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) await rmdir(dir).catch(() => {})
  return groups.filter(group => group.directory).length
}
