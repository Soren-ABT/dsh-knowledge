// Independent source decoder for evidence benchmarks. No renderer imports.
// Keep the old docId block boundary and the complete visible string. The
// caller still checks the exact original quotation in its own document.
import assert from 'node:assert/strict'

export function decodeShortCitation(reference) {
  if (/^@~[A-Za-z0-9_-]{22}$/u.test(reference)) {
    const bytes = Buffer.from(reference.slice(2), 'base64url')
    assert.equal(bytes.toString('base64url'), reference.slice(2))
    const hex = bytes.toString('hex')
    return hex.replace(/^(........)(....)(....)(....)(............)$/u, '$1-$2-$3-$4-$5')
  }
  assert.match(reference, /^@\d{39}$/u, 'Malformed short citation')
  const value = BigInt(reference.slice(1))
  assert(value < 2n ** 128n, 'Citation exceeds UUID range')
  return value.toString(16).padStart(32, '0')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5')
}

function verifyRead(service, hit, reference) {
  assert.equal(service.resolveChunkDocumentId(hit.chunkId, reference), hit.docId, 'Citation did not resolve')
  const read = service.getDocumentContext(hit.docId, { anchorChunkId: hit.chunkId, before: 3, after: 3 })
  assert.equal(read.id, hit.docId)
  assert.equal(read.baseId, hit.baseId)
  const { anchor } = read.contextWindow
  assert.equal(anchor.chunkId, hit.chunkId)
  assert.equal(anchor.index, hit.index)
  assert.equal(hit.text.slice(anchor.textStart, anchor.textEnd), anchor.text, 'Citation reopened a different anchor')
}

/** Pass a live service for a real continuation check. Offline result replays
 * without a service check the UUID against the structured binding only.
 * A truncated diagnostic prefix need not contain the final continuation. */
export function sourceBlocks(text, hits = [], { service, prefix = false, acceptDocId = () => true } = {}) {
  const pattern = /\bdocId=([a-z0-9-]{36})\b|^\[([1-9]\d*)(?: via ([1-9]\d*))? (@(?:\d{39}|~[A-Za-z0-9_-]{22}))\] /gim
  const markers = []
  const byRank = new Map()
  for (const m of text.matchAll(pattern)) {
    const { index } = m
    if (m[1]) {
      const docId = m[1]
      if (!acceptDocId(docId)) continue
      const selection = hits.filter(h => h.docId === docId)
      const hit = selection.length === 1 ? selection[0] : undefined
      markers.push({ index, docId, hit, chunkId: hit?.chunkId, short: false })
      continue
    }
    const rank = Number(m[2])
    const parent = m[3] ? Number(m[3]) : undefined
    const reference = m[4]
    const chunkId = decodeShortCitation(reference)
    const hit = hits[rank - 1]
    assert(hit && hit.chunkId === chunkId, 'Short citation does not match its ranked chunk')
    assert(!byRank.has(rank) && hits.filter(h => h.chunkId === chunkId).length === 1, 'Ambiguous short citation')
    if (hit.hop || parent) {
      const via = byRank.get(parent)
      assert(via && hit.hop && via.hit.baseId === hit.baseId && hit.hop.viaChunkId === via.chunkId,
        'Short citation has no matching previous parent')
    }
    if (service) verifyRead(service, hit, reference)
    const marker = { index, docId: hit.docId, chunkId, hit, rank, parent, reference, short: true }
    byRank.set(rank, marker)
    markers.push(marker)
  }
  if (!prefix && byRank.size) {
    assert.match(text, /\n(?:knowledge_get_document(?:\(documentId=@…\))?|\[More: knowledge_get_document\])$/u, 'Missing short-citation continuation')
  }
  return markers.map((marker, i) => ({ ...marker, text: text.slice(marker.index, markers[i + 1]?.index) }))
}
