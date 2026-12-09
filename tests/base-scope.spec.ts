import { describe, expect, it } from 'vitest'
import { nextBaseScope } from '../src/ui/client/base-scope.js'

const ALL = ['a', 'b', 'c', 'd', 'e']

describe('nextBaseScope', () => {
  it('deselects one base from the default-all state', () => {
    expect(nextBaseScope([], ALL, 'a')).toEqual(['b', 'c', 'd', 'e'])
  })

  it('resolves to none when the only base is deselected from default-all', () => {
    expect(nextBaseScope([], ['sole'], 'sole')).toBeNull()
  })

  it('selects one base from the explicit none state', () => {
    expect(nextBaseScope(null, ALL, 'a')).toEqual(['a'])
  })

  it('removes a base from a non-empty allow-list', () => {
    expect(nextBaseScope(['a', 'b'], ALL, 'a')).toEqual(['b'])
  })

  it('resolves to none (null) when the last allow-list entry is removed', () => {
    // The regression: clearing the allow-list must not bounce back to default-all [].
    expect(nextBaseScope(['b'], ALL, 'b')).toBeNull()
  })

  it('drops deleted IDs when editing and does not convert a pinned list into dynamic all', () => {
    expect(nextBaseScope(['deleted', 'a'], ['a', 'b'], 'a')).toBeNull()
    expect(nextBaseScope(['a'], ['a', 'b'], 'b')).toEqual(['a', 'b'])
    expect(nextBaseScope(null, ['a'], 'deleted')).toBeNull()
  })

  it('adds a base to the allow-list', () => {
    expect(nextBaseScope(['a'], ALL, 'b')).toEqual(['a', 'b'])
  })

  it('reproduces the five-base deselect flow and ends at none instead of all', () => {
    let scope: string[] | null = []
    for (const id of ALL) {
      scope = nextBaseScope(scope, ALL, id)
    }
    expect(scope).toBeNull()
  })
})
