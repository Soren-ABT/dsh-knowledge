import { execFile } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import program from './math-runner.py?raw'

type Values = Record<string, number>

// Only this fixed calculator runs in the child. The proposed Python math
// is data on stdin. It has no API for host files, modules, network or shell.
function calculate(script: string, variables: Values, signal: AbortSignal): Promise<{ output: number[]; variables: Values }> {
  signal.throwIfAborted()
  if (!script.trim() || script.length > 4096) throw Error('Use a short numeric calculation.')
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32'
    const child = execFile(windows ? 'python.exe' : 'python3', ['-I', '-S', '-c', program], {
      env: windows ? { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } : { PATH: '/usr/bin:/bin:/usr/local/bin' },
      signal, timeout: 2500, maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, stdout) => {
      if (signal.aborted) return reject(signal.reason)
      if (error) return reject(new Error(error.code === 'ENOENT' ? 'Python 3 is unavailable.' :
        'Use numeric Python expressions, assignments, basic math functions and print only.'))
      try { resolve(JSON.parse(stdout)) } catch { reject(new Error('No calculation result.')) }
    })
    child.stdin?.on('error', () => {}).end(JSON.stringify({ script, variables }))
  })
}

// One Harness profile per reader. A folder is virtual and dies with the
// Session object. No path supplied by the model is passed to the OS.
export class MathScratch {
  private readonly folders = new Map<object, Map<string, string>>()
  private bytes = 0
  constructor(private readonly limit = 1024 ** 3) {}

  remove(session: object) {
    for (const [name, data] of this.folders.get(session) ?? []) this.bytes -= Buffer.byteLength(name + data)
    this.folders.delete(session)
  }

  async run(session: object, script: string, file: string | undefined, signal: AbortSignal) {
    if (file !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(file)) throw Error('Choose a simple scratch name.')
    let folder = this.folders.get(session)
    if (!folder) this.folders.set(session, folder = new Map())
    const previous = file && folder.get(file)
    const result = await calculate(script, previous ? JSON.parse(previous) : {}, signal)
    signal.throwIfAborted()
    if (file) {
      if (this.folders.get(session) !== folder || folder.get(file) !== previous) throw Error('Scratch state changed.')
      const data = JSON.stringify(result.variables)
      const size = this.bytes + Buffer.byteLength(file + data) - (previous ? Buffer.byteLength(file + previous) : 0)
      if (size > this.limit || data.length > 32768) throw Error('Calculation scratch limit reached.')
      folder.set(file, data)
      this.bytes = size
    }
    return result.output.join('\n') || (file ? 'Saved numeric variables.' : 'Use print to show a result.')
  }
}

export function registerMath(ctx: Context) {
  const scratch = new MathScratch()
  ctx.on('session/disposed', session => scratch.remove(session))
  ctx.tools.register(defineTool({
    name: 'knowledge_math',
    description: 'Calculate with verified inputs. Numeric Python subset with assignments, print, abs, min, max, sum, mean, median, round, sqrt and log. No imports or external access.',
    parameters: { script: { type: 'string', required: true },
      scratch: { type: 'string', description: 'Optional short name to load and save numeric variables for this chat.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw Error('Calculations require a chat.')
      return { text: await scratch.run(exec.agent.session, args.script, args.scratch, exec.signal) }
    },
  }))
}
