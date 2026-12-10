import { describe, expect, it } from 'vitest'
import { matchOcrCitation, parseOcrTsv } from '../src/knowledge/citation-ocr.js'

function word(text: string, left: number, top: number, width: number, height: number): string {
  return ['5', '1', '1', '1', '1', '95', String(left), String(top), String(width), String(height), '90', text].join('\t')
}

describe('citation OCR boxes', () => {
  it('parses normalized word boxes from tesseract TSV', () => {
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', word('refunds', 100, 50, 200, 20)].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    expect(page.words).toHaveLength(1)
    expect(page.words[0]).toMatchObject({ text: 'refunds', x: 0.1, y: 0.1, w: 0.2, h: 0.04 })
  })

  it('finds the longest run for a quote despite punctuation differences', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      word('travel', 40, 100, 80, 20),
      word('is', 130, 100, 20, 20),
      word('reimbursed', 160, 100, 140, 20),
      word('within', 310, 100, 80, 20),
      word('14', 400, 100, 30, 20),
      word('days.', 440, 100, 60, 20),
      word('Something', 40, 200, 120, 20),
    ].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    const boxes = matchOcrCitation(page, '"Travel is reimbursed within 14 days."')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]!.x).toBeCloseTo(0.04)
    expect(boxes[0]!.w).toBeCloseTo(0.46)
  })

  it('returns no boxes when the quote is absent', () => {
    const page = parseOcrTsv(['header', word('refund', 10, 10, 50, 20)].join('\n'), 500, 500)
    expect(matchOcrCitation(page, 'travel policy')).toEqual([])
  })
})
