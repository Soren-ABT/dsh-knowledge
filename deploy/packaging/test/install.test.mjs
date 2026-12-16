import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dockerCli, exportBundle, install, probe, rollback, uninstall, verifyBundle } from '../install.mjs';

const names = ['kb', 'web', 'router', 'worker'];
const fake = fileURLToPath(new URL('./fake-docker.mjs', import.meta.url));
const sha = value => `sha256:${String(value).repeat(64)}`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-packaging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, 'project with spaces');
  await mkdir(projectDir);
  const marker = join(projectDir, 'persistent.json');
  const data = '{"document":"preserved"}';
  await writeFile(marker, data);
  const stateDir = join(root, 'installer');
  const fakeState = join(root, 'docker.json');
  const docker = dockerCli(process.execPath, [fake, fakeState]);
  const state = { registry: {}, images: {}, calls: [], running: {} };
  const get = async () => JSON.parse(await readFile(fakeState));
  const save = async value => writeFile(fakeState, JSON.stringify(value));
  await writeFile(join(root, 'compose.yml'), '{"services":{}}');
  await writeFile(join(root, 'licenses.json'), '{"notice":"fixture"}');
  await writeFile(join(root, 'COPYING'), 'license fixture');
  const releases = [];
  for (const [index, release] of ['r1', 'r2', 'r3'].entries()) {
    const file = join(root, `${release}.json`);
    const images = Object.fromEntries(names.map((name, role) => {
      const ref = `registry.example/dsh-${name}@${sha((index + 1).toString())}`;
      const id = sha((index * 4 + role + 1).toString(16));
      state.registry[ref] = id;
      state.images[ref] = state.images[id] = id;
      return [name, { ref, id }];
    }));
    await writeFile(file, JSON.stringify({ version: 1, release, platform: 'linux/amd64', composeFile: 'compose.yml', licenseFile: 'COPYING', inventoryFile: 'licenses.json', images }));
    releases.push(file);
  }
  await save(state);
  return { docker, releases, stateDir, get, save, marker, data, root, selection: { project: 'dsh-test', projectDir, roles: ['kb', 'router'] } };
}

test('registry install, profile upgrade, failed activation recovery, rollback and uninstall preserve data', async t => {
  const f = await fixture(t);
  const { docker, releases, stateDir, selection } = f;
  await install(docker, releases[0], stateDir, selection);
  assert.deepEqual(await probe(docker, stateDir), { release: 'r1', ready: true, services: { kb: { ready: true, instances: 1 }, router: { ready: true, instances: 1 } } });
  await install(docker, releases[1], stateDir, { ...selection, roles: ['kb', 'web'] });
  assert.equal((await probe(docker, stateDir)).release, 'r2');
  const broken = await f.get();
  broken.failAlias = `dsh-install/${'9'.repeat(64)}`;
  await f.save(broken);
  await assert.rejects(install(docker, releases[2], stateDir, selection), /prior service state was restored/);
  assert.equal((await probe(docker, stateDir)).release, 'r2');
  assert.deepEqual(Object.keys((await f.get()).running), ['kb', 'web']);
  assert.equal((await rollback(docker, stateDir)).release, 'r1');
  assert.equal((await probe(docker, stateDir)).release, 'r1');
  const unhealthy = await f.get();
  unhealthy.unhealthy = true;
  await f.save(unhealthy);
  assert.equal((await probe(docker, stateDir)).ready, false);
  assert.deepEqual(await uninstall(docker, stateDir), { removed: true, release: 'r1' });
  assert.deepEqual(Object.keys((await f.get()).running), []);
  assert.equal(await readFile(f.marker, 'utf8'), f.data);
  const commands = (await f.get()).calls;
  assert(commands.some(command => command.includes('--pull') && command.includes('never')));
  assert(commands.every(command => !command.includes('--volumes') && !command.includes('--rmi')));
});

test('offline export verifies every file and imports without a registry pull', async t => {
  const f = await fixture(t);
  const output = join(f.root, 'offline bundle');
  const result = await exportBundle(f.docker, f.releases[0], output);
  assert.equal((await verifyBundle(output, result.index)).release, 'r1');
  await assert.rejects(verifyBundle(output, sha('f')), /trusted digest/);
  const offlineInstaller = await readFile(join(output,'install.mjs'),'utf8');
  assert.match(offlineInstaller,/verifyBundle/);
  assert.equal(JSON.parse(await readFile(join(output,'kb.example.json'),'utf8')).knowledge.authMode,'local');
  const fakeEmpty = await f.get();
  fakeEmpty.registry = {};
  fakeEmpty.images = {};
  fakeEmpty.calls = [];
  await f.save(fakeEmpty);
  await install(f.docker, output, f.stateDir, f.selection, result.index);
  assert.equal((await probe(f.docker, f.stateDir)).ready, true);
  const calls = (await f.get()).calls;
  assert(calls.some(command => command[0] === 'image' && command[1] === 'load'));
  assert(calls.every(command => command[0] !== 'pull'));
  await writeFile(join(output, 'images.tar'), 'corrupted');
  await assert.rejects(install(f.docker, output, f.stateDir, f.selection, result.index), /images.tar/);
  assert.deepEqual((await f.get()).calls, calls);
});

test('project disk reserve is checked before activating a release',async t=>{
 const f=await fixture(t);
 const file=f.releases[0];
 await writeFile(file,JSON.stringify({...JSON.parse(await readFile(file)),reserveBytes:Number.MAX_SAFE_INTEGER}));
 await assert.rejects(install(f.docker,file,f.stateDir,f.selection),/Insufficient project disk/);
 assert.deepEqual((await f.get()).calls,[]);
});

test('cold worker grace and Compose wait come from the selected release',async t=>{
 const f=await fixture(t)
 const file=f.releases[0]
 await writeFile(file,JSON.stringify({...JSON.parse(await readFile(file)),workerStartupSeconds:5000}))
 await install(f.docker,file,f.stateDir,{...f.selection,roles:['worker']})
 const cmd=(await f.get()).calls.find(args=>args.includes('--wait-timeout'))
 assert.equal(cmd[cmd.indexOf('--wait-timeout')+1],'5120')
 const override=JSON.parse(await readFile(cmd[cmd.lastIndexOf('--file')+1]))
 assert.equal(override.services.worker.healthcheck.start_period,'5000s')
})
