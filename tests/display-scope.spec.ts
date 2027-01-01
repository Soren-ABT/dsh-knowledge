import { expect, it, vi } from 'vitest'
import { activeDisplayCounter, measureDisplay } from '../src/tool-knowledge/display-scope.js'
import { displayTokens } from '../src/tool-knowledge/token-budget.js'
import { estimateContextTokens } from '../src/knowledge/context-protocol.js'

it('reuses only a whole identical string within one synchronous projection', () => {
  const encode = vi.fn((text: string) => text === 'xy' ? 1 : text.length)
  for (let turn = 0; turn < 2; turn++) {
    measureDisplay(encode, () => {
      expect(displayTokens('x') + displayTokens('y')).toBe(2)
      expect(displayTokens('xy')).toBe(1)
      expect(displayTokens('x' + 'y')).toBe(1)
      expect(displayTokens('')).toBe(0)
      expect(displayTokens('')).toBe(0)
    })
    expect(encode).toHaveBeenCalledTimes((turn + 1) * 4)
    expect(activeDisplayCounter()).toBeUndefined()
  }
})

it('restores the previous encoder after nested projections, including on failure', () => {
  const text = '青蓝𠮷'
  const count = vi.fn(() => 33)
  expect(() => measureDisplay(count, () => {
    expect(displayTokens(text)).toBe(33)
    expect(() => measureDisplay(() => 7, () => {
      expect(displayTokens(text)).toBe(7)
      throw new Error('inner')
    })).toThrow('inner')
    expect(measureDisplay(undefined, () => displayTokens(text))).toBe(estimateContextTokens(text))
    expect(displayTokens(text)).toBe(33)
    expect(count).toHaveBeenCalledTimes(1)
    throw new Error('outer')
  })).toThrow('outer')
  expect(activeDisplayCounter()).toBeUndefined()
})

it('limits retained entries and UTF-16 units without approximating oversized inputs', () => {
  const count = vi.fn((s: string) => s.length)
  measureDisplay(count, () => {
    const t = '📚'.repeat(32_768)
    for (let i = 0; i < 2; i++) {
      expect(displayTokens(t)).toBe(65_536)
      expect(displayTokens('z')).toBe(1)
      expect(displayTokens(t + 'z')).toBe(65_537)
    }
    expect(count).toHaveBeenCalledTimes(5)
  })
  count.mockClear()
  measureDisplay(count, () => {
    for (let i = 0; i < 129; i++) displayTokens(String(i))
    for (let i = 0; i < 129; i++) displayTokens(String(i))
    expect(count).toHaveBeenCalledTimes(130)
  })
})
