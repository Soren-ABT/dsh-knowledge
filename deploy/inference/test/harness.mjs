import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startManager } from '../manager.mjs';
import { startRouter } from '../router.mjs';
import { localOrigin } from '../http.mjs';

const engine = fileURLToPath(new URL('./fixture-engine.mjs', import.meta.url));
export const head = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const rigOrigin = port => `http://127.0.0.1:${port}`;
export const post = (url, token, body, options = {}) => fetch(url, { method: 'POST', headers: head(token), body: JSON.stringify(body), ...options, signal: options.signal ?? AbortSignal.timeout(7000) });

async function ports(count) {
  const servers = Array.from({ length: count }, () => createServer());
  await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  const selected = servers.map(server => server.address().port);
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  return selected;
}

export async function until(fn, timeout = 4000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(15);
  }
  throw Error('Fixture state did not converge');
}

export async function fixture(t, config = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'inference-pool-'));
  const runtime = [];
  t.after(async () => {
    for (const value of runtime.reverse()) await value.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const secret = async name => {
    const value = `${name}-${createHash('sha256').update(`${folder}:${name}`).digest('hex')}`;
    const file = join(folder, `${name}.key`);
    await writeFile(file, value, { mode: 0o600 });
    return { file, value };
  };
  const admin = await secret('admin');
  const client = await secret('client');
  const statusOnly = await secret('status');
  const first = { enroll: await secret('first-enroll'), control: await secret('first-control') };
  const second = { enroll: await secret('second-enroll'), control: await secret('second-control') };
  const ghost = { enroll: await secret('ghost-enroll'), control: await secret('ghost-control') };
  const [firstPort, secondPort, firstEngine, secondEngine, extraEngine, secondExtraEngine, ghostPort] = await ports(7);
  const role = (value, port) => ({ origin: rigOrigin(port), hostId: `host-${port}`, enrollmentSecret: value.enroll, controlSecret: value.control });
  const router = await startRouter({ port: 0, adminSecret: admin, statusSecret: statusOnly, callers: { harness: { secret: client, background: true } },
    managers: { first: role(first, firstPort), second: role(second, secondPort), ghost: role(ghost, ghostPort) },
    fallbacks: { large: ['small'] }, limits: { heartbeatTimeoutMs: 450, fallbackAfterMs: 40, queueTimeoutMs: 3000, activePerUser: 1,
      queuePerUser: 2, backgroundSlots: 1, ...config.limits } });
  runtime.push(router);
  const address = localOrigin(router.server);
  const profile = async (name, model, revision, details = {}) => {
    const file = join(folder, `${name}.weights`);
    await writeFile(file, name);
    const sha256 = createHash('sha256').update(name).digest('hex');
    return { executable: process.execPath, args: [engine, '{port}', '{modelPath}', '{model}'], model, revision,
      contextTokens: 4096, kvTokens: 4096, slots: 1, capabilities: [], promptCacheDisabled: true,
      engine: 'simulation', asset: { file, sha256, bytes: Buffer.byteLength(name) }, ...details };
  };
  const profiles = {
    large: await profile('large-v1', 'large', 'v1', { contextTokens: 32768, kvTokens: 32768, capabilities: ['tools', 'research', 'vision'], imageTokens: 1024 }),
    alternate: await profile('large-v2', 'large', 'v2', { contextTokens: 32768, kvTokens: 32768 }),
    invalid: await profile('invalid', 'large', 'v3', { asset: { file: join(folder, 'invalid.weights'), sha256: 'a'.repeat(64), bytes: 7 } }),
    broken: await profile('bad-engine', 'large', 'v4'),
    small: await profile('small-v1', 'small', 'v1'),
  };
  const managerConfig = (id, credentials, port, enginePort, model) => ({ id, port, routerOrigin: address, stateDir: join(folder, id),
    enrollmentSecret: credentials.enroll, controlSecret: credentials.control, profiles, allowSimulation: true, simulatedDevices: ['gpu0', 'gpu1'],
    workers: [{ id: 'slot', profile: model, port: enginePort, devices: ['gpu0'] }],
    heartbeatMs: 60, retryBaseMs: 50, warmTimeoutMs: 1000, drainTimeoutMs: 1200, stageTimeoutMs: 700, ...config.manager });
  const firstConfig = managerConfig('first', first, firstPort, firstEngine, 'large');
  const secondConfig = managerConfig('second', second, secondPort, secondEngine, config.secondProfile ?? 'small');
  const adminAction = (id, action, body = {}) => post(`${address}/v1/workers/${id}/slot/${action}`, admin.value, body);
  const status = async () => (await fetch(`${address}/v1/pool`, { headers: head(admin.value), signal: AbortSignal.timeout(3000) })).json();
  const state = async id => (await status()).managers.find(value => value.id === id)?.workers[0];
  const register = async config => {
    const manager = await startManager(config);
    runtime.push(manager);
    return manager;
  };
  const request = (user, text = 'complete', options = {}) => post(`${address}/v1/chat/completions`, client.value, {
    model: 'large', messages: [{ role: 'user', content: text }], stream: true, ...options.body,
  }, { headers: { ...head(client.value), 'x-inference-user': user, ...options.headers }, signal: options.signal ?? AbortSignal.timeout(7000) });
  return { runtime, first, second, ghost, address, folder, client, statusOnly, request, status, state, register, firstConfig, secondConfig, adminAction, extraEngine, secondExtraEngine,
    waitReady: id => until(async () => (await state(id))?.state === 'ready') };
}

export async function firstEvent(response) {
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  return {
    text: Buffer.from(first.value).toString(),
    async end() {
      const chunks = [first.value];
      while (true) {
        const result = await reader.read();
        if (result.done) return Buffer.concat(chunks).toString();
        chunks.push(result.value);
      }
    },
  };
}
