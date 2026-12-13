/** Numeric controls and runtime resolution use the same inclusive limits.
 * Persisted overrides are validated separately for backward compatibility. */
export const settingLimits = {
  chunkSize: { min: 64, max: 100_000 },
  topK: { min: 1, max: 50 },
  embeddingBatchSize: { min: 1, max: 512 },
  siblingChunks: { min: 0, max: 3 },
  chunkTokenLimit: { min: 0, max: 1_000_000 },
  importConcurrency: { min: 1, max: 8 },
  urlRefreshHours: { min: 0, max: 8760 },
  autoRetrieveWeight: { min: 0, max: 5 },
  similarityThreshold: { min: 0, max: 1 },
  mmrDiversity: { min: 0, max: 1 },
  rrfVectorWeight: { min: 0.1, max: 5 },
  semanticChunkThreshold: { min: 0, max: 1 },
  rerankCandidates: { min: 0, max: Number.MAX_SAFE_INTEGER },
  localRerankTimeoutMs: { min: 10_000, max: 300_000 },
  documentProcessingTimeoutMs: { min: 10_000, max: 7_200_000 },
}

export type NumericSetting = keyof typeof settingLimits | 'chunkOverlap'

export function overlapLimits(chunkSize: number) {
  return { min: 0, max: chunkSize - 1 }
}

const fractional = new Set<NumericSetting>(['similarityThreshold', 'mmrDiversity', 'rrfVectorWeight', 'semanticChunkThreshold'])

export function limitSetting(key: NumericSetting, value: number | undefined, fallback: number, chunkSize = 1): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const { min, max } = key === 'chunkOverlap' ? overlapLimits(chunkSize) : settingLimits[key]
  return Math.max(min, Math.min(max, fractional.has(key) ? value : Math.trunc(value)))
}
