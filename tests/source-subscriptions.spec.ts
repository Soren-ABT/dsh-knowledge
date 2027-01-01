import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'
import { expect, it, vi } from 'vitest'
import * as records from '../src/ui/client/source-records.js'
import * as refs from '../src/knowledge/source-reference.js'
import { C, accentSoft } from '../src/ui/client/theme.js'

it('subscribes to the answer only after a source arrives, including on later turns', async () => {
  const source = await readFile(new URL('../src/ui/client/turn-sources.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs', target: 'es2022' })
  type Element = { type: (p: any) => Element | null; props: Record<string, any> }
  const jsx = (type: unknown, props: Element['props']) => ({ type, props })
  const module = { exports: {} as { installTurnSources: (...args: any[]) => void } }
  const state = vi.fn(() => [undefined, () => {}])
  const watched: string[] = []
  const react = {
    useMemo: (fn: () => unknown) => fn(),
    useRef: (current: unknown) => ({ current }),
    useSyncExternalStore: (tag: string, read: () => unknown) => { watched.push(tag); return read() },
    useState: state,
  }
  const doubles: Record<string, unknown> = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx }, './source-records.js': records, './source-reader.js': {},
    './theme.js': { C, accentSoft }, '../../knowledge/source-reference.js': refs,
  }
  runInNewContext(code, { module, require(id: string) {
    if (!(id in doubles)) throw new Error(id)
    return doubles[id]
  } })
  let mount!: (p: unknown) => Element
  module.exports.installTurnSources({}, {
    inject(_slot: string, cb: () => void) { cb() },
    register(_opts: unknown, component: typeof mount) { mount = component },
  }, {}, (key: string) => key)
  const snapshot: Record<string, unknown[]> = {}
  const nodes = { turnDataSource: (turn: number, kind: string) => ({
    subscribe: turn + ':' + kind, getSnapshot: () => snapshot[turn + ':' + kind] ?? [],
  }) }
  const view = (turn: number) => {
    watched.length = 0
    const tail = mount({ turn: { turn }, useChat: (select: any) => select({ nodes }) })
    const result = tail.type(tail.props)
    return result?.type(result.props)
  }
  expect(view(1)).toBeFalsy()
  expect(watched).toEqual(['1:tool-call', '1:context'])
  expect(state).not.toHaveBeenCalled()
  const ref = { baseId: 'b', docId: 'd', chunkId: 'c', title: 'Book', start: 0, end: 10, index: 0, rank: 1, fingerprint: 'a'.repeat(64) }
  snapshot['1:context'] = [{ source: { kind: 'dsh-knowledge', knowledgeSources: [ref] } }]
  expect(view(1)?.props.className).toBe('kb-turn-sources')
  expect(watched).toEqual(['1:tool-call', '1:context', '1:turn-tail'])
  expect(view(2)).toBeFalsy()
  expect(watched).toEqual(['2:tool-call', '2:context'])
  snapshot['2:tool-call'] = [{ root: { kind: 'tool-result', call: { name: 'knowledge_search' }, meta: { knowledgeSources: [ref] } } }]
  expect(view(2)?.props.className).toBe('kb-turn-sources')
  snapshot['2:tool-call'] = []
  expect(view(2)).toBeFalsy()
  expect(watched).not.toContain('2:turn-tail')
})
