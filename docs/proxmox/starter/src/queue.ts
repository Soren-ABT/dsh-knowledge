// One in-memory waiting queue per workload class. Use a verified tenant/subject
// key. The caller owns the admission transaction and timeout notifications.
export type Waiting<T> = Readonly<{ key: string; reader: string; until: number; value: T }>

export class FairQueue<T> {
  private readonly groups = new Map<string, Waiting<T>[]>()
  private readonly keys = new Set<string>()
  private readonly limit: number
  private readonly perReader: number

  constructor(limit: number, perReader: number) {
    if (![limit, perReader].every((n) => Number.isSafeInteger(n) && n > 0) || perReader > limit)
      throw new Error('Invalid queue bounds')
    this.limit = limit
    this.perReader = perReader
  }
  get size() {
    return this.keys.size
  }

  enqueue(item: Waiting<T>, now: number) {
    const group = this.groups.get(item.reader) ?? []
    if (
      !item.key ||
      !item.reader ||
      !Number.isSafeInteger(item.until) ||
      !Number.isSafeInteger(now) ||
      item.until <= now ||
      this.keys.has(item.key)
    )
      throw new Error('Invalid waiting request')
    if (this.size >= this.limit || group.length >= this.perReader) return false
    group.push({ ...item })
    this.groups.set(item.reader, group)
    this.keys.add(item.key)
    return true
  }

  cancel(reader: string, key: string) {
    const group = this.groups.get(reader)
    if (!group) return false
    const index = group.findIndex((item) => item.key === key)
    if (index < 0) return false
    group.splice(index, 1)
    if (!group.length) this.groups.delete(reader)
    return this.keys.delete(key)
  }

  expire(now: number) {
    if (!Number.isSafeInteger(now)) throw new Error('Invalid time')
    const expired: Waiting<T>[] = []
    for (const [reader, group] of this.groups) {
      const remaining = group.filter((item) => {
        if (item.until > now) return true
        this.keys.delete(item.key)
        expired.push(item)
        return false
      })
      if (remaining.length) this.groups.set(reader, remaining)
      else this.groups.delete(reader)
    }
    return expired
  }

  // Reserve synchronously before dequeue. A busy reader cannot block the next.
  dispatch<L extends object>(now: number, reserve: (value: T) => L | undefined) {
    const expired = this.expire(now)
    for (const [reader, group] of this.groups) {
      const item = group[0]
      if (!item) continue
      const lease = reserve(item.value)
      if (!lease) continue
      group.shift()
      this.keys.delete(item.key)
      this.groups.delete(reader)
      if (group.length) this.groups.set(reader, group)
      return { expired, admitted: { item, lease } }
    }
    return { expired, admitted: undefined }
  }
}
