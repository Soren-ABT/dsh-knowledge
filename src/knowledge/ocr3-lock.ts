import { lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ocrError } from './ocr-protocol.js'
import { OcrInstallError } from './ocr3-release.js'

// Sibling inode survives removal of the release. A read transaction has
// to touch a table to take the shared lock. Closing releases it on all exits.
export function lockOcr3Root(root: string, mode: 'read' | 'write'): () => void {
  const path = join(dirname(root), '.' + basename(root) + '.ocr3-lock.sqlite')
  let db: DatabaseSync | undefined
  try {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info && !info.isFile()) throw new Error('Invalid OCR lock')
    db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout=0')
    db.exec(mode === 'write' ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT count(*) FROM sqlite_schema')
    const lock = db
    return () => lock.close()
  } catch {
    db?.close()
    if (mode === 'read') throw ocrError('ocr_busy', 'Cannot acquire the OCR installation for reading.')
    throw new OcrInstallError('install_locked', 'Cannot change this OCR installation. Check for active scans or another installer.', 409)
  }
}
