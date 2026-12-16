import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { claimForOcr } from '../gpu-handoff.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { localOrigin } from '../http.mjs';
import { fixture, firstEvent, head, post, until } from './harness.mjs';

test('a shared GPU drains its current stream, yields to OCR and rejoins after OCR releases it', async t => {
  const app = await fixture(t, { secondProfile: 'large' });
  const lock = join(app.folder, 'device.sqlite');
  app.firstConfig.workers[0].ocrLockPath = lock;
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const held = await firstEvent(await app.request('reader', 'hold'));
  const claim = claimForOcr(lock, AbortSignal.timeout(8000));
  await until(async () => (await app.state('first'))?.state === 'draining');
  assert.match(await held.end(), /\[DONE\]/);
  const release = await claim;
  try {
    await app.register(app.secondConfig);
    await app.waitReady('second');
    assert.equal((await app.state('first')).state, 'draining');
    assert.match(await (await app.request('other')).text(), /\[DONE\]/);
    await assert.rejects(claimForOcr(lock, AbortSignal.timeout(120)), /aborted/);
  } finally { release(); }
  await app.waitReady('first');
});

test('research waits behind a compatible busy engine but unavailable capacity still expires', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 150 } });
  const headers = { 'x-inference-priority': 'background', 'x-inference-capabilities': 'research' };
  assert.equal((await app.request('planner', 'complete', { headers })).status, 503);
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const held = await firstEvent(await app.request('reader', 'hold'));
  const queued = app.request('planner', 'complete', { headers });
  assert.match(await held.end(), /\[DONE\]/);
  const answer = await queued;
  assert.equal(answer.status, 200);
  assert.ok(Number(answer.headers.get('x-inference-queue-ms')) > 150);
  assert.match(await answer.text(), /\[DONE\]/);
});

test('concurrent physical-device replicas, compatible fallback, pinned wait and private media', async t => {
  const app = await fixture(t);
  await app.register(app.firstConfig);
  await app.register(app.secondConfig);
  await app.waitReady('first');
  await app.waitReady('second');
  const held = await firstEvent(await app.request('hold-user', 'hold'));
  const pinnedPending = app.request('pinned', 'complete', { headers: { 'x-inference-policy': 'pinned' } });
  const toolsPending = app.request('tools', 'complete', { body: { tools: [{ type: 'function', function: { name: 'test' } }] }, headers: { 'x-inference-policy': 'fallback' } });
  const visionPending = app.request('vision', 'complete', { body: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }] }, headers: { 'x-inference-policy': 'fallback' } });
  const longPending = app.request('long', 'long-turn', { headers: { 'x-inference-policy': 'fallback', 'x-inference-input-tokens': '10000' } });
  const fallback = await app.request('flex', 'complete', { headers: { 'x-inference-policy': 'fallback' } });
  assert.equal(fallback.headers.get('x-inference-fallback'), 'true');
  assert.equal(fallback.headers.get('x-inference-model'), 'small');
  assert.equal((await app.status()).active, 2);
  assert.match(await fallback.text(), /small-v1\/gpu0/);
  assert.match(await held.end(), /\[DONE\]/);
  for (const response of await Promise.all([pinnedPending, toolsPending, visionPending, longPending])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-inference-model'), 'large');
    assert.match(await response.text(), /\[DONE\]/);
  }
  const remoteImage = await app.request('viewer', 'ignored', { body: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/photo' } }] }] } });
  assert.equal(remoteImage.status, 400);
});

test('atomic admission, per-user bounds, cancellation, and bounded restart', async t => {
  const app = await fixture(t, { manager: { restartLimit: 1 } });
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const hold = await firstEvent(await app.request('first', 'hold'));
  const cancelled = new AbortController();
  const pending = app.request('queued', 'complete', { signal: cancelled.signal });
  const rejected = assert.rejects(pending);
  await until(async () => (await app.status()).queued === 1);
  const next = app.request('queued');
  await until(async () => (await app.status()).queued === 2);
  assert.equal((await app.request('queued')).status, 429);
  cancelled.abort();
  await rejected;
  await until(async () => (await app.status()).queued === 1);
  assert.equal((await app.status()).active, 1);
  assert.match(await hold.end(), /\[DONE\]/);
  assert.match(await (await next).text(), /\[DONE\]/);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stream = await firstEvent(await app.request(`crash${attempt}`, 'crash'));
    const output = await stream.end();
    assert.match(output, /tool_calls/);
    assert.match(output, /error/);
    assert.doesNotMatch(output, /\[DONE\]/);
    if (!attempt) await app.waitReady('first');
  }
  await until(async () => (await app.state('first'))?.state === 'failed');
  await delay(150);
  assert.equal((await app.state('first')).state, 'failed');
  assert.equal((await app.adminAction('first', 'resume')).status, 200);
  await app.waitReady('first');
  assert.match(await (await app.request('fresh')).text(), /\[DONE\]/);
});

test('drain preserves assigned streams, verified profile changes and GPU overlap checks', async t => {
  const app = await fixture(t, { secondProfile: 'large' });
  await assert.rejects(app.register({ ...app.firstConfig, workers: [...app.firstConfig.workers,
    { id: 'duplicate', profile: 'large', port: app.extraEngine, devices: ['gpu0'] }] }), /assigned twice/);
  const first = await app.register(app.firstConfig);
  await app.waitReady('first');
  const second = await app.register(app.secondConfig);
  await app.waitReady('second');
  const a = await firstEvent(await app.request('user-a', 'hold'));
  const b = await firstEvent(await app.request('user-b', 'hold'));
  assert.equal((await app.status()).active, 2);
  await Promise.all([a.end(), b.end()]);
  await second.close();
  const assigned = await firstEvent(await app.request('assigned', 'hold'));
  assert.equal((await app.adminAction('first', 'drain')).status, 200);
  await until(async () => (await app.state('first'))?.state === 'draining');
  assert.match(await assigned.end(), /\[DONE\]/);
  assert.equal((await app.adminAction('first', 'resume')).status, 200);
  await app.waitReady('first');
  assert.equal((await app.adminAction('first', 'profile', { profile: 'invalid' })).status, 202);
  const local = async () => (await fetch(`${localOrigin(first.server)}/v1/workers/slot/status`, { headers: head(app.first.control.value) })).json();
  await until(async () => (await local()).operation?.status === 'failed');
  assert.equal((await local()).revision, 'v1');
  assert.equal((await app.adminAction('first', 'profile', { profile: 'broken' })).status, 202);
  await until(async () => (await local()).operation?.profile === 'broken' && (await local()).operation?.status === 'failed');
  await app.waitReady('first');
  assert.equal((await local()).revision, 'v1');
  assert.equal((await app.adminAction('first', 'profile', { profile: 'alternate' })).status, 202);
  await until(async () => (await local()).operation?.status === 'active');
  await until(async () => (await app.state('first')).revision === 'v2' && (await app.state('first')).state === 'ready');
  assert.equal((await app.request('new', 'complete', { body: { stream: false } })).headers.get('x-inference-revision'), 'v2');
  assert.equal((await app.adminAction('first', 'profile', { profile: 'large' })).status, 202);
  await until(async () => (await local()).operation?.profile === 'large' && (await local()).operation?.status === 'active');
  await first.close();
  await app.register(app.firstConfig);
  await app.waitReady('first');
  assert.equal((await app.state('first')).revision, 'v1');
});

test('authenticated registration expires, rejects stale sequence and retains host-local GPU scopes', async t => {
  const app = await fixture(t);
  const endpoint = `${app.address}/v1/workers/ghost`;
  const workers = [{ id: 'worker', epoch: 'instance', devices: ['gpu0'], state: 'ready', model: 'other', revision: 'v1', sha256: '0'.repeat(64),
    capabilities: [], slots: 1, active: 0, activeTokens: 0, contextTokens: 1024, kvTokens: 1024 }];
  const snapshot = { version: 1, epoch: 'manager-a', seq: 1, workers };
  assert.equal((await post(`${endpoint}/register`, 'invalid', snapshot)).status, 401);
  assert.equal((await post(`${endpoint}/register`, app.ghost.enroll.value, snapshot)).status, 200);
  assert.equal((await post(`${endpoint}/heartbeat`, app.ghost.enroll.value, snapshot)).status, 409);
  assert.equal((await post(`${endpoint}/register`, app.ghost.enroll.value, { ...snapshot, epoch: 'manager-b' })).status, 409);
  await until(async () => (await app.state('ghost'))?.state === 'unavailable');
  assert.equal((await post(`${endpoint}/register`, app.ghost.enroll.value, { ...snapshot, epoch: 'manager-b' })).status, 200);
  assert.equal((await post(`${endpoint}/heartbeat`, app.ghost.enroll.value, { ...snapshot, seq: 2 })).status, 409);
  assert.equal((await post(`${endpoint}/register`, app.ghost.enroll.value, { ...snapshot, seq: 2 })).status, 409);
});

test('active client cancellation recycles the engine before admitting a new generation', async t => {
  const app = await fixture(t);
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const before = (await app.state('first')).epoch;
  const abort = new AbortController();
  const stream = await firstEvent(await app.request('interrupt', 'hold', { signal: abort.signal }));
  const ended = assert.rejects(stream.end());
  abort.abort();
  await ended;
  await until(async () => {
    const state = await app.state('first');
    return state?.epoch !== before && state?.state === 'ready';
  });
  assert.match(await (await app.request('another')).text(), /\[DONE\]/);
  assert.equal((await app.status()).metrics.cancelled, 1);
});

test('acknowledged drain immediately routes the next turn to a ready replica', async t => {
  const app = await fixture(t, { secondProfile: 'large', manager: { heartbeatMs: 500 }, limits: { heartbeatTimeoutMs: 2500 } });
  await app.register(app.firstConfig);
  await app.register(app.secondConfig);
  await Promise.all([app.waitReady('first'), app.waitReady('second')]);
  assert.equal((await app.adminAction('first', 'drain')).status, 200);
  assert.equal((await app.state('first')).state, 'draining');
  const response = await app.request('next');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /\[DONE\]/);
  assert.equal((await app.adminAction('first', 'resume')).status, 200);
  assert.equal((await app.state('first')).state, 'ready');
});

test('manager shutdown preserves streams beyond the heartbeat expiry through the drain grace period', async t => {
  const app = await fixture(t, { limits: { heartbeatTimeoutMs: 250 } });
  const manager = await app.register(app.firstConfig);
  await app.waitReady('first');
  const op = await firstEvent(await app.request('reader', 'hold'));
  const done = manager.close();
  assert.match(await op.end(), /\[DONE\]/);
  await done;
  assert.equal((await app.state('first')).state, 'unavailable');
});
