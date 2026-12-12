#!/bin/sh
# Install the packed knowledge plugin into a DSH profile with the build
# approvals already in place. One command, no interactive prompts.
set -eu

PROFILE=${1-${DSH_KB_PROFILE:-knowledge}}
case "$PROFILE" in
  ''|.*|-*|*[!A-Za-z0-9._-]*) echo "Invalid DSH profile name" >&2; exit 1 ;;
esac
if [ "$#" -gt 2 ]; then echo "Expected a profile and at most one archive" >&2; exit 1; fi
if [ "$#" -ge 2 ]; then
  TARBALL=$2
else
  TARBALL=$(ls -t dsh-knowledge-*.tgz 2>/dev/null | head -1 || true)
fi
if [ -z "${TARBALL:-}" ] || [ ! -f "$TARBALL" ]; then
  echo "usage: $0 [profile] [/absolute/path/dsh-knowledge-<version>.tgz]" >&2
  echo "Archive missing: ${TARBALL:-no archive selected}" >&2
  exit 1
fi
case $TARBALL in /*) ;; *) TARBALL=./$TARBALL ;; esac
TARBALL=$(cd "$(dirname "$TARBALL")" && pwd)/$(basename "$TARBALL")

# Check the selected build before changing the profile. Keep the exact file
# inventory for the post-install comparison, even on same-version upgrades.
command -v tar >/dev/null || { echo "The installer requires tar" >&2; exit 1; }
REVIEW=$(mktemp -d)
cleanup_review() {
  node -e 'require("node:fs").rmSync(process.argv[1], {recursive:true,force:true})' "$REVIEW"
}
trap cleanup_review EXIT
node - "$TARBALL" "$REVIEW" <<'JS'
const fs = require('node:fs')
const bytes = fs.readFileSync(process.argv[2])
const digest = require('node:crypto').createHash('sha256').update(bytes).digest('hex')
if (process.env.KB_ARCHIVE_SHA256 !== undefined && digest !== process.env.KB_ARCHIVE_SHA256) {
  throw new Error('Archive differs from the verified SHA-256')
}
const dir = process.argv[3]
require('node:child_process').execFileSync('tar', ['-xzf', '-', '-C', dir], { input: bytes })
if (JSON.parse(fs.readFileSync(dir + '/package/package.json', 'utf8')).name !== 'dsh-knowledge') {
  throw new Error('Expected a dsh-knowledge package archive')
}
JS

DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
PROFILE_DIR=$DSH_HOME_DIR/profiles/$PROFILE
# Check both path components before creating anything beneath them.
for item in "$DSH_HOME_DIR/profiles" "$PROFILE_DIR" "$PROFILE_DIR/package.json" "$PROFILE_DIR/pnpm-workspace.yaml"; do
  if [ -L "$item" ]; then echo "Refusing a symlinked profile or configuration" >&2; exit 1; fi
done
mkdir -p "$PROFILE_DIR"

# Preserve an existing profile's packages, settings, comments and other
# plugins' decisions. Fail before installation on a conflicting explicit choice.
node - "$PROFILE_DIR/pnpm-workspace.yaml" <<'JS'
const fs = require('node:fs')
const file = process.argv[2]
const policy = new Map([['esbuild', true], ['onnxruntime-node', true], ['protobufjs', true], ['sharp', true], ['tesseract.js', false]])
const exists = fs.existsSync(file)
const previous = exists ? fs.readFileSync(file, 'utf8') : 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n'
const newline = previous.includes('\r\n') ? '\r\n' : '\n'
const lines = previous.split(/\r?\n/)
const at = lines.findIndex(line => /^allowBuilds:\s*(?:#.*)?$/.test(line))
const unsupported = () => { throw new Error('Merge the required build decisions into this profile manually. The workspace was left unchanged.') }
if (lines.some((line, i) => i !== at && (/^\s*["']?allowBuilds["']?\s*:/.test(line) ||
    /^(?:---|\.\.\.|[{[]|<<:)/.test(line)))) unsupported()
let end = at + 1
let indent
const seen = new Set()
if (at >= 0) {
  for (; end < lines.length; end++) {
    const line = lines[end]
    if (/^\s*(?:#.*)?$/.test(line)) continue
    if (!/^\s/.test(line)) break
    const entry = /^( +)(["']?)([\w@./+-]+)\2:\s*(true|false)\s*(?:#.*)?$/.exec(line)
    if (!entry || (indent && indent !== entry[1]) || seen.has(entry[3])) unsupported()
    indent = entry[1]
    const name = entry[3]
    seen.add(name)
    // A package-wide decision can overlap a version-qualified one.
    // Leave precedence to the operator, regardless of entry order.
    const separator = name.indexOf('@', 1)
    if (separator > 0 && policy.has(name.slice(0, separator))) unsupported()
    if (policy.has(name) && String(policy.get(name)) !== entry[4]) unsupported()
  }
}
for (const name of seen) policy.delete(name)
if (policy.size) {
  const rows = [...policy].map(([name, approved]) => (indent ?? '  ') + name + ': ' + approved)
  if (at < 0) lines.push('allowBuilds:', ...rows)
  else lines.splice(at + 1, 0, ...rows)
  const temp = file + '.kb-' + require('node:crypto').randomUUID()
  const mode = exists ? fs.statSync(file).mode & 0o777 : 0o600
  fs.writeFileSync(temp, lines.join(newline).replace(/(?:\r?\n)*$/, newline), { flag: 'wx', mode })
  try { fs.renameSync(temp, file) } finally { fs.rmSync(temp, { force: true }) }
}
JS

dsh plugin --profile "$PROFILE" add "$TARBALL"

# The plugin needs the web bundle to render its sidebar panel.
node - "$PROFILE_DIR/package.json" "$REVIEW/package" <<'JS'
const fs = require('node:fs')
const file = process.argv[2]
if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error('Expected a regular profile manifest')
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
// A successful CLI exit alone cannot confirm which package was added.
const name = 'dsh-knowledge'
if (typeof pkg.dependencies?.[name] !== 'string' || !pkg.dependencies[name].trim()) {
  throw new Error('Missing dsh-knowledge dependency in profile')
}
const path = require('node:path')
const root = fs.realpathSync(path.join(path.dirname(file), 'node_modules', name))
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
if (manifest.name !== name) throw new Error('Installed package is not dsh-knowledge')
const entry = require('node:module').createRequire(path.resolve(file)).resolve(name + '/knowledge')
if (!fs.realpathSync(entry).startsWith(root + path.sep) || !fs.statSync(entry).isFile()) {
  throw new Error('Invalid dsh-knowledge/knowledge entry')
}
const reviewed = process.argv[3]
for (const relative of fs.readdirSync(reviewed, { recursive: true })) {
  const source = path.join(reviewed, relative)
  const target = path.join(root, relative)
  const stat = fs.lstatSync(source)
  if (stat.isDirectory()) continue
  if (!stat.isFile() || !fs.lstatSync(target).isFile() || !fs.readFileSync(source).equals(fs.readFileSync(target))) {
    throw new Error('Installed file differs from the selected archive: ' + relative)
  }
}
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
if (pkg.dsh.profile.bundles !== undefined && !Array.isArray(pkg.dsh.profile.bundles)) throw new Error('Invalid profile bundles')
const bundles = new Set(pkg.dsh.profile.bundles || [])
bundles.add('@deepseek-ai/dsh-base')
bundles.add('@deepseek-ai/dsh-web-app')
bundles.add('dsh-knowledge')
pkg.dsh.profile.bundles = [...bundles]
const temp = file + '.' + require('node:crypto').randomUUID() + '.tmp'
const mode = fs.statSync(file).mode & 0o777
const fd = fs.openSync(temp, 'wx', mode)
try {
  try { fs.writeFileSync(fd, JSON.stringify(pkg, null, 2) + '\n'); fs.fsyncSync(fd) }
  finally { fs.closeSync(fd) }
  fs.renameSync(temp, file)
} finally { fs.rmSync(temp, { force: true }) }
const installed = JSON.parse(fs.readFileSync(file, 'utf8')).dsh?.profile?.bundles
if (!Array.isArray(installed) || [...bundles].some(name => !installed.includes(name))) throw new Error('Profile bundles were not saved')
JS

echo "installed dsh-knowledge into profile '$PROFILE'"
echo "start it with: dsh --profile $PROFILE"
echo "optional local models: bash scripts/setup-local-embeddings.sh"
