/** Metadata only. Registrations survive restarts but never initiate downloads.
 * Keep the v1 reranker field so users can reuse existing caches as-is. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { validateHuggingFaceRepoId } from './hf-repo.js'
import type { LocalEmbedPooling } from './embed-protocol.js'

export type LocalModelKind = 'embedding' | 'reranking' | 'tokenizer'

export interface LocalModelDescriptor {
  readonly id: string
  readonly name: string
  readonly kind: LocalModelKind
  readonly subtitle: string
  readonly support?: 'official' | 'experimental'
  readonly dimensions?: number
  readonly maxTokens?: number
  readonly recommendedBatchSize?: number
  readonly pooling?: LocalEmbedPooling
}

export class InvalidLocalModelError extends Error {}

export const LOCAL_MODELS: readonly LocalModelDescriptor[] = [
  { id: 'onnx-community/Qwen3-Embedding-0.6B-ONNX', name: 'Qwen3 Embedding 0.6B', kind: 'embedding', subtitle: '1024 维 · 中文强 · last-token 池化', dimensions: 1024, maxTokens: 32768 },
  { id: 'Xenova/bge-small-zh-v1.5', name: 'BGE Small zh v1.5', kind: 'embedding', subtitle: '512 维 · 中文检索 · CLS 池化', dimensions: 512, maxTokens: 512 },
  { id: 'Xenova/bge-small-en-v1.5', name: 'BGE Small en v1.5', kind: 'embedding', subtitle: '384 维 · 英文检索 · CLS 池化', dimensions: 384, maxTokens: 512 },
  { id: 'Xenova/gte-small', name: 'GTE Small', kind: 'embedding', subtitle: '384 维 · 英文检索 · mean 池化', dimensions: 384, maxTokens: 512 },
  { id: 'Xenova/multilingual-e5-small', name: 'Multilingual E5 Small', kind: 'embedding', subtitle: '384 维 · 多语言 · mean 池化', dimensions: 384, maxTokens: 512 },
  {
    id: 'Xenova/bge-reranker-base', name: 'BGE Reranker Base', kind: 'reranking', support: 'official',
    subtitle: '本地重排 · 单 logit 跨编码器 · sigmoid · 双语（约 280MB）', maxTokens: 512, recommendedBatchSize: 16,
  },
]

const registryName = '.dsh-rerank-models.json'
const sections = { reranking: 'rerankers', embedding: 'embeddings', tokenizer: 'tokenizers' } as const
type Section = typeof sections[LocalModelKind]
type Registry = { schemaVersion: 1 } & Record<Section, Array<{ id: string; addedAt: number }>>
const emptyRegistry = (): Registry => ({ schemaVersion: 1, rerankers: [], embeddings: [], tokenizers: [] })
const kinds = Object.keys(sections) as LocalModelKind[]
let writes = Promise.resolve()

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.tmp-' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function modelEntries(registry: Registry): LocalModelDescriptor[] {
  const models = [...LOCAL_MODELS]
  for (const kind of kinds) {
    for (const { id } of registry[sections[kind]]) {
      models.push({
        id, name: basename(id), kind, support: 'experimental',
        subtitle: kind === 'tokenizer' ? 'JSON · Tokenizers.js'
          : kind === 'embedding' ? 'ONNX · q8 · feature-extraction' : 'ONNX · q8 · cross-encoder',
        ...(kind === 'reranking' ? { maxTokens: 512, recommendedBatchSize: 16 } : {}),
      })
    }
  }
  return models
}

/** Build the collision index once per read or merge. The settings poller
 * must not reconstruct every descriptor for each registered repository. */
function registrar(registry: Registry) {
  type Weight = { id: string; kind: LocalModelKind }
  const identifiers = new Map<string, Weight>()
  const owners = new Map<string, Weight>()
  const tokenizers = new Set<string>()
  const remember = (model: Weight) => {
    if (model.kind === 'tokenizer') { tokenizers.add(model.id); return }
    const key = model.id.toLowerCase()
    identifiers.set(key, model)
    if (key.includes('/')) owners.set(key.split('/')[0], model)
  }
  for (const model of modelEntries(registry)) remember(model)

  return (id: string, kind: LocalModelKind, addedAt: number) => {
    if (kind === 'tokenizer') {
      if (tokenizers.has(id)) return
    } else {
      // A single-component legacy model cannot also act as an owner.
      const key = id.toLowerCase()
      const owner = key.split('/')[0]
      if (owner === 'ocr') throw new InvalidLocalModelError('This name is reserved for the local OCR cache')
      const other = identifiers.get(key) ?? identifiers.get(owner) ?? owners.get(key)
      if (other?.id === id && other.kind === kind) return
      if (other) throw new InvalidLocalModelError('Model cache conflicts with ' + other.kind + ' ' + other.id)
    }
    registry[sections[kind]].push({ id, addedAt })
    remember({ id, kind })
  }
}

async function readRegistry(root: string, write = false): Promise<Registry> {
  const result = emptyRegistry()
  let stored: Partial<Registry>
  try {
    stored = JSON.parse(await readFile(join(root, registryName), 'utf8'))
    if (stored?.schemaVersion !== 1 || !Array.isArray(stored.rerankers)
      || kinds.some(kind => stored[sections[kind]] !== undefined && !Array.isArray(stored[sections[kind]]))) {
      throw new Error('Unsupported local model registry')
    }
  } catch (error) {
    // A corrupt or newer file must not disable built-in models or be overwritten.
    if (write && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return result
  }
  const register = registrar(result)
  for (const kind of kinds) {
    for (const entry of stored[sections[kind]] ?? []) {
      if (!entry || !Number.isFinite(entry.addedAt)) continue
      try {
        const id = validateHuggingFaceRepoId(entry.id)
        if (id !== entry.id || (kind === 'embedding' && !id.includes('/'))) continue
        register(id, kind, entry.addedAt)
      } catch { /* Never treat an invalid registry value as a path. */ }
    }
  }
  return result
}

export async function descriptors(root: string): Promise<LocalModelDescriptor[]> {
  return modelEntries(await readRegistry(root))
}

export async function findModel(root: string, id: string, kind?: LocalModelKind): Promise<LocalModelDescriptor> {
  // Existing callers without a kind manage weights. Tokenizers always require
  // an explicit kind, even when there are no weights with the same ID.
  const model = (await descriptors(root)).find(item => item.id === id
    && (kind === undefined ? item.kind !== 'tokenizer' : item.kind === kind))
  if (!model) throw new InvalidLocalModelError('Unknown local model or task. Check the repository ID and model type.')
  return model
}

function writeRegistry(root: string, update: (registry: Registry) => void): Promise<void> {
  const run = writes.then(async () => {
    const registry = await readRegistry(root, true)
    update(registry)
    await writeJsonAtomic(join(root, registryName), registry)
  })
  writes = run.catch(() => {})
  return run
}

export async function registerModel(root: string, id: string, kind: LocalModelKind): Promise<string> {
  if (!kinds.includes(kind)) throw new InvalidLocalModelError('Unknown local model task')
  let normalized: string
  try { normalized = validateHuggingFaceRepoId(id) } catch { throw new InvalidLocalModelError('Invalid Hugging Face repository ID') }
  if (kind !== 'tokenizer' && !normalized.includes('/')) {
    throw new InvalidLocalModelError('For ONNX models enter owner/model, without a URL or folder path')
  }
  await writeRegistry(root, registry => registrar(registry)(normalized, kind, Date.now()))
  return normalized
}

export function unregisterModel(root: string, id: string, kind: LocalModelKind): Promise<void> {
  return writeRegistry(root, registry => {
    const field = sections[kind]
    registry[field] = registry[field].filter(entry => entry.id !== id)
  })
}

/** Merge metadata rather than replacing registrations already at the target. */
export async function mergeModelRegistrations(from: string, target: string): Promise<void> {
  const source = await readRegistry(from, true)
  if (!kinds.some(kind => source[sections[kind]].length)) return
  await writeRegistry(target, registry => {
    const register = registrar(registry)
    for (const kind of kinds) {
      for (const { id, addedAt } of source[sections[kind]]) register(id, kind, addedAt)
    }
  })
}
