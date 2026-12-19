import { access } from 'node:fs/promises'

// Published tarballs already contain these bundles and omit the source tree.
const build = new URL('../build.mjs', import.meta.url)
const hasBuild = await access(build).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error
  return false
})
if (hasBuild) await import(build.href)
else {
  for (const path of ['lib/index.js', 'lib/knowledge/index.js', 'lib/client.js']) {
    await access(new URL(`../${path}`, import.meta.url))
  }
}
