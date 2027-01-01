import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { ReadStatements } from '../src/knowledge/read-statements.js'

it('reuses the plan but no rows or bindings, and does not step the statement just to clear it', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE notes(id TEXT PRIMARY KEY, text TEXT); INSERT INTO notes VALUES (1, 2)')
    const calls = vi.fn(() => 1)
    db.function('once_per_row', { directOnly: true }, () => calls())
    const watch = vi.spyOn(db, 'prepare')
    const plans = new ReadStatements(db)
    const sql = 'SELECT text, ? AS q FROM notes WHERE id = ? AND once_per_row()'
    expect(plans.all(sql, 'first-query', '1')).toEqual([{ text: '2', q: 'first-query' }])
    db.exec('UPDATE notes SET text = 5')
    expect(plans.all(sql, 'second-query', '1')).toEqual([{ text: '5', q: 'second-query' }])
    db.exec('DELETE FROM notes')
    expect(plans.all(sql, 'third-query', '1')).toEqual([])
    expect(calls).toHaveBeenCalledTimes(2)
    expect(watch).toHaveBeenCalledTimes(1)
    expect(watch.mock.results[0].value.expandedSQL).toEqual(sql.replaceAll('?', 'NULL'))
    plans.clear()
    expect(plans.all(sql, 'fourth-query', '2')).toEqual([])
    expect(watch).toHaveBeenCalledTimes(2)
  } finally { db.close() }
})

it('evicts failed statements and retains neither FTS queries nor a stale match across writes', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(text); INSERT INTO docs VALUES ('violet')")
    const watch = vi.spyOn(db, 'prepare')
    const plans = new ReadStatements(db)
    const sql = 'SELECT rowid AS id FROM docs WHERE docs MATCH ? LIMIT ?'
    expect(plans.all(sql, 'violet', 2)).toEqual([{ id: 1 }])
    expect(watch.mock.results[0].value.expandedSQL).toEqual(sql.replaceAll('?', 'NULL'))
    expect(() => plans.all(sql, '"open quote', 2)).toThrow()
    db.exec("UPDATE docs SET text = 'cedar'")
    expect(plans.all(sql, 'violet', 2)).toEqual([])
    expect(plans.all(sql, 'cedar', 2)).toEqual([{ id: 1 }])
    expect(watch).toHaveBeenCalledTimes(2)
    expect(watch.mock.results[1].value.expandedSQL).toEqual(sql.replaceAll('?', 'NULL'))
  } finally { db.close() }
})

it('bounds the number and size of retained plans', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const watch = vi.spyOn(db, 'prepare')
    const plans = new ReadStatements(db)
    for (let i = 0; i < 13; i++) plans.all('SELECT ? AS n' + i, i)
    plans.all('SELECT ? AS n1', 90)
    expect(watch).toHaveBeenCalledTimes(13)
    plans.all('SELECT ? AS n0', 91)
    expect(watch).toHaveBeenCalledTimes(14)
    for (let i = 0; i < 2; i++) {
      plans.all('SELECT ? AS n' + ' '.repeat(3200), 0)
      plans.all('SELECT ' + Array(17).fill('?').join(','), ...Array(17).fill(1))
    }
    expect(watch).toHaveBeenCalledTimes(18)
  } finally { db.close() }
})
