// The plugin itself uses SQLite for documents and chunks. The fixture
// supplies only the host metadata tables for isolated benchmark processes.
class Table {
  constructor() { this.map = new Map() }
  get(key) { return this.map.get(key) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  get size() { return this.map.size }
  async put(key, value) { this.map.set(key, value) }
  async delete(key) { return this.map.delete(key) }
  async deleteMany(keys) { let removed = 0; for (const key of keys) if (this.map.delete(key)) removed += 1; return removed }
  async update(key, fn) { const value = fn(this.map.get(key)); this.map.set(key, value); return value }
}

export function fakeDomain() {
  const tables = { bases: new Table(), documents: new Table() }
  let globalValue = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async value => { globalValue = value } },
    table: name => tables[name],
    close: async () => {},
  }
}
