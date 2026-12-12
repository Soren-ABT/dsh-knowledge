// A literal coverage metric. Keep signs, separators, units and internal
// punctuation. Whitespace and sentence terminators may vary by renderer.
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })
const normalized = text => text.normalize('NFC').replace(/`([^`]+)`/gu, '$1').replace(/\s+/gu, ' ').trim()
const lines = text => text.split(/\r\n?|\n/u).map(normalized).filter(Boolean)

function covers(passage, key) {
  for (let at = passage.indexOf(key); at !== -1; at = passage.indexOf(key, at + 1)) {
    // A shorter amount must not match part of a larger or signed one.
    if (/^\p{N}/u.test(key) && /[\p{N}\p{Sc}\p{Pd}−+±≤≥<>.,]\s*$/u.test(passage.slice(0, at))) continue
    if (/\p{N}$/u.test(key) && /^\s*(?:\p{N}|[.,]\s*\p{N}|[%‰\p{Sc}])/u.test(passage.slice(at + key.length))) continue
    return true
  }
  return false
}

function recall(groundTruth, passages) {
  const expected = lines(groundTruth).flatMap(line =>
    Array.from(segmenter.segment(line), part => part.segment.trim().replace(/[.!?。！？]+$/u, '')))
  if (!expected.length) return 0
  const covered = expected.filter(key => key && passages.some(passage => covers(passage, key)))
  return covered.length / expected.length
}

// Rendered excerpts are separated by blank lines. Never synthesize a
// sentence by appending the beginning of a different document.
export function recallFromText(groundTruth, rendered) {
  return recall(groundTruth, lines(rendered))
}

export function contextRecall(groundTruth, hits) {
  return recall(groundTruth, hits.flatMap(hit => [
    ...lines(hit.text ?? ''), ...lines(hit.siblingContext ?? ''),
  ]))
}
