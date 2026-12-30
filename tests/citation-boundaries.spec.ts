import { describe, expect, it } from 'vitest'
import { completeCitationRange } from '../shared/quantity-boundaries.mjs'

function complete(source: string, quote: string): boolean {
  const start = source.indexOf(quote)
  expect(start, `missing quote ${JSON.stringify(quote)}`).toBeGreaterThanOrEqual(0)
  return completeCitationRange(source, start, start + quote.length)
}

describe('citation quantity boundaries', () => {
  it.each([
    { source: 'Valve XQ-7B (SN-9941-K8) is due.', quote: 'SN-9941-K8' },
    { source: 'Permit (HLC-409) valid.', quote: 'HLC-409' },
    { source: '(see page 12)', quote: 'page 12' },
    { source: '(ISO 9001)', quote: 'ISO 9001' },
    { source: '(rev 2)', quote: 'rev 2' },
    { source: '- **Encryption cipher:** ChaCha20-Poly1305\n- **Maximum frame payload size:** 64 KiB', quote: 'ChaCha20-Poly1305' },
    { source: 'Port 8443\n- next item', quote: '8443' },
    { source: 'Count 12\n- item', quote: '12' },
    { source: 'Requires a $500 deposit.', quote: '$500 deposit' },
    { source: 'Paid a $100 fee.', quote: '$100' },
    { source: 'A $500 fee applies.', quote: '$500 fee' },
    { source: 'See (2026 audit report) for details.', quote: '2026 audit report' },
    { source: 'Install (3M-9000 respirator) now.', quote: '3M-9000 respirator' },
    { source: 'Use (12-volt battery) here.', quote: '12-volt battery' },
    { source: 'Drawing (CAD-250) approved.', quote: 'CAD-250' },
  ])('keeps $quote whole', ({ source, quote }) => {
    expect(complete(source, quote)).toBe(true)
  })

  it.each([
    { source: 'Balance (500)', quote: 'Balance (500' },
    { source: 'Balance (500)', quote: '500' },
    { source: 'Balance ( 500 )', quote: '500' },
    { source: 'Balance ($1,250)', quote: '$1,250' },
    { source: 'Balance (500 USD)', quote: '500 USD' },
    { source: 'Balance (500 USD) total.', quote: 'Balance (500 USD' },
    { source: 'loss (500 million) total', quote: 'loss (500 million' },
    { source: 'loss (500million) total', quote: 'loss (500million' },
    { source: 'loss (500mn) total', quote: 'loss (500mn' },
    { source: 'loss (500 bn) total', quote: 'loss (500 bn' },
    { source: 'loss (500 USD million) total', quote: 'loss (500 USD million' },
    { source: 'Net change (CAD -250) posted.', quote: '250' },
    { source: 'Net change (CAD -250) posted.', quote: 'CAD -250' },
    { source: 'Net change (CAD 500 million).', quote: 'CAD 500 million' },
    { source: 'Balance (500%)', quote: '500%' },
    { source: 'Balance 500-', quote: 'Balance 500' },
    { source: 'Balance 500 - total', quote: 'Balance 500' },
    { source: 'Value 10–20%', quote: '10' },
    { source: 'Value 10**6', quote: 'Value 10' },
  ])('rejects the fragment $quote', ({ source, quote }) => {
    expect(complete(source, quote)).toBe(false)
  })

  it('bounds scan windows against polynomial ReDoS on 50k-space input', () => {
    const padding = ' '.repeat(50_000)
    const cases: Array<[string, number, number]> = [
      [`(${padding}500)`, 1, padding.length + 4],
      [`(1${padding}x)`, 1, 2],
      [`($${padding}500${padding})`, 1, 2 + padding.length + 3],
      [`Balance ${padding}500`, 0, 7],
    ]
    const started = performance.now()
    for (const [source, start, end] of cases) {
      completeCitationRange(source, start, end)
    }
    expect(performance.now() - started).toBeLessThan(50)
  })
})
