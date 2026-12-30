export const OCR_PROTOCOL_VERSION = 1 as const
export const MAX_OCR_PAGES = 100
export const MAX_OCR_IMAGES = 200
export const MAX_TOTAL_RASTER_BYTES = 512 * 1024 * 1024
export const MAX_OCR_TOTAL_MS = 15 * 60_000
export const MAX_OCR_INPUT_BYTES = 128 * 1024 * 1024

export type OcrProcessRequest =
  | { protocolVersion: 1; id: number; operation: 'recognize'; png: Uint8Array; modelDir: string }
  | { protocolVersion: 1; id: number; operation: 'recognize_pdf'; pdf: Uint8Array; modelDir: string; deadline: number }
  | { protocolVersion: 1; id: number; operation: 'status' }
  | { protocolVersion: 1; id: number; operation: 'shutdown' }

export interface RecognizedPdfPage {
  page: number
  text: string
}

export type OcrProcessResponse = {
  protocolVersion: 1
  id: number
  operation: OcrProcessRequest['operation']
} & ({ ok: true; text?: string; pages?: string[]; pageNumbers?: number[]; completed?: number } | { ok: false; error: string; code?: string })

export function ocrError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
