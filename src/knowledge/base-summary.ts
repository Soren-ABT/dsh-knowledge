import { basename } from 'node:path'
import type { BaseConfig, BaseSourceInfo, BaseSummary, DocumentSourceType, KnowledgeBase, KnowledgeDocument } from './types.js'

/** URL for display: no credentials, query string, or fragment. */
export function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

/** Only these user-facing settings may leave the service in a reader summary. */
const readerBaseKeys = [
  'embeddingProvider', 'embeddingModel', 'rerankModel', 'rerankCandidates', 'localEmbeddingDevice',
  'localEmbeddingLanes', 'localEmbeddingCpuInstances', 'localEmbeddingCpuThreads', 'localEmbeddingCpuReserve',
  'localEmbeddingMainGpu', 'localEmbeddingMainGpuMinFreeMiB', 'localRerankTimeoutMs',
  'smartChunk', 'chunkSeparator', 'chunkSize', 'chunkOverlap', 'topK', 'searchMode', 'similarityThreshold',
  'mmrDiversity', 'rrfVectorWeight', 'embeddingBatchSize', 'siblingChunks', 'documentProcessorProvider',
  'mineruTier', 'documentProcessingTimeoutMs', 'structuredChunking', 'semanticChunk', 'semanticChunkThreshold',
  'chunkTokenLimit', 'conflictStrategy', 'importConcurrency', 'urlRefreshHours', 'imageCaptionProvider',
  'imageCaptionModel', 'autoRetrieve', 'autoRetrieveMode', 'acknowledgeFirst', 'injectUsagePrompt',
  'autoRetrieveWeight', 'resumeInterruptedOnStartup', 'autoRepairMaxDocuments', 'shared', 'ownerId',
] as const satisfies readonly (keyof BaseConfig)[]

export function visibleDrive(drive: NonNullable<BaseConfig['sharepoint']>) {
  const { deltaToken: _cursor, continuation: _paging, deltaLink: _link, reconciliation: _epoch, delegated: _binding, ...rest } = drive
  return rest
}

export function redactBaseConfig(config: BaseConfig, reader = true): BaseConfig {
  if (reader) return {
    ...Object.fromEntries(readerBaseKeys.filter(key => config[key] !== undefined).map(key => [key, config[key]])),
    embeddingApiKey: '', rerankApiKey: '', mineruApiKey: '', mineruLocalApiKey: '', imageCaptionApiKey: '', notificationWebhookUrl: '',
  }
  const { sharepoint: drive, smb: mount, ...settings } = config
  let smb: BaseConfig['smb']
  if (mount) {
    const { localRoot: _localRoot, ...rest } = mount
    smb = rest
  }
  const sharepoint = drive && !drive.delegated ? visibleDrive(drive) : undefined
  return {
    ...settings,
    embeddingApiKey: '',
    rerankApiKey: '',
    mineruApiKey: '',
    mineruLocalApiKey: '',
    imageCaptionApiKey: '',
    notificationWebhookUrl: '',
    ...(config.embeddingBaseUrl !== undefined ? { embeddingBaseUrl: displayUrl(config.embeddingBaseUrl) } : {}),
    ...(config.rerankBaseUrl !== undefined ? { rerankBaseUrl: displayUrl(config.rerankBaseUrl) } : {}),
    ...(config.mineruApiHost !== undefined ? { mineruApiHost: displayUrl(config.mineruApiHost) } : {}),
    ...(config.mineruLocalUrl !== undefined ? { mineruLocalUrl: displayUrl(config.mineruLocalUrl) } : {}),
    ...(config.imageCaptionBaseUrl !== undefined ? { imageCaptionBaseUrl: displayUrl(config.imageCaptionBaseUrl) } : {}),
    ovModelDir: '',
    ovPython: '',
    ...(smb !== undefined ? { smb } : {}),
    ...(sharepoint !== undefined ? { sharepoint } : {}),
  }
}

/** Bounded list of a base's top-level sources (directory roots / files / URLs /
 *  text nodes), for the detail header. Nested children are covered by their
 *  root, so only `parentDirectoryId === undefined` items are listed. */
export function summarizeBase(base: KnowledgeBase, documents: KnowledgeDocument[], defaultBaseId: string | undefined, reader = false): BaseSummary {
  const chunkCount = documents.reduce((sum, doc) => sum + doc.chunkCount, 0)
  const charCount = documents.reduce((sum, doc) => sum + doc.charCount, 0)
  const tokenCount = documents.reduce((sum, doc) => sum + (doc.tokenCount ?? 0), 0)
  const storedDocCount = documents.reduce((sum, doc) => sum + (doc.rawFilePath !== undefined ? 1 : 0), 0)
  let sourceInfo = reader && base.config?.sharepoint ? [] : baseSourceLines(base, documents)
  const config = base.config && redactBaseConfig(base.config, reader)
  if (reader) {
    sourceInfo = sourceInfo.map(line => ({ ...line, text: basename(line.text),
      ...(line.sourcePath === undefined ? {} : { sourcePath: undefined, sourceBound: true }) }))
  }
  return {
    id: base.id,
    name: base.name,
    description: base.description,
    ...(base.group !== undefined ? { group: base.group } : {}),
    documentCount: documents.length,
    storedDocCount,
    chunkCount,
    charCount,
    tokenCount,
    ...(config !== undefined ? { config } : {}),
    ...(sourceInfo.length > 0 ? { sourceInfo } : {}),
    ...(defaultBaseId === base.id ? { isDefault: true } : {}),
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
  }
}

function baseSourceLines(base: KnowledgeBase, documents: KnowledgeDocument[]): BaseSourceInfo[] {
  const MAX = 4
  // A graph-backed base is one origin, not a list of its first files: the
  // panel shows the drive target (and sync state) instead of four filenames.
  if (base.config?.sharepoint) {
    return [{
      sourceId: base.id,
      kind: 'sharepoint',
      text: base.config.sharepoint.target,
    }]
  }
  const lines: BaseSourceInfo[] = []
  for (const doc of documents) {
    if (doc.parentDirectoryId !== undefined) continue
    let kind: DocumentSourceType
    let text: string
    if (doc.sourceType === 'directory') {
      kind = 'directory'
      text = doc.sourcePath ?? doc.title
    } else if (doc.sourceType === 'url') {
      kind = 'url'
      text = doc.url === undefined ? doc.title : displayUrl(doc.url)
    } else if (doc.sourceType === 'file') {
      kind = 'file'
      text = doc.sourcePath ?? doc.fileName ?? doc.title
    } else {
      kind = 'text'
      text = 'node'
    }
    lines.push({
      sourceId: doc.id,
      kind,
      text,
      ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
      ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
      ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
    })
    if (lines.length >= MAX) break
  }
  return lines
}
