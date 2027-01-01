/** One bounded preview or compatibility probe. The parent supplies only
 * bytes from the two JSON files, never executable model code or a URL.
 * Plain ESM lets Node load the same worker in src/ and the built package. */
import { parentPort, workerData } from 'node:worker_threads'
import { Tokenizer } from '@huggingface/tokenizers'

function decode(bytes, name) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Do not echo potentially large or sensitive response bodies. */ }
  throw new Error(`Invalid Hugging Face ${name}, expected a JSON object`)
}

function run({ definition, config, text }) {
  const data = decode(definition, 'tokenizer.json')
  const options = decode(config, 'tokenizer_config.json')
  // Token budgets must count the whole input and exclude wrapper tokens,
  // just like the configured counter used by the knowledge tool.
  const tokenizer = new Tokenizer({ ...data, truncation: null, padding: null }, options)
  const encode = input => tokenizer.encode(input, { add_special_tokens: false })
  if (text === undefined) {
    if (encode('').ids.length || !encode('A').ids.length || encode('A '.repeat(1024)).ids.length < 512) {
      throw new Error('Incompatible or truncating knowledge tokenizer')
    }
    text = 'Knowledge 知识库'
  }
  const { ids, tokens } = encode(text)
  if (!Array.isArray(ids) || !Array.isArray(tokens) || ids.length !== tokens.length
    || ids.some(id => !Number.isSafeInteger(id) || id < 0)
    || tokens.some(token => typeof token !== 'string')) throw new Error('Invalid tokenizer output')
  const limit = 128
  const preview = tokens.slice(0, limit)
  if (preview.reduce((n, token) => n + token.length, 0) > 64 * 1024) throw new Error('Tokenizer preview is too large')
  return { count: ids.length, ids: ids.slice(0, limit), tokens: preview, truncated: ids.length > limit }
}

try {
  parentPort.postMessage({ ok: true, result: run(workerData) })
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message ?? error).slice(0, 300) })
}
