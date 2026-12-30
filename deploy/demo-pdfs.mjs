import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PDFDocument, Font } from 'mupdf'

// Only these fixed sample strings are drawn. Imported PDFs are never rewritten.
const examples = [
  ['Handover', ['The Aster site handover was signed on May 10, 2026.']],
  ['Commissioning', ['The Aster site may open three calendar days after handover,',
    'but only once the Cedar clearance is effective. Both conditions apply.']],
  ['Clearance', ['The Cedar clearance takes effect on May 16, 2026.']],
]

function examplePdf(title, lines) {
  const doc = new PDFDocument()
  const face = new Font('Helvetica')
  try {
    const font = doc.addSimpleFont(face)
    const content = [
      'BT /F 11 Tf 64 698 Td (DISTRICT 04   /   FACILITIES) Tj',
      `/F 21 Tf 0 -52 Td (${title}) Tj`,
      '/F 12 Tf 0 -20 Td 19 TL',
      ...lines.map(line => `T* (${line}) Tj`),
      'ET',
    ]
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, { Font: { F: font } }, content.join('\n')))
    const bytes = doc.saveToBuffer()
    try { return Buffer.from(bytes.asUint8Array()).toString('base64') }
    finally { bytes.destroy() }
  } finally {
    face.destroy()
    doc.destroy()
  }
}

export async function importDemoPdfs(service, directory) {
  const names = directory === undefined ? [] : (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.pdf$/i.test(entry.name))
    .map(entry => entry.name).sort()
  if (directory !== undefined && !names.length) throw Error('No PDF files in the selected directory')
  const base = await service.createBase({ name: directory === undefined ? 'Aster project · local demo' : 'PDF collection' })
  if (directory === undefined) {
    for (const [title, lines] of examples) {
      await service.addFileDocument({
        baseId: base.id, fileName: title + '.pdf', contentBase64: examplePdf(title, lines),
      })
    }
  } else {
    for (const name of names) await service.importFileFromPath(base.id, join(directory, name))
  }
  await service.waitForIdle()
  const docs = service.listDocuments(base.id)
  if (docs.length !== (names.length || examples.length) || docs.some(doc => !doc.chunkCount))
    throw Error('Incomplete PDF import. Check the OCR installation and source documents.')
  return docs.length
}
