import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { normalizeMineruArchive } from '../src/knowledge/parsed-document.js'

const source = new TextEncoder().encode('synthetic middle JSON fixture')
const text = (content: string) => ({ type: 'text', content })
const groupBox = [0.1, 0.1, 0.9, 0.8]
const bodyBox = [0.15, 0.2, 0.8, 0.8]
const body = { type: 'table_body', bbox: bodyBox, content: '<table><tr><th>Sample</th><th>Mass</th></tr><tr><td>A</td><td>42 kg</td></tr></table>' }
const caption = { type: 'table_caption', content: [text('原始测量')], bbox: [0.1, 0.1, 0.9, 0.16] }
const table = (content: unknown[]) => ({ type: 'table', bbox: groupBox, content })

async function parse(blocks: unknown[], overrides: Record<string, unknown> = {}) {
  const zip = new JSZip()
  zip.file('result/middle_json.json', JSON.stringify({
    schema: 'docvortex.middle', schema_version: '2.1', is_full_document: true,
    metadata: { file_suffix: 'pdf', producer: { name: 'mineru', version: '4.0.6' } },
    pages: [{ page_idx: 0, blocks }], ...overrides,
  }))
  zip.file('result/images/fig.png', Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]))
  return normalizeMineruArchive(await zip.generateAsync({ type: 'uint8array' }), source, { tier: 'basic' })
}

describe('DocVortex Middle JSON compatibility (#130)', () => {
  it('keeps 2.0 and 2.1 reading order, inline spans, offsets, anchors and assets equivalent', async () => {
    const blocks = [
      { type: 'doc_title', level: 1, content: [text('测量 🧪')] },
      { type: 'text', content: [text('See '), { type: 'hyperlink', url: 'https://example.invalid', content: [text('Table 1')] },
        text(' for '), { type: 'equation_inline', content: 'm' }] },
      table([caption, body, { type: 'table_footnote', content: [text('净重')] }]),
      { type: 'image', bbox: bodyBox, content: [{ type: 'image_body', bbox: bodyBox, image_path: 'images/fig.png', content: '' }] },
      { type: 'page_number', content: [text('1')] },
    ]
    const prior = await parse(blocks, { schema_version: '2.0' })
    const { document } = await parse(blocks)
    expect(document).toEqual(prior.document)
    expect(document.warnings).toEqual([])
    expect(document.processorVersion).toBe('4.0.6')
    expect(document.text).toContain('See Table 1 for $m$')
    expect(document.blocks.map(block => block.type)).toEqual(['heading', 'text', 'caption', 'table', 'caption', 'image', 'text'])
    expect(document.blocks[2]).toMatchObject({ text: '原始测量', bbox: { y0: 0.1, y1: 0.16 } })
    expect(document.blocks[3]).toMatchObject({ parentId: 'p0:b2', pageIndex: 0, text: expect.stringContaining('| A | 42 kg |'),
      bbox: { coordinateSpace: 'normalized', x0: 0.15, y0: 0.2, x1: 0.8, y1: 0.8 } })
    expect(document.blocks[4].bbox).toBeUndefined()
    expect(document.blocks[5].assetIds).toEqual([document.assets[0].id])
    for (const block of document.blocks) expect(document.text.slice(block.textStart, block.textEnd)).toBe(block.text)
  })

  it('locates chart, code and algorithm bodies after captions and keeps separate physical pages', async () => {
    const pages = ['chart_body', 'code_body', 'algorithm_body'].map((kind, page_idx) => {
      const type = kind === 'chart_body' ? 'chart' : 'code'
      return { page_idx, blocks: [{ type, bbox: groupBox, sub_type: kind === 'algorithm_body' ? 'algorithm' : type, content: [
        { type: type + '_caption', content: [text('Label')], bbox: caption.bbox },
        { type: kind, bbox: bodyBox, content: kind === 'algorithm_body' ? [text('Step A')] : 'Value' },
      ] }] }
    })
    const { document } = await parse([], { pages })
    expect(document.processedPages).toEqual([0, 1, 2])
    expect(document.blocks.filter(b => b.type !== 'caption').map(b => [b.type, b.pageIndex, b.text, b.bbox?.y0]))
      .toEqual([['table', 0, 'Value', 0.2], ['code', 1, 'Value', 0.2], ['code', 2, 'Step A', 0.2]])
  })

  it.each([null, [0.7, 0.5, 0.1, 0.8], [0, 0, 800, 600]].map(bbox => ({ bbox })))('never substitutes a group box for missing or invalid PDF body coordinates ($bbox)', async ({ bbox }) => {
    const { document } = await parse([table([caption, { ...body, bbox }])])
    expect(document.blocks[1].text).toContain('42 kg')
    expect(document.blocks[1].bbox).toBeUndefined()
    expect(document.warnings.map(w => w.code)).toEqual(['geometry_unavailable'])
  })

  it('accepts Office bodies without coordinates', async () => {
    const { document } = await parse([{ type: 'table', content: [{ ...body, bbox: null }] }],
      { metadata: { file_suffix: 'docx', producer: { name: 'mineru', version: '4.0.6' } } })
    expect(document.warnings).toEqual([])
    expect(document.blocks[0].bbox).toBeUndefined()
  })

  it.each([[caption], [body, body], [{ ...body, type: 'image_body' }]].map(children => ({ children })))('rejects a malformed 2.1 visual group %#', async ({ children }) => {
    await expect(parse([table(children)])).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('rejects new, non-string or mislabeled schemas and keeps untrusted text out of errors', async () => {
    await expect(parse([], { schema_version: '2.2' })).rejects.toMatchObject({
      code: 'unsupported_schema', schemaVersion: '2.2', message: 'Unsupported docvortex.middle schema 2.2. Expected 2.0 or 2.1.',
    })
    for (const overrides of [
      { schema: 'docvortex.model' }, { schema_version: 2.1 }, { schema_version: ['2.1'] },
      { schema_version: null }, { schema_version: '2.1\nprivate context' }, { schema_version: '2.10.0' },
    ]) await expect(parse([], overrides)).rejects.toMatchObject({
      code: 'unsupported_schema', message: 'Expected docvortex.middle schema 2.0 or 2.1.',
    })
  })
})
