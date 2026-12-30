import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, createReadStream, realpathSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const roles = ['kb', 'web', 'router', 'worker'];
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const locatorPattern = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const releasePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const templates = ['kb.example.json','kb.shared.example.json','web.example.json','chat.example.json','infrastructure.example.json','directory.example.json','roles.example.json','inference/foreground.example.json','inference/manager.example.json','inference/router.example.json'];
const files = ['install.mjs', 'README.md', ...templates.map(file => basename(file)), 'manifest.json', 'compose.yaml', 'inventory.json', 'LICENSE', 'images.tar'];
const activeName = 'deployment.json';

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest('hex')}`;
}

async function atomicJson(path, data) {
  const tmp = `${path}.${randomUUID()}.part`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

function validateManifest(info) {
  if (info?.version !== 1 || !releasePattern.test(info.release ?? '') ||
      !/^(linux|windows)\/(amd64|arm64)$/.test(info.platform ?? '') ||
      !info.images || typeof info.images !== 'object' || Array.isArray(info.images)) throw Error('Invalid release manifest');
  for (const name of Object.keys(info.images)) if (!roles.includes(name)) throw Error(`Unknown release role ${name}`);
  for (const name of roles) {
    if (!info.images[name] || !locatorPattern.test(info.images[name].ref) || !digestPattern.test(info.images[name].id)) {
      throw Error(`A pinned registry reference and immutable image ID are required for ${name}`);
    }
  }
  for (const field of ['composeFile', 'inventoryFile', 'licenseFile']) {
    if (typeof info[field] !== 'string' || !info[field]) throw Error(`Missing release field ${field}`);
    // Validate portable basenames before resolving any path or calling Docker.
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(info[field]) || info[field].endsWith('.')) {
      throw Error(`Invalid release filename for ${field}`);
    }
  }
  if (info.workerStartupSeconds !== undefined && (!Number.isInteger(info.workerStartupSeconds) ||
      info.workerStartupSeconds < 30 || info.workerStartupSeconds > 100000)) throw Error('Invalid worker startup allowance');
  return info;
}

function selectRoles(roleList) {
  const selected = [...new Set(roleList.split(','))];
  if (!selected.length || selected.some(role => !roles.includes(role))) throw Error('Specify roles from kb,web,router,worker');
  return selected;
}

function resolveDocker(executable) {
  const defaults = process.platform === 'win32'
    ? ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe']
    : ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'];
  for (const candidate of executable === undefined ? defaults : [executable]) {
    if (!isAbsolute(candidate)) throw Error('Docker CLI path must be absolute');
    try {
      const file = realpathSync(candidate);
      if (!statSync(file).isFile() || (process.platform === 'win32' && !/\.exe$/i.test(file))) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) throw err;
    }
  }
  throw Error('Docker CLI unavailable. Set DSH_DOCKER_CLI to a trusted absolute executable path.');
}

export function dockerCli(executable = process.env.DSH_DOCKER_CLI, prefixArgs = []) {
  const file = resolveDocker(executable);
  return async (args) => new Promise((resolve, reject) => {
    const child = spawn(file, [...prefixArgs, ...args], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 16 * 1024 * 1024) {
        child.kill();
        reject(Error('Docker command output was too large'));
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', () => reject(Error('Could not launch Docker CLI')));
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8').trim());
      else reject(Error(`Docker ${args[0]} command failed (status ${code ?? 'signal'})`));
    });
  });
}

async function inspect(docker, locator, expected, platform) {
  const output = JSON.parse(await docker(['image', 'inspect', locator]));
  if (!Array.isArray(output) || output.length !== 1 || output[0]?.Id !== expected ||
      `${output[0]?.Os}/${output[0]?.Architecture}` !== platform) throw Error('Docker image identity or platform mismatch');
}

const localImage = id => `dsh-install/${id.slice('sha256:'.length)}`;

async function prepare(docker, manifest, selected, registry) {
  for (const role of selected) {
    const image = manifest.images[role];
    if (registry) await docker(['pull', '--platform', manifest.platform, image.ref]);
    await inspect(docker, registry ? image.ref : image.id, image.id, manifest.platform);
    const alias = localImage(image.id);
    await docker(['image', 'tag', image.id, alias]);
    await inspect(docker, alias, image.id, manifest.platform);
  }
}

async function checkRuntime(docker, platform) {
  const daemon = await docker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}']);
  if (daemon !== platform) throw Error(`Docker daemon platform differs from the release platform ${platform}`);
  await docker(['compose', 'version']);
}

async function packageFiles(manifestPath, target, manifest) {
  const base = dirname(manifestPath);
  await Promise.all([
    copyFile(resolve(base, manifest.composeFile), join(target, 'compose.yaml')),
    copyFile(resolve(base, manifest.inventoryFile), join(target, 'inventory.json')),
    copyFile(resolve(base, manifest.licenseFile), join(target, 'LICENSE')),
  ]);
  await atomicJson(join(target, 'manifest.json'), { ...manifest, composeFile: 'compose.yaml', inventoryFile: 'inventory.json', licenseFile: 'LICENSE' });
}

export async function exportBundle(docker, manifestPath, outputDir) {
  const manifest = validateManifest(await readJson(manifestPath));
  await checkRuntime(docker, manifest.platform);
  for (const role of roles) await inspect(docker, manifest.images[role].ref, manifest.images[role].id, manifest.platform);
  await prepare(docker, manifest, roles, false);
  await mkdir(outputDir);
  try {
    await packageFiles(manifestPath, outputDir, manifest);
    await Promise.all([
      copyFile(fileURLToPath(import.meta.url),join(outputDir,'install.mjs')),
      copyFile(fileURLToPath(new URL('README.md',import.meta.url)),join(outputDir,'README.md')),
      ...templates.map(file=>copyFile(fileURLToPath(new URL('../'+file,import.meta.url)),join(outputDir,basename(file))))
    ]);
    const images = [...new Set(roles.map(role => localImage(manifest.images[role].id)))];
    await docker(['image', 'save', '--output', join(outputDir, 'images.tar'), ...images]);
    const checksums = Object.fromEntries(await Promise.all(files.map(async name => [name, await sha256(join(outputDir, name))])));
    const index = join(outputDir, 'checksums.json');
    await atomicJson(index, { version: 1, checksums });
    return { release: manifest.release, index: await sha256(index), directory: outputDir };
  } catch (err) {
    await rm(outputDir, { recursive: true, force: true });
    throw err;
  }
}

export async function verifyBundle(bundleDir, expected) {
  const indexPath = join(bundleDir, 'checksums.json');
  if (!digestPattern.test(expected ?? '') || await sha256(indexPath) !== expected) throw Error('Offline checksum index differs from the trusted digest');
  const index = await readJson(indexPath);
  if (index?.version !== 1 || !index.checksums || Object.keys(index.checksums).length !== files.length) throw Error('Invalid offline checksum index');
  for (const name of files) {
    const path = join(bundleDir, name);
    if (!digestPattern.test(index.checksums[name] ?? '') || await sha256(path) !== index.checksums[name]) {
      throw Error(`Offline file verification failed for ${name}`);
    }
  }
  const manifest = validateManifest(await readJson(join(bundleDir, 'manifest.json')));
  if (manifest.composeFile !== 'compose.yaml' || manifest.inventoryFile !== 'inventory.json' || manifest.licenseFile !== 'LICENSE') {
    throw Error('Offline manifest must reference the verified local files');
  }
  return manifest;
}

async function exclusive(stateDir, action) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, 'lock');
  await mkdir(lock).catch(err => {
    if (err.code === 'EEXIST') throw Error('An installer transaction already owns the state directory');
    throw err;
  });
  try { return await action(); } finally { await rm(lock, { recursive: true }); }
}

function validateSelection(selection) {
  if (typeof selection?.project !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(selection.project) ||
      typeof selection.projectDir !== 'string' || !isAbsolute(selection.projectDir) ||
      !Array.isArray(selection.roles) || !selection.roles.length || selection.roles.some(role => !roles.includes(role))) {
    throw Error('Invalid Compose project configuration');
  }
}

// A previous release may already have been pruned. Reject links at every
// existing snapshot component before reading its manifest or passing it to Compose.
async function checkSnapshotPath(path, directory) {
  const entry = await lstat(path).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (entry && !(directory ? entry.isDirectory() : entry.isFile())) throw Error('Unsafe deployment snapshot path');
}

async function loadState(stateDir) {
  let state;
  await checkSnapshotPath(join(stateDir, 'releases'), true);
  await checkSnapshotPath(join(stateDir, activeName), false);
  try { state = await readJson(join(stateDir, activeName)); } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw Error('Invalid deployment state');
  for (const deployment of [state.active, state.previous, state.pending]) {
    if (deployment == null) continue;
    const directory = deployment.directory;
    if (typeof directory !== 'string' || !/^releases\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(directory.split(sep).join('/')) ||
        directory.endsWith('.')) throw Error('Invalid deployment directory');
    validateSelection(deployment);
    const target = join(stateDir, directory);
    await checkSnapshotPath(target, true);
    await Promise.all(['manifest.json', 'compose.yaml', 'images.override.json'].map(name => checkSnapshotPath(join(target, name), false)));
  }
  return state;
}

function composeArgs(stateDir, deployment, useProfiles = true) {
  const releaseDir = join(stateDir, deployment.directory);
  return ['compose', '--project-name', deployment.project, '--project-directory', deployment.projectDir,
    '--file', join(releaseDir, 'compose.yaml'), '--file', join(releaseDir, 'images.override.json'),
    ...(useProfiles ? deployment.roles.flatMap(role => ['--profile', role]) : [])];
}

async function activate(docker, stateDir, deployment) {
  const record = validateManifest(await readJson(join(stateDir, deployment.directory, 'manifest.json')));
  for (const role of deployment.roles) {
    const { id } = record.images[role];
    await inspect(docker, localImage(id), id, record.platform);
  }
  const timeout = deployment.roles.includes('worker') ? (record.workerStartupSeconds ?? 3700) + 120 : 120;
  await docker([...composeArgs(stateDir, deployment), 'up', '--detach', '--wait', '--wait-timeout', String(timeout), '--no-build', '--pull', 'never', '--remove-orphans', ...deployment.roles]);
}

async function configureRelease(stateDir, manifestPath, manifest, selection, current) {
  const directory = `releases/${manifest.release}-${randomUUID()}`;
  const target = join(stateDir, directory);
  const releases = join(stateDir, 'releases');
  await mkdir(releases, { recursive: true, mode: 0o700 });
  await checkSnapshotPath(releases, true);
  await mkdir(target, { mode: 0o700 });
  try {
    await packageFiles(manifestPath, target, manifest);
    const services = Object.fromEntries(Object.entries(manifest.images).map(([role, image]) => [role, { image: localImage(image.id), pull_policy: 'never' }]));
    services.worker.healthcheck = { start_period: String(manifest.workerStartupSeconds ?? 3700) + 's' };
    await atomicJson(join(target, 'images.override.json'), { services });
    if (current && (current.projectDir !== selection.projectDir || current.project !== selection.project)) {
      throw Error('Use the same Compose project identity and directory for upgrades');
    }
    return { directory, release: manifest.release, project: selection.project, projectDir: selection.projectDir, roles: selection.roles };
  } catch (err) {
    await rm(target, { recursive: true, force: true });
    throw err;
  }
}

async function revertActivation(docker, stateDir, current, attempted) {
  if (current) {
    const removed = attempted.roles.filter(role => !current.roles.includes(role));
    if (removed.length) await docker([...composeArgs(stateDir, attempted), 'stop', ...removed]);
    await activate(docker, stateDir, current);
  } else await docker([...composeArgs(stateDir, attempted), 'down']);
}

export async function install(docker, source, stateDir, selection, expectedBundleDigest) {
  validateSelection(selection);
  if (!(await stat(selection.projectDir)).isDirectory()) throw Error('Compose project directory must exist');
  const offline = expectedBundleDigest !== undefined;
  const manifestPath = offline ? join(source, 'manifest.json') : source;
  const manifest = offline ? await verifyBundle(source, expectedBundleDigest) : validateManifest(await readJson(manifestPath));
  if(manifest.reserveBytes!==undefined){
    if(!Number.isSafeInteger(manifest.reserveBytes)||manifest.reserveBytes<0)throw Error('Invalid minimum disk reserve');
    const {bavail,bsize}=await statfs(selection.projectDir,{bigint:true});
    if(bavail*bsize<BigInt(manifest.reserveBytes))throw Error('Insufficient project disk space');
  }
  return exclusive(stateDir, async () => {
    const state = await loadState(stateDir);
    if (state.pending) throw Error('An incomplete activation needs recovery');
    await checkRuntime(docker, manifest.platform);
    if (offline) await docker(['image', 'load', '--input', join(source, 'images.tar')]);
    await prepare(docker, manifest, selection.roles, !offline);
    const deployment = await configureRelease(stateDir, manifestPath, manifest, selection, state.active ?? state.previous);
    return transition(docker, stateDir, state, deployment);
  });
}

async function transition(docker, stateDir, state, deployment) {
  const pathname = join(stateDir, activeName);
  if (state.active && (state.active.project !== deployment.project || state.active.projectDir !== deployment.projectDir)) {
    throw Error('Deployment project identity changed');
  }
  await atomicJson(pathname, { ...state, pending: deployment });
  try {
    const obsolete = state.active?.roles.filter(role => !deployment.roles.includes(role)) ?? [];
    if (obsolete.length) await docker([...composeArgs(stateDir, state.active), 'stop', ...obsolete]);
    await activate(docker, stateDir, deployment);
    await atomicJson(pathname, { active: deployment, previous: state.active });
    return deployment;
  } catch (err) {
    try {
      await revertActivation(docker, stateDir, state.active, deployment);
      await atomicJson(pathname, state);
    } catch { throw Error('Activation failed and recovery is pending'); }
    throw Error('Activation failed and prior service state was restored', { cause: err });
  }
}

export async function rollback(docker, stateDir) {
  return exclusive(stateDir, async () => {
    const state = await loadState(stateDir);
    if (state.pending) {
      await revertActivation(docker, stateDir, state.active, state.pending);
      delete state.pending;
      await atomicJson(join(stateDir, activeName), state);
      return state.active ?? null;
    }
    if (!state.previous) throw Error('No previous release is available');
    return transition(docker, stateDir, state, state.previous);
  });
}

export async function uninstall(docker, stateDir) {
  return exclusive(stateDir, async () => {
    const state = await loadState(stateDir);
    if (state.pending) throw Error('Recover the interrupted activation before uninstalling');
    if (!state.active) return { removed: false };
    await docker([...composeArgs(stateDir, state.active), 'down']);
    await atomicJson(join(stateDir, activeName), { previous: state.active });
    return { removed: true, release: state.active.release };
  });
}

export async function probe(docker, stateDir) {
  const state = await loadState(stateDir);
  if (!state.active || state.pending) throw Error('No settled active deployment');
  const output = await docker([...composeArgs(stateDir, state.active), 'ps', '--all', '--format', 'json', ...state.active.roles]);
  let rows;
  try { rows = JSON.parse(output || '[]'); } catch { rows = output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  if (!Array.isArray(rows)) rows = [rows];
  const services = Object.fromEntries(state.active.roles.map(role => {
    const instances = rows.filter(row => row.Service === role);
    const ready = instances.length > 0 && instances.every(row => row.State === 'running' && (row.Health === 'healthy' || row.Health === '' || row.Health == null));
    return [role, { ready, instances: instances.length }];
  }));
  return { release: state.active.release, ready: Object.values(services).every(service => service.ready), services };
}

async function cli(argv) {
  const [command, ...args] = argv;
  const at = index => resolve(args[index]);
  if (command === 'verify' && args.length === 2) return verifyBundle(at(0), args[1]);
  if (command === 'export' && args.length === 2) return exportBundle(dockerCli(), at(0), at(1));
  if ((command === 'install' && args.length === 5) || (command === 'import' && args.length === 6)) {
    return install(dockerCli(), at(0), at(1), { roles: selectRoles(args[2]), project: args[3], projectDir: at(4) }, args[5]);
  }
  if (command === 'rollback' && args.length === 1) return rollback(dockerCli(), at(0));
  if (command === 'uninstall' && args.length === 1) return uninstall(dockerCli(), at(0));
  if (command === 'probe' && args.length === 1) {
    const result = await probe(dockerCli(), at(0));
    if (!result.ready) process.exitCode = 1;
    return result;
  }
  throw Error(`Usage: ${basename(process.argv[1])} export MANIFEST BUNDLE | verify BUNDLE INDEX_SHA256 | install MANIFEST STATE ROLES PROJECT PROJECT_DIR | import BUNDLE STATE ROLES PROJECT PROJECT_DIR INDEX_SHA256 | probe STATE | rollback STATE | uninstall STATE`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
