import type { ProcessingGate } from './processing-gate.js'
import { createHash } from 'node:crypto'
import type { ArtifactRepository, ProcessingJobRecord } from './artifacts.js'
import type { KnowledgeConfig } from './types.js'
import type { DocumentProcessingInfo, ParsedDocument, ProcessingOutput, ProcessingProgress, ProcessingWarning } from './processing-types.js'
import { extensionOf, parseDocumentBuffer } from './parse.js'
import { extractPdfWithMineru } from './mineru.js'
import { extractWithMineruLocal, ProcessorError } from './mineru-local.js'
import { parsedTextDocument } from './parsed-document.js'

export interface ProcessedFile {
  readonly text: string
  readonly parsed: ParsedDocument
  readonly processing: DocumentProcessingInfo
}

function extractionOptions(config: KnowledgeConfig) {
  return {
    version: 2, provider: config.documentProcessorProvider,
    host: config.documentProcessorProvider === 'mineru-local' ? config.mineruLocalUrl : config.mineruApiHost,
    tier: config.mineruTier ?? 'basic',
  }
}

export function processorFingerprint(config: KnowledgeConfig): string {
  const configured = config.imageCaptionBaseUrl?.trim()
  const captionHost = config.imageCaptionProvider === 'off' ? config.imageCaptionBaseUrl
    : (configured || (config.imageCaptionProvider === 'ollama' ? 'http://127.0.0.1:11434' : config.embeddingBaseUrl))?.replace(/^([^?#]*?)\/+(?=[?#]|$)/, '$1')
  // Credentials are neither persisted nor used as an artifact identity.
  return hash(JSON.stringify({
    ...extractionOptions(config),
    caption: { pageMapped: config.imageCaptionProvider === 'off' ? undefined : true, provider: config.imageCaptionProvider, model: config.imageCaptionModel, host: captionHost },
  }))
}

function hash(bytes: Uint8Array | string): string { return createHash('sha256').update(bytes).digest('hex') }

export function processorErrorCode(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') return 'canceled'
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(code) ? code : 'processing_failed'
}

class CombinedParseError extends Error {
  readonly code = 'parse_failed'
  constructor(remote: unknown, local: unknown) {
    super(`MinerU extraction failed (${processorErrorCode(remote)}). Built-in local parsing failed (${processorErrorCode(local)}).`)
  }
}

/** Do not copy upstream response bodies/URLs/tokens into persisted diagnostics. */
export function processorErrorMessage(error: unknown): string {
  const code = processorErrorCode(error)
  if (code === 'ocr_incomplete') return 'OCR did not process every required page; no partial text was indexed. Split the PDF or switch to MinerU, then rebuild.'
  if (['ocr_process_crash', 'ocr_timeout', 'ocr_failed'].includes(code)) return `Local OCR failed (${code}); the DSH host remains running. Check the OCR model installation or switch to MinerU, then rebuild.`
  if (code === 'poll_interrupted') return 'MinerU accepted this job but polling or downloading was interrupted. Retry to fetch the same job.'
  if (code === 'job_lost') return 'MinerU lost the accepted job. Check the processor before explicitly reparsing.'
  if (code === 'result_not_saved') return 'MinerU returned a result that could not be saved. Check artifact storage and result size before retrying.'
  if (code === 'submission_unknown') return 'MinerU may already have accepted this job. Check the processor before explicitly reparsing.'
  if (code === 'ocr_busy') return 'Local OCR queue is full; retry the document later.'
  if (code === 'recovery_limit_reached') return 'Automatic document recovery stopped after 3 attempts; check the source and processor settings, then rebuild manually.'
  if (error instanceof CombinedParseError) return error.message
  return `document processor failed (${code}); check processor configuration and service health`
}

export interface ProcessFileInput {
  readonly baseId: string
  readonly documentId: string
  readonly fileName: string
  readonly mimeType?: string
  readonly bytes: Uint8Array
  readonly config: KnowledgeConfig
  readonly artifacts: ArtifactRepository
  readonly signal?: AbortSignal
  /** Host shutdown parks accepted provider work for recovery. */
  readonly shutdown?: AbortSignal
  readonly gate?: ProcessingGate
  /** A local retry stays within one durable processor attempt. */
  readonly retryLocal?: (parse: () => Promise<string>) => Promise<string>
  readonly retryStorage?: <T>(save: () => Promise<T>) => Promise<T>
  readonly onProgress?: (progress: ProcessingProgress) => void
  /** Startup-only recovery, never silently reuse artifacts for explicit reparse. */
  readonly resume?: boolean
  /** A sync retry can reuse the result without consuming a startup recovery attempt. */
  readonly reuseCompleted?: boolean
  readonly published?: DocumentProcessingInfo
  readonly sourceIdentity?: string
  readonly replacementTarget?: string
  /** Only the operator's explicit Reparse action may replace a lost receipt. */
  readonly retrySubmission?: boolean
}

/** All file entry points use this function. Cloud is only contacted when the
 * user explicitly selected the legacy cloud provider (never as local fallback). */
export function processDocumentFile(input: ProcessFileInput): Promise<ProcessedFile> {
  return input.artifacts.withWriter(input.baseId, input.replacementTarget ?? input.documentId, () => processWithWriter(input))
}

async function processWithWriter(input: ProcessFileInput): Promise<ProcessedFile> {
  await input.gate?.wait(input.baseId, input.signal)
  input.signal?.throwIfAborted()
  const { config, bytes, artifacts, baseId, documentId } = input
  const scope = { baseId, gate: input.gate, signal: input.signal }
  const sourceHash = hash(bytes)
  const fingerprint = processorFingerprint(config)
  const pdf = extensionOf(input.fileName) === 'pdf'
  const remote = pdf && ['mineru', 'mineru-local'].includes(config.documentProcessorProvider ?? '')
  const target = remote ? input.replacementTarget : undefined
  const saved = target ? await artifacts.getJob(baseId, target, sourceHash)
    : input.resume || remote ? await artifacts.getJob(baseId, documentId) : undefined
  const checkpoint = (record: ProcessingJobRecord) => target
    ? artifacts.saveJob({ ...record, documentId: target }, sourceHash)
    : artifacts.saveJob(record)
  const submissionFingerprint = hash(JSON.stringify(extractionOptions(config)))
  const prior = !input.retrySubmission && saved?.sourceHash === sourceHash ? saved : undefined
  const save = input.retryStorage ?? (<T>(work: () => Promise<T>) => work())
  const settleSubmission = async (record: ProcessingJobRecord): Promise<void> => {
    const identity = input.sourceIdentity
    const owner = record.submissionOwner
    if (identity && owner) await save(() => artifacts.settleSubmission(baseId, identity, sourceHash, owner))
  }
  if (target && prior?.state === 'completed') {
    const info = prior.artifact
    if (!info || info.sourceHash !== sourceHash || info.optionsFingerprint !== fingerprint || prior.fingerprint !== fingerprint) {
      throw Object.assign(new Error('Restore the original processor settings to reuse the saved replacement.'), { code: 'result_not_saved' })
    }
    // Never expose staged evidence through the original document. Rebind
    // the verified output to the fresh candidate, without another submission.
    const copy = await save(() => artifacts.copyRevision(baseId, target, info, baseId, documentId))
    if (copy.parsed.optionsFingerprint !== fingerprint) throw new Error('Invalid replacement artifact settings')
    await settleSubmission(prior)
    input.signal?.throwIfAborted()
    const processing = { ...copy.processing, reused: true }
    await save(() => artifacts.saveJob({ ...prior, documentId, artifact: processing, updatedAt: Date.now() }))
    return { ...copy, processing }
  }
  const pending = prior?.errorCode === 'result_not_saved' || prior?.errorCode === 'poll_interrupted'
  const accepted = remote && prior?.progress.jobId &&
    (prior.state === 'running' || pending || prior.errorCode === 'recovery_limit_reached') ? prior : undefined
  if (prior && (prior.errorCode === 'job_lost' || prior.errorCode === 'submission_unknown')) {
    throw Object.assign(new Error(processorErrorMessage({ code: prior.errorCode })), { code: prior.errorCode })
  }
  if ((pending && !accepted)
    || (accepted && accepted.fingerprint !== fingerprint && accepted.submissionFingerprint !== submissionFingerprint)) {
    throw Object.assign(new Error('Check the existing MinerU job or restore its original settings before explicitly reparsing.'), { code: 'result_not_saved' })
  }
  // Rebuilt bases can own a complete parsed revision without a provider
  // job. A pending submission above always takes priority over a copy.
  const copy = input.published
  if (!prior && remote && input.reuseCompleted && !input.retrySubmission && !target
    && copy?.sourceHash === sourceHash && copy.optionsFingerprint === fingerprint) {
    const parsed = await artifacts.load(baseId, documentId, copy)
    if (parsed.sourceHash === sourceHash && parsed.optionsFingerprint === fingerprint) {
      return { text: parsed.text, parsed, processing: { ...copy, reused: true } }
    }
  }
  const reusable = input.resume || (remote && input.reuseCompleted && prior?.state === 'completed')
  const matching = accepted ?? (reusable && prior?.fingerprint === fingerprint ? prior : undefined)
  if (matching?.state === 'completed' && matching.artifact !== undefined) {
    const parsed = await artifacts.load(baseId, documentId, matching.artifact).catch(() => undefined)
    if (parsed?.sourceHash === sourceHash && parsed.optionsFingerprint === fingerprint &&
      matching.artifact.sourceHash === sourceHash && matching.artifact.optionsFingerprint === fingerprint) {
      await settleSubmission(matching)
      return { text: parsed.text, parsed, processing: { ...matching.artifact, reused: true } }
    }
  }
  if (input.resume && matching !== undefined && (matching.startupAttempts ?? 0) >= 3) {
    await checkpoint({ ...matching, state: 'failed', errorCode: 'recovery_limit_reached', progress: { ...matching.progress, stage: 'failed' }, updatedAt: Date.now() })
    throw Object.assign(new Error('automatic document recovery limit reached; rebuild manually'), { code: 'recovery_limit_reached' })
  }
  const resumeJobId = matching?.state !== 'completed' ? matching?.progress.jobId : undefined
  let job: ProcessingJobRecord = {
    version: 1, baseId, documentId, sourceHash, fingerprint, submissionFingerprint, state: 'running',
    // Carry the owner through polling. Older jobs without an owner
    // acquire one when a known provider job is resumed.
    submissionOwner: resumeJobId && input.sourceIdentity
      ? matching?.submissionOwner ?? await artifacts.reserveSubmission(baseId, input.sourceIdentity, sourceHash, true) : undefined,
    progress: { stage: 'checking', ...(resumeJobId === undefined ? {} : { jobId: resumeJobId }) }, updatedAt: Date.now(),
    startupAttempts: input.resume ? (matching?.startupAttempts ?? 0) + 1 : 0,
  }
  await checkpoint(job)
  let progressWrite: Promise<void> = Promise.resolve()
  const progress = (value: ProcessingProgress): void => {
    const retainedId = value.jobId ?? job.progress.jobId
    job = { ...job, ...(retainedId ? { errorCode: undefined } : {}), progress: { ...value, ...(retainedId !== undefined ? { jobId: retainedId } : {}) }, updatedAt: Date.now() }
    // Keep the external id even after download/normalization stage events.
    const snapshot = job
    progressWrite = progressWrite.then(() => checkpoint(snapshot))
    void progressWrite.catch(() => {})
    input.onProgress?.(value)
  }
  // A process can die after the provider accepts a POST and before its
  // reply is checkpointed. Refuse automatic resubmission throughout that gap.
  const beforeSubmit = async (): Promise<void> => {
    await progressWrite
    job = { ...job, errorCode: 'submission_unknown', updatedAt: Date.now() }
    try {
      if (input.sourceIdentity) {
        const submissionOwner = await artifacts.reserveSubmission(baseId, input.sourceIdentity, sourceHash, input.retrySubmission === true)
        job = { ...job, submissionOwner }
      }
      await checkpoint(job)
    } catch {
      throw Object.assign(new Error('Could not confirm a unique MinerU submission. Check the processor before explicit reparse.'), { code: 'submission_unknown' })
    }
    await input.gate?.wait(baseId, input.signal)
    input.signal?.throwIfAborted()
  }
  const warnings: ProcessingWarning[] = []
  let receivedResult = false
  try {
    let output: ProcessingOutput | undefined
    let remoteFailure: unknown
    await input.gate?.wait(baseId, input.signal)
    if (pdf && config.documentProcessorProvider === 'mineru-local') {
      try {
        output = await extractWithMineruLocal(bytes, input.fileName, {
          apiUrl: config.mineruLocalUrl ?? 'http://127.0.0.1:8000',
          apiKey: config.mineruLocalApiKey,
          tier: config.mineruTier ?? 'basic',
          timeoutMs: config.documentProcessingTimeoutMs ?? 1_800_000,
        }, {
          ...scope, shutdown: input.shutdown, onProgress: progress, beforeSubmit,
          ...(resumeJobId !== undefined ? { resumeJobId } : {}),
        })
      } catch (error) {
        input.signal?.throwIfAborted()
        if (['job_lost', 'submission_unknown'].includes(processorErrorCode(error))) throw error
        // A failed GET says nothing about an accepted job's outcome. Keep
        // both its ID and the source receipt until the provider settles it.
        const terminal = error instanceof ProcessorError && ['canceled', 'processing_failed'].includes(error.code)
        if (job.progress.jobId && !terminal) {
          const code = 'poll_interrupted'
          throw Object.assign(new Error(processorErrorMessage({ code }), { cause: error }), { code })
        }
        remoteFailure = error
      }
    } else if (pdf && config.documentProcessorProvider === 'mineru') {
      if (config.mineruApiKey.trim() === '') {
        remoteFailure = Object.assign(new Error('MinerU cloud requires a key'), { code: 'configuration_missing' })
      } else {
        try {
          progress({ stage: 'parsing' })
          await beforeSubmit()
          const text = await extractPdfWithMineru(bytes, input.fileName, { apiHost: config.mineruApiHost, apiKey: config.mineruApiKey }, scope)
          output = parsedTextDocument(text, bytes, 'mineru', fingerprint)
        } catch (error) {
          input.signal?.throwIfAborted()
          if (processorErrorCode(error) === 'submission_unknown') throw error
          remoteFailure = error
        }
      }
    }
    receivedResult = output !== undefined
    if (output === undefined) {
      if (remoteFailure !== undefined) await settleSubmission(job)
      if (remoteFailure !== undefined) warnings.push({ code: 'processor_fallback', message: `${processorErrorMessage(remoteFailure)}; used built-in local parsing` })
      progress({ stage: 'parsing' })
      try {
        const parse = (signal?: AbortSignal) => parseDocumentBuffer(bytes, input.fileName, input.mimeType, signal)
        const local = () => input.gate === undefined ? parse(input.signal) : input.gate.parse(baseId, input.signal, parse)
        const text = input.retryLocal ? await input.retryLocal(local) : await local()
        input.signal?.throwIfAborted()
        output = parsedTextDocument(text, bytes, 'builtin', fingerprint, warnings)
      } catch (error) {
        input.signal?.throwIfAborted()
        if (remoteFailure !== undefined) throw new CombinedParseError(remoteFailure, error)
        throw error
      }
    }
    await input.gate?.wait(baseId, input.signal)
    if (!output.document.text.trim()) throw Object.assign(new Error('parsed document is empty'), { code: 'empty_result' })
    // Captioning remains opt-in, but now runs identically on import and reparse.
    if (pdf && config.imageCaptionProvider !== 'off') {
      try {
        const { captionPdfImages } = await import('./caption.js')
        input.signal?.throwIfAborted()
        const { descriptions, failures, attempted } = await captionPdfImages(bytes, {
          provider: config.imageCaptionProvider, model: config.imageCaptionModel,
          baseUrl: config.imageCaptionBaseUrl, apiKey: config.imageCaptionApiKey,
          embeddingBaseUrl: config.embeddingBaseUrl,
        }, scope)
        input.signal?.throwIfAborted()
        if (failures) {
          output = { ...output, document: { ...output.document, warnings: [...output.document.warnings,
            { code: 'caption_failed', message: `Image descriptions unavailable for ${failures} of ${attempted} figures.` }] } }
        }
        if (descriptions.length) {
          const blocks = [...output.document.blocks]
          let text = output.document.text
          for (const caption of descriptions) {
            const textStart = text.length + 2
            text += '\n\n' + caption.text
            blocks.push({ id: 'generated-caption:' + blocks.length, index: blocks.length, type: 'caption',
              ...caption, textStart, textEnd: text.length })
          }
          output = { ...output, document: { ...output.document, text, blocks,
            warnings: [...output.document.warnings, { code: 'generated_caption', message: 'Image descriptions are model-generated, not verbatim source text.' }],
          } }
        }
      } catch {
        input.signal?.throwIfAborted()
        output = { ...output, document: { ...output.document, warnings: [...output.document.warnings,
          { code: 'caption_failed', message: 'Image descriptions unavailable. Check PDF extraction and caption settings.' }] } }
      }
    }
    input.signal?.throwIfAborted()
    output = { ...output, document: { ...output.document, optionsFingerprint: fingerprint } }
    progress({ stage: 'normalizing' })
    await progressWrite
    await input.gate?.wait(baseId, input.signal)
    const result = output
    // A failed replacement discards its candidate ID. Finish the receipt
    // beside the published target first so a retry can recover the result.
    const artifact = await save(() => artifacts.save(baseId, target ?? documentId, result))
    const completed: ProcessingJobRecord = { ...job, state: 'completed', errorCode: undefined,
      artifact, progress: { stage: 'completed' }, updatedAt: Date.now() }
    await save(() => checkpoint(completed))
    job = completed
    await settleSubmission(completed)
    input.signal?.throwIfAborted()
    const processing = target ? await save(() => artifacts.save(baseId, documentId, result)) : artifact
    if (target) await save(() => artifacts.saveJob({ ...completed, artifact: processing }))
    return { text: output.document.text, parsed: output.document, processing }
  } catch (error) {
    await progressWrite.catch(() => {})
    if (job.state === 'completed') throw error
    const canceled = input.signal?.aborted === true
    if (canceled && input.shutdown?.aborted && (job.progress.jobId || job.errorCode === 'submission_unknown')) {
      // Keep the known job (or unknown submission barrier) even if the last
      // progress write raced teardown. Only an operator can authorize a retry.
      await checkpoint({ ...job, state: 'running', progress: { ...job.progress, stage: 'parsing' }, updatedAt: Date.now() })
      throw error
    }
    if (receivedResult) {
      // A known local ID can be polled again. Cloud results have no
      // recoverable ID, so an operator must authorize a fresh submission.
      await checkpoint({ ...job, state: 'failed', errorCode: 'result_not_saved',
        progress: { ...job.progress, stage: 'failed' }, updatedAt: Date.now() }).catch(() => {})
      throw Object.assign(new Error(processorErrorMessage({ code: 'result_not_saved' }), { cause: error }), { code: 'result_not_saved' })
    }
    await checkpoint({ ...job, state: canceled ? 'canceled' : 'failed', errorCode: canceled && job.errorCode ? job.errorCode : processorErrorCode(error), progress: { ...job.progress, stage: canceled ? 'canceled' : 'failed' }, updatedAt: Date.now() }).catch(() => {})
    throw error
  }
}
