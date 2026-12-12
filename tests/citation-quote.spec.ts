/**
 * Citation-quote extraction runs against real renderer output: the tool puts
 * the quote, source line and both links inside one blockquote, while older chat
 * layouts put the citation link in a paragraph after the blockquote. Domino
 * (already installed for turndown) supplies the DOM fixture.
 */
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { quoteBefore, quoteFromBlockquote } from '../src/ui/client/citation-quote.js'

const require = createRequire(import.meta.url)
const { createDocument } = require('@mixmark-io/domino') as { createDocument(html?: string, force?: boolean): Document }

function anchorIn(html: string): HTMLAnchorElement {
  const document = createDocument(html)
  const anchor = document.querySelector('a[href*="chunk="]')
  if (anchor === null) throw new Error('fixture has no citation anchor')
  return anchor as unknown as HTMLAnchorElement
}

function blockquoteIn(html: string): Element {
  const document = createDocument(html)
  const blockquote = document.querySelector('blockquote')
  if (blockquote === null) throw new Error('fixture has no blockquote')
  return blockquote as unknown as Element
}

describe('citation quote extraction', () => {
  it.each(['<br>', '</p><p>', '\n'])('retains numeric row breaks in rendered quotes (%s)', gap => {
    const html = '<blockquote><p>Totals 42' + gap + '123</p><p>Source (chunkId=a)</p></blockquote>'
    expect(quoteFromBlockquote(blockquoteIn(html))).toBe('Totals 42\n123')
  })

  it('reads the quote from a blockquote that contains the source line and links', () => {
    const anchor = anchorIn(`
      <blockquote>
        <p>Employees are reimbursed within 14 days of the expense.</p>
        <p>— Travel policy（baseId=kb; docId=doc; chunkId=chunk-1）
          <a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a>
          <a href="/knowledge/documents/doc/raw">↗ original</a>
        </p>
      </blockquote>`)
    expect(quoteBefore(anchor)).toBe('Employees are reimbursed within 14 days of the expense.')
  })

  it('does not include the source line when the blockquote has one compact paragraph', () => {
    const anchor = anchorIn(`
      <blockquote><p>Employees are reimbursed within 14 days.<br>
        — Travel policy（baseId=kb; docId=doc; chunkId=chunk-1）
        <a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a></p></blockquote>`)
    expect(quoteBefore(anchor)).toBe('Employees are reimbursed within 14 days.')
  })

  it('does not infer a quote through another paragraph', () => {
    const anchor = anchorIn('<blockquote>Unrelated quoted statement.</blockquote><p>Different subject.</p>' +
      '<p><a href="/knowledge/documents/doc/raw?chunk=chunk-1">Source</a></p>')
    expect(quoteBefore(anchor)).toBeUndefined()
  })

  it('keeps the previous-sibling blockquote layout working', () => {
    const anchor = anchorIn(`
      <div>
        <blockquote><p>The policy covers travel and lodging.</p></blockquote>
        <p><a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a>
          <a href="/knowledge/documents/doc/raw">↗ original</a></p>
      </div>`)
    expect(quoteBefore(anchor)).toBe('The policy covers travel and lodging.')
  })

  it('strips link labels from the recovered quote text', () => {
    const blockquote = blockquoteIn(`
      <blockquote>
        <p>The policy <a href="https://example.invalid/notice">linked notice label</a> covers travel.</p>
        <p>— Travel policy（baseId=kb; docId=doc; chunkId=chunk-1）
          <a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a></p>
      </blockquote>`)
    expect(quoteFromBlockquote(blockquote)).toBe('The policy covers travel.')
  })

  it('does not truncate at source-like text in an earlier quoted paragraph', () => {
    const anchor = anchorIn(`
      <blockquote>
        <p>The ticket mentioned chunkId=stale in an earlier paragraph.</p>
        <p>Employees are reimbursed within 14 days of the expense.</p>
        <p>— Travel policy（baseId=kb; docId=doc; chunkId=chunk-1）
          <a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a></p>
      </blockquote>`)
    expect(quoteBefore(anchor)).toBe(
      'The ticket mentioned chunkId=stale in an earlier paragraph. Employees are reimbursed within 14 days of the expense.',
    )
  })

  it('returns undefined when no quote precedes the link', () => {
    const anchor = anchorIn('<div><p><a href="/knowledge/documents/doc/raw?chunk=chunk-1">[source]</a></p></div>')
    expect(quoteBefore(anchor)).toBeUndefined()
  })
})
