import { describe, expect, it } from 'vitest'
import { embeddingChip } from '../src/ui/client/embedding-coverage.js'

describe('embedding coverage stat chip', () => {
  it('shows a ratio when embeddings are configured and coverage is partial', () => {
    const chip = embeddingChip({ embedded: true, embeddableDocCount: 40, embeddedDocCount: 12 }, true)
    expect(chip).toEqual({ value: '12/40', labelKey: 'embedded', titleKey: 'statsEmbeddingCoverageTitle' })
  })

  it('shows a check only when every embeddable document is embedded', () => {
    const chip = embeddingChip({ embedded: true, embeddableDocCount: 40, embeddedDocCount: 40 }, true)
    expect(chip).toEqual({ value: '✓ 40/40', labelKey: 'embedded', titleKey: 'statsEmbeddingCoverageTitle' })
  })

  it('keeps the not-embedded state when the provider is none even if stale vectors exist', () => {
    const chip = embeddingChip({ embedded: true, embeddableDocCount: 10, embeddedDocCount: 10 }, false)
    expect(chip).toEqual({ value: '—', labelKey: 'notEmbedded' })
  })

  it('falls back to the not-embedded state for an empty configured base', () => {
    const chip = embeddingChip({ embedded: false, embeddableDocCount: 0, embeddedDocCount: 0 }, true)
    expect(chip).toEqual({ value: '—', labelKey: 'notEmbedded' })
  })
})
