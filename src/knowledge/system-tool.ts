import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

type SystemTool = 'tesseract' | 'pdftoppm' | 'nvidia-smi'

// The service's working directory and PATH may contain user files. Only
// search system locations, or use an operator's explicit executable path.
export function systemTool(tool: SystemTool, env = process.env): string {
  const key = 'DSH_KNOWLEDGE_' + tool.toUpperCase().replace('-', '_') + '_PATH'
  const override = env[key]?.trim()
  const windows = process.platform === 'win32'
  const programFiles = env.ProgramFiles || 'C:\\Program Files'
  const locations = windows
    ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), join(programFiles, 'Tesseract-OCR'),
        join(programFiles, 'poppler', 'Library', 'bin'), join(programFiles, 'NVIDIA Corporation', 'NVSMI')]
    : ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', '/usr/lib/wsl/lib']
  const candidates = override ? [override] : locations.map(dir => join(dir, windows ? tool + '.exe' : tool))
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (windows && !/^[a-z]:[\\/].*\.exe$/i.test(candidate))) continue
    try {
      const path = realpathSync(candidate)
      if (!statSync(path).isFile()) continue
      accessSync(path, windows ? constants.F_OK : constants.X_OK)
      return path
    } catch { /* Try the next system location. */ }
  }
  throw new Error('Cannot locate ' + tool + '. Set ' + key + ' to its absolute executable path.')
}
