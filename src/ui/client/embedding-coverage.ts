/**
 * Pure model for the base stats embedding chip: honest document coverage
 * instead of a bare checkmark whenever embeddings are configured.
 * @module dsh-knowledge/client/embedding-coverage
 */

export interface EmbeddingChipStats {
  readonly embedded: boolean
  readonly embeddableDocCount: number
  readonly embeddedDocCount: number
}

export interface EmbeddingChipModel {
  readonly value: string
  readonly labelKey: 'embedded' | 'notEmbedded'
  readonly titleKey?: 'statsEmbeddingCoverageTitle'
}

export function embeddingChip(stats: EmbeddingChipStats, embeddingsEnabled: boolean): EmbeddingChipModel {
  if (embeddingsEnabled && stats.embeddableDocCount > 0) {
    const total = stats.embeddableDocCount
    const done = stats.embeddedDocCount
    return {
      value: done === total ? `✓ ${done}/${total}` : `${done}/${total}`,
      labelKey: 'embedded',
      titleKey: 'statsEmbeddingCoverageTitle',
    }
  }
  const embedded = embeddingsEnabled && stats.embedded
  return { value: embedded ? '✓' : '—', labelKey: embedded ? 'embedded' : 'notEmbedded' }
}
