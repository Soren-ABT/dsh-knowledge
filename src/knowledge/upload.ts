import { extname } from 'node:path'
import { InvalidRequestError } from './service-errors.js'
import { extensionOf, SUPPORTED_DOCUMENT_EXTENSIONS } from './parse.js'
import type { AddFilesRequest } from './types.js'

// Node silently accepts complete prefixes before interior padding. Check
// the whole payload before publishing any member of a batch. Avoid a
// repeated-group regexp or a second full-size buffer for large uploads.
function validateUploadEncoding(value: string): void {
  const firstPad = value.indexOf('=')
  const length = firstPad < 0 ? value.length : firstPad
  const tail = length % 4
  if (tail === 1 || /[^A-Za-z0-9+/=]/.test(value)
    || (firstPad >= 0 && (value.length % 4 !== 0 || value.length - length > 2 ||
      (value.length - length === 2 && !value.endsWith('=='))))
    || (tail === 2 && !/[AQgw]/.test(value[length - 1]!))
    || (tail === 3 && !/[AEIMQUYcgkosw048]/.test(value[length - 1]!))) {
    throw new InvalidRequestError('contentBase64 must contain one complete Base64 payload')
  }
}

export function decodeBase64(value: string): Uint8Array {
  validateUploadEncoding(value)
  if (typeof Buffer !== 'undefined') return Buffer.from(value, 'base64')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** A safe file extension (leading dot, alphanumeric) for the raw store, from an upload name. */
export function safeRawExtension(fileName: string): string {
  const ext = extname(fileName).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin'
}

/** Lowercased extensions accepted by addFileDocument (defensive gate; the UI filters first). */
export const SUPPORTED_DOCUMENT_EXTENSION_SET = new Set<string>(SUPPORTED_DOCUMENT_EXTENSIONS)

export function validateUploadBatch(request: Pick<AddFilesRequest, 'files' | 'conflict'>): void {
  for (const file of request.files) {
    if (typeof file.fileName !== 'string' || !SUPPORTED_DOCUMENT_EXTENSION_SET.has(extensionOf(file.fileName))) {
      throw new InvalidRequestError(`Unsupported knowledge file type: ${file.fileName}`)
    }
    if (request.conflict !== 'detect' && typeof file.contentBase64 !== 'string') {
      throw new InvalidRequestError('An upload requires contentBase64 outside conflict detection')
    }
    if (file.contentBase64 !== undefined) validateUploadEncoding(file.contentBase64)
  }
}
