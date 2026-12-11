export const MAX_PAGE_PIXELS = 12_000_000
export const MAX_PAGE_EDGE = 16_384

/** Allow for device-space rounding at both ends of a translated MediaBox. */
export function citationRasterScale(w, h) {
  if (![w, h].every(n => n > 0 && Number.isFinite(n))) throw new Error('Invalid PDF page bounds')
  let scale = Math.min(1.5, (MAX_PAGE_EDGE - 2) / Math.max(w, h), Math.sqrt(MAX_PAGE_PIXELS / w / h))
  if (!(scale > 0)) throw new Error('PDF page bounds exceed raster limits')
  while ((Math.ceil(w * scale) + 1) * (Math.ceil(h * scale) + 1) > MAX_PAGE_PIXELS) scale *= 0.999
  return scale
}

