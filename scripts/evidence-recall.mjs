import { completeCitationRange, foldCitationWhitespace } from '../shared/quantity-boundaries.mjs'

// A literal coverage metric. Keep signs, separators, units and internal
// punctuation. Whitespace and sentence terminators may vary by renderer.
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })
const normalized = text => foldCitationWhitespace(text.normalize('NFC').replace(/`([^`]+)`/gu, '$1')).trim()
const passages = text => text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/u).map(normalized).filter(Boolean)

// Require the reference to end at a sentence or clause boundary. A prefix of a
// measurement (5 m vs 5 mg, 5 vs 5e9) can otherwise count as a correct fact.
function sentences(passage) {
  return Array.from(segmenter.segment(passage), part =>
    part.segment.trim().replace(/[.!?。！？]+$/u, '')).filter(Boolean)
}

function covers(sentence, key) {
  for (let at = sentence.indexOf(key); at >= 0; at = sentence.indexOf(key, at + 1)) {
    const after = sentence.slice(at + key.length).trimStart()
    if (after && !/^(?:[;；:：、]|[,，](?!\s*\p{N}))/u.test(after)) continue
    const before = sentence.slice(0, at)
    if (!completeCitationRange(sentence, at, at + key.length)) continue
    if (/^[\p{Script=Latin}\p{N}]/u.test(key) && /[\p{Script=Latin}\p{N}]$/u.test(before)) continue
    return true
  }
  return false
}

function recall(groundTruth, evidence) {
  const expected = passages(groundTruth).flatMap(sentences)
  if (!expected.length) return 0
  const available = evidence.flatMap(sentences)
  const covered = expected.filter(key => available.some(sentence => covers(sentence, key)))
  return covered.length / expected.length
}

// Rendered excerpts are separated by blank lines. Never synthesize a
// sentence by appending the beginning of a different document.
export function recallFromText(groundTruth, rendered) {
  return recall(groundTruth, passages(rendered))
}

export function contextRecall(groundTruth, hits) {
  return recall(groundTruth, hits.flatMap(hit => [
    ...passages(hit.text ?? ''), ...passages(hit.siblingContext ?? ''),
  ]))
}
