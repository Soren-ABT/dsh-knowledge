import { expect, it } from 'vitest'
import { chunkText, splitSemanticSegments } from '../src/knowledge/chunk.js'

it('keeps repeated heading names and skipped levels in section order', () => {
  const input = '# A\n###### X\nfirst\n### X\n###### Y\nsecond\n## X\n##### Y\nthird\n#### End\nlast'
  const expected = [
    { text: 'first', heading: 'A > X' },
    { text: 'second', heading: 'A > X > Y' },
    { text: 'third', heading: 'A > X > Y' },
    { text: 'last', heading: 'A > X > End' },
  ]
  expect(chunkText(input, 800, 100)).toEqual(expected)
  expect(splitSemanticSegments(input)).toEqual(expected)
})

it('keeps all titles in the heading-only fallback, including superseded siblings', () => {
  const input = '## A\n#### B\n\n---\n\n## C\n# D'
  const expected = [{ text: '## A\n\n#### B\n\n## C\n\n# D' }]
  expect(chunkText(input, 800, 100)).toEqual(expected)
  expect(splitSemanticSegments(input)).toEqual(expected)
})

it('recognizes multiline blocks with ordinary and non-BMP initial characters', () => {
  for (const line of ['标题', 'Ωmega', '０件', '𝟠 items', '𝕏', '𠮷', '9. list', '🙂 item']) {
    expect(splitSemanticSegments(line + '\n---\n\n***')).toEqual([{ text: line + '\n---' }])
  }
  expect(splitSemanticSegments(' \t  123\n\n___\n\n$$\n\n\\end{table}')).toEqual([{ text: '123' }])
})

it('recognizes indented delimiter pieces even when a file has no opening fence', () => {
  expect(chunkText('    ---\n\n---\n\n    $$', 800, 100, { smartChunk: false, separator: '\n\n' }))
    .toEqual([{ text: '---' }, { text: '$$' }])
  expect(splitSemanticSegments('   ---\n\n    ---\n\n   $$\n\n    $$'))
    .toEqual([{ text: '---' }, { text: '$$' }])
  expect(splitSemanticSegments('---\n    ---\n---')).toEqual([{ text: '---\n    ---\n---' }])
})

it('keeps whitespace between adjacent fences distinct from a real indented line', () => {
  const a = '~~~md\n# literal title\n~~~'
  const b = '~~~~\n---\n~~~~'
  expect(splitSemanticSegments('# Code\n' + a + '\n \t \n' + b))
    .toEqual([{ text: a, heading: 'Code' }, { text: b, heading: 'Code' }])
})

it('distinguishes literal fence-like prose from longer or unclosed fences', () => {
  const short = 'Inline `` is literal, as is ~~, and ~~~ in a sentence.'
  for (const marker of ['````', '~~~~']) {
    const fence = marker + 'md\n## Literal\n---\n' + marker.slice(1)
    expect(splitSemanticSegments(short + '\n\n## Sample\n' + fence))
      .toEqual([{ text: short }, { text: fence, heading: 'Sample' }])
  }
})
