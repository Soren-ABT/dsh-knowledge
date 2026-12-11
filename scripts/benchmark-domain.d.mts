import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { knowledgeDomainSpec } from '../src/knowledge/domain.js'

export function fakeDomain(): Domain<typeof knowledgeDomainSpec>
