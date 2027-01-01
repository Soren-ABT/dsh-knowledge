import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { readConfiguredTokenizer } from '../knowledge/local-tokenizer-cache.js'
import { estimateContextTokens } from '../knowledge/context-protocol.js'
import { ensureWellFormed } from '../knowledge/text-safety.js'
import { activeDisplayCounter } from './display-scope.js'

type Count = (text: string) => number
let active: { directory: string; count: Count } | undefined

/** Trusted process configuration only. Resolve the same pure JS encoder as
 * Transformers.js. No model initialization, downloads or custom model code. */
export function configuredCounter(): Count | undefined {
  const directory = process.env.DSH_KNOWLEDGE_TOKENIZER_DIR?.trim()
  if (!directory) return undefined
  if (active?.directory === directory) return active.count
  if (!isAbsolute(directory)) throw new Error('DSH_KNOWLEDGE_TOKENIZER_DIR must be an absolute directory')
  const { definition, config } = readConfiguredTokenizer(directory)
  const require = createRequire(import.meta.url)
  const { Tokenizer } = require('@huggingface/tokenizers') as typeof import('@huggingface/tokenizers')
  const tokenizer = new Tokenizer({ ...definition, truncation: null, padding: null }, config)
  const count = (text: string) => tokenizer.encode(ensureWellFormed(text), { add_special_tokens: false }).ids.length
  if (count('') !== 0 || !count('A') || count('A '.repeat(1024)) < 512) {
    throw new Error('Incompatible or truncating knowledge tokenizer')
  }
  active = { directory, count }
  return count
}

export function displayTokens(text: string): number {
  return (activeDisplayCounter() ?? configuredCounter() ?? estimateContextTokens)(text)
}
