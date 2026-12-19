import { describe, expect, it } from 'vitest'
import { validPageIndex } from '../src/knowledge/citation-pdf.js'
import { redactBaseConfig } from '../src/knowledge/index.js'
import type { BaseConfig } from '../src/knowledge/types.js'

describe('citation viewer bounds', () => {
  it('accepts only zero-based pages the document has', () => {
    expect(validPageIndex(0, 1)).toBe(true)
    expect(validPageIndex(0, 0)).toBe(false)
    expect(validPageIndex(1, 1)).toBe(false)
    expect(validPageIndex(-1, 3)).toBe(false)
    expect(validPageIndex(1.5, 3)).toBe(false)
  })

  it('redacts webhook and provider secrets from base summaries', () => {
    const config = {
      embeddingApiKey: 'sk-embed',
      rerankApiKey: 'sk-rerank',
      mineruApiKey: 'mineru',
      mineruApiHost: 'https://person:secret@gateway.test/ocr?token=secret',
      rerankBaseUrl: 'malformed-secret',
      embeddingBaseUrl: 'unknown:private-token',
      mineruLocalApiKey: 'mineru-local',
      imageCaptionApiKey: 'caption',
      notificationWebhookUrl: 'https://hooks.example/secret',
      smb: { server: 'fs01', path: 'Dept', localRoot: '/srv/secret' },
      sharepoint: { driveId: 'd', driveType: 'documentLibrary' as const, deltaToken: 'delta' },
    } as unknown as BaseConfig
    const redacted = redactBaseConfig(config)
    expect(redacted.embeddingApiKey).toBe('')
    expect(redacted.rerankApiKey).toBe('')
    expect(redacted.mineruApiKey).toBe('')
    expect(redacted.mineruLocalApiKey).toBe('')
    expect(redacted.imageCaptionApiKey).toBe('')
    expect(redacted.notificationWebhookUrl).toBe('')
    expect(redacted.mineruApiHost).toBeUndefined()
    const adminSummary = redactBaseConfig(config, false)
    expect(adminSummary.mineruApiHost).toBe('https://gateway.test/ocr')
    expect(adminSummary.rerankBaseUrl).toBe('')
    expect(adminSummary.embeddingBaseUrl).toBe('')
    expect(redacted.smb?.localRoot).toBeUndefined()
    expect(redacted.sharepoint?.deltaToken).toBeUndefined()
  })
})
