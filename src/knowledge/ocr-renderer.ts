import { MAX_OCR_PAGES, MAX_TOTAL_RASTER_BYTES, ocrError, type RecognizedPdfPage } from './ocr-protocol.js'
import { embeddedImages, prepareForOcr, rgbaToPng } from './ocr-embedded.js'

/** Conservative RGBA budget checked before allocating a mupdf pixmap. */
export const MAX_PAGE_RASTER_BYTES = 64 * 1024 * 1024
const MAX_RASTER_DIMENSION = 8192

/**
 * Page renderer — mupdf (Artifex' WASM build). pdfjs's CanvasGraphics
 * rendering onto @napi-rs/canvas crashes the process (native incompatibility
 * with the 2d context), so page rendering uses mupdf instead: pure WASM, no
 * native code, renders vector-only pages (subsetted-font PDFs) just as well
 * as scanned rasters. pdfjs remains only for embedded-raster extraction
 * (the no-renderer fallback).
 */
interface MupdfPixmap { asPNG(): Uint8Array; destroy(): void }
interface MupdfPage {
  getBounds(): number[]
  toPixmap(matrix: unknown, colorspace: unknown, alpha: boolean): MupdfPixmap
  destroy(): void
}
interface MupdfModule {
  Document: {
    openDocument(data: Uint8Array, magic: string): {
      countPages(): number
      loadPage(index: number): MupdfPage
      destroy(): void
    }
  }
  Matrix: { scale(x: number, y: number): unknown }
  ColorSpace: { DeviceRGB: unknown }
}

/** Small PDF pages retain 216dpi; large pixel-sized scans stay at 1x when safe. */
export function ocrRenderScale(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw ocrError('ocr_incomplete', 'OCR page dimensions are invalid')
  }
  const area = width * height
  if (!Number.isFinite(area) || area <= 0) throw ocrError('ocr_incomplete', 'OCR page dimensions are out of range')
  const preferred = area * 9 * 4 <= MAX_PAGE_RASTER_BYTES ? 3 : 1
  return Math.min(preferred, Math.sqrt(MAX_PAGE_RASTER_BYTES / (4 * area)) * 0.999,
    MAX_RASTER_DIMENSION / width, MAX_RASTER_DIMENSION / height)
}

let mupdfModule: MupdfModule | null | undefined
async function loadMupdf(): Promise<MupdfModule | null> {
  if (mupdfModule !== undefined) return mupdfModule
  try {
    mupdfModule = (await import('mupdf')) as unknown as MupdfModule
  } catch {
    mupdfModule = null
  }
  return mupdfModule
}

interface Raster { page: number; png: Buffer }

/** Renderer setup may fail on some platforms. Once a document is open
 * any later failure rejects the import rather than losing a page. */
async function openPages(bytes: Uint8Array, maxPages: number): Promise<Generator<Raster> | null> {
  const mupdf = await loadMupdf()
  if (mupdf === null) return null
  try {
    return rasterize(mupdf, mupdf.Document.openDocument(bytes, 'application/pdf'), maxPages)
  } catch (error) {
    console.warn(`[dsh-knowledge] mupdf render failed, falling back to embedded rasters: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function* rasterize(mupdf: MupdfModule, document: ReturnType<MupdfModule['Document']['openDocument']>, maxPages: number): Generator<Raster> {
  try {
    const pageCount = document.countPages()
    if (pageCount > maxPages) throw ocrError('ocr_incomplete', `OCR page limit exceeded (${pageCount} pages, limit ${maxPages}); split the PDF or use MinerU`)
    let totalBytes = 0
    for (let index = 0; index < pageCount; index += 1) {
      let png: Buffer | undefined
      let page: MupdfPage | null = null
      try {
        page = document.loadPage(index)
        const bounds = page.getBounds()
        let scale = ocrRenderScale(bounds[2] - bounds[0], bounds[3] - bounds[1])
        for (let attempt = 0; attempt < 4; attempt += 1) {
          let pixmap: MupdfPixmap | undefined
          try {
            pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
            png = Buffer.from(pixmap.asPNG())
            break
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (attempt === 3 || !/malloc|memory|allocat/i.test(message)) throw error
            scale /= 2
            console.warn(`[dsh-knowledge] page ${index + 1} raster allocation failed; retrying at ${scale}x`)
          } finally {
            // page.destroy() does not release its pixmap. Keep only the copied
            // PNG and free the large WASM raster before rendering another page.
            pixmap?.destroy()
          }
        }
        if (png === undefined || png.length === 0) throw new Error('empty page raster')
        if (totalBytes + png.length > MAX_TOTAL_RASTER_BYTES) {
          throw new Error(`raster byte budget exceeded after ${index}/${pageCount} pages; split the PDF or use MinerU`)
        }
        totalBytes += png.length
      } catch (error) {
        throw ocrError('ocr_incomplete', `OCR page ${index + 1}/${pageCount} render failed: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        // Always release the page back to the WASM heap, even when rendering
        // threw (a malformed page would otherwise accumulate until the
        // document is destroyed, inflating WASM memory).
        page?.destroy()
      }
      yield { page: index + 1, png }
    }
  } finally {
    document.destroy()
  }
}

/** Synchronous collection after loading the module, retained for callers
 * that explicitly ask for PNGs. OCR imports consume the iterator instead. */
export async function renderPdfPages(bytes: Uint8Array, maxPages: number): Promise<Raster[] | null> {
  const pages = await openPages(bytes, maxPages)
  return pages ? [...pages] : null
}

/** Called inside the serialized child. Release each page and pixmap before
 * entering inference, and never retain all PNGs or send them over IPC. */
export async function recognizePdfNumberedPages(
  bytes: Uint8Array,
  recognize: (png: Buffer) => Promise<string>,
  deadline: number,
  progress: (page: number) => void,
): Promise<RecognizedPdfPage[]> {
  const pages = await openPages(bytes, MAX_OCR_PAGES)
  const results = new Map<number, string>()
  let completed = 0
  const read = async (page: number, png: Buffer): Promise<void> => {
    if (Date.now() >= deadline) throw ocrError('ocr_incomplete', 'OCR time budget reached; split the PDF or use MinerU')
    try {
      const text = await recognize(png)
      if (text) results.set(page, results.has(page) ? results.get(page)! + '\n' + text : text)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw ocrError((error as { code?: string }).code ?? 'ocr_failed', `OCR failed for page ${page}: ${message}`)
    }
    progress(++completed)
  }
  if (pages) {
    for (const { page, png } of pages) await read(page, png)
  } else {
    for await (const image of embeddedImages(bytes)) {
      const { width, height, data } = prepareForOcr(image.width, image.height, image.data)
      await read(image.page, rgbaToPng(width, height, data))
    }
  }
  return [...results.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, text]) => ({ page, text }))
}

export async function recognizePdfPages(
  bytes: Uint8Array,
  recognize: (png: Buffer) => Promise<string>,
  deadline: number,
  progress: (page: number) => void,
): Promise<string[]> {
  return (await recognizePdfNumberedPages(bytes, recognize, deadline, progress)).map(entry => entry.text)
}
