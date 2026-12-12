import { OperationUnconfirmed, type KnowledgeApi } from './api.js'

/** One picker selection. Retain the original browser File handles and the
 * acknowledged directory IDs until the transfer finishes or is dismissed. */
export class FolderUpload {
  private readonly directories = new Map<string, string>()
  private cursor = 0
  running = false

  constructor(readonly baseId: string, private readonly parent: string | undefined, private readonly files: File[]) {}

  get name(): string { return this.files[0]!.webkitRelativePath?.split('/')[0] || 'folder' }
  get remaining(): number { return this.files.length - this.cursor }

  async submit(api: KnowledgeApi, read: (file: File) => Promise<string>, stop: () => boolean) {
    const counts = { added: 0, skipped: 0, failed: 0, unsent: 0, uncertainFile: '', directoryError: '', firstError: '' }
    while (this.remaining && !stop()) {
      const file = this.files[this.cursor]!
      const parts = file.webkitRelativePath?.split('/').slice(0, -1) ?? []
      if (!parts.length) parts.push(this.name)
      let parent = this.parent
      let path = ''
      let creating = false
      try {
        for (const part of parts) {
          if (stop()) return counts
          path += '/' + part
          let id = this.directories.get(path)
          if (!id) {
            creating = true
            id = (await api.createDirectory(this.baseId, part, parent)).id
            creating = false
            this.directories.set(path, id)
          }
          parent = id
        }
        if (stop()) break
        const content = await read(file)
        if (stop()) break
        const result = await api.addFileDocument(this.baseId, file.name, file.type || 'application/octet-stream', content, undefined, parent)
        if (result.skipped) counts.skipped++
        else counts.added++
      } catch (error) {
        if ((error as { code?: string })?.code === 'processing_paused') break
        const message = error instanceof Error ? error.message : String(error)
        if (creating) {
          // A missing acknowledgement may mean the directory exists. Do
          // not replay creation for the next sibling or offer blind resume.
          counts.directoryError = message
          counts.unsent = this.remaining
          return counts
        }
        if (error instanceof OperationUnconfirmed) {
          counts.uncertainFile = file.webkitRelativePath || file.name
          counts.unsent = this.remaining - 1
          // Do not offer to replay a file the server may have accepted.
          this.cursor = this.files.length
          return counts
        }
        if (!counts.firstError) counts.firstError = message
        counts.failed++
      }
      this.cursor++
    }
    return counts
  }
}
