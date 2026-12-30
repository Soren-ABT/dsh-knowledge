/** Newline-delimited UTF-8, already decoded by the Node stream. Split each
 * incoming chunk once so a long unterminated line has bounded, linear cost. */
export class WorkerLines {
  private fragments: string[] = []
  private size = 0
  constructor(private readonly limit: number) {}

  feed(chunk: string, receive: (line: string) => void): void {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      const part = chunk.slice(start, end < 0 ? undefined : end)
      this.size += Buffer.byteLength(part)
      if (this.size > this.limit) throw new Error('worker response exceeds size limit')
      if (part) this.fragments.push(part)
      if (end < 0) return
      const line = this.fragments.join('').trim()
      this.fragments = []
      this.size = 0
      if (line) receive(line)
      start = end + 1
    }
  }
}
