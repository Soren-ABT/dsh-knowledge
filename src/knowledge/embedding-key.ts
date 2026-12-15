import { DEFAULT_LOCAL_MODEL } from './embed.js'
import type { KnowledgeConfig } from './types.js'

/** Only compare vectors tagged with the same embedding source. Mirror
 * the default selected by embedTexts for a blank local model field. */
export function embeddingKey(config: KnowledgeConfig): string | undefined {
  if (config.embeddingProvider === 'none') return undefined
  const model = config.embeddingModel.trim() || (config.embeddingProvider === 'local' ? DEFAULT_LOCAL_MODEL : '')
  return model ? `${config.embeddingProvider}:${model}` : undefined
}
