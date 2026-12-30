import { build } from 'esbuild'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

function extraReactNodePaths() {
  if (existsSync('node_modules/react') && existsSync('node_modules/react-dom')) return []
  const pnpmDir = resolve('../dsh/node_modules/.pnpm')
  if (!existsSync(pnpmDir)) return []
  const entries = readdirSync(pnpmDir)
  const paths = []
  const reactDir = entries.find((name) => /^react@19\./.test(name)) ?? entries.find((name) => /^react@/.test(name))
  const reactDomDir = entries.find((name) => /^react-dom@19\./.test(name)) ?? entries.find((name) => /^react-dom@/.test(name))
  if (reactDir) paths.push(join(pnpmDir, reactDir, 'node_modules'))
  if (reactDomDir) paths.push(join(pnpmDir, reactDomDir, 'node_modules'))
  return paths
}

await build({
  entryPoints: ['deploy/portal.jsx'],
  outfile: 'deploy/dist/portal.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  jsx: 'automatic',
  minify: true,
  nodePaths: extraReactNodePaths(),
  define: { 'process.env.NODE_ENV': '"production"' },
})
