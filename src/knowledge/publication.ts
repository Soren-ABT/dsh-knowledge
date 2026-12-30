import { createHash } from 'node:crypto'
import type { KnowledgeDocument } from './types.js'

// Bind all page, OCR and text windows to one publication. Legacy uploads may
// lack a processing revision, and multiple replacements can share a timestamp.
export function documentRevision(doc: KnowledgeDocument): string {
  return sha256(JSON.stringify([doc.id, doc.title, doc.fileName, doc.mimeType, doc.charCount,
    doc.createdAt, doc.updatedAt, doc.rawFilePath,
    doc.processing?.sourceHash, doc.processing?.revision,
    doc.contentHash ?? (doc.rawText === undefined ? null : sha256(doc.rawText))]))
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function samePublication(before: KnowledgeDocument, after: KnowledgeDocument | undefined): boolean {
  return after !== undefined && before.baseId === after.baseId && before.id === after.id
    && before.createdAt === after.createdAt && before.updatedAt === after.updatedAt
    && before.contentHash === after.contentHash
    && before.title === after.title && before.fileName === after.fileName && before.mimeType === after.mimeType
    && before.sourceType === after.sourceType && before.parentDirectoryId === after.parentDirectoryId
    && before.sourcePath === after.sourcePath && before.rawFilePath === after.rawFilePath
    && before.processing?.revision === after.processing?.revision
    && before.processing?.sourceHash === after.processing?.sourceHash
}
