import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { join } from 'node:path';
import { claimForOcr } from '../gpu-handoff.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { localOrigin } from '../http.mjs';
import { chatRequest, DEFAULT_BYTES_PER_TOKEN, estimateInputTokens, Pool } from '../pool.mjs';
import { fixture, firstEvent, head, post, until } from './harness.mjs';

function singleWorker(t, slots = 1, backgroundSlots = 1) {
  const pool = new Pool({ queueLimit: 16, queuePerUser: 2, backgroundQueueLimit: 16, backgroundSlots,
    activePerUser: 1, queueTimeoutMs: 30000, heartbeatTimeoutMs: 30000, fallbackAfterMs: 0 });
  t.after(() => pool.close());
  pool.update('one', { epoch: 'current', seq: 1, workers: [{ id: 'worker', epoch: 'instance', devices: ['gpu0'],
    state: 'ready', model: 'large', revision: 'v1', sha256: '0'.repeat(64), capabilities: ['research'],
    slots, active: 0, activeTokens: 0, contextTokens: 4096, kvTokens: 4096 }] });
  const order = [];
  function acquire(user, priority = 'interactive', tokens = 1024, model = 'large') {
    const req = chatRequest({ model, messages: [{ role: 'user', content: 'Hello' }] },
      { 'x-inference-user': user, 'x-inference-priority': priority });
    req.input = tokens - req.output;
    return pool.acquire(req, AbortSignal.timeout(5000)).then(lease => {
      order.push(user);
      return lease;
    });
  }
  return { pool, acquire, order };
}

test('a full 16-request queue interleaves research after eight chats and rejects only overflow', async t => {
  const { pool, acquire, order } = singleWorker(t);
  const first = await acquire('first-plan', 'background');
  const queued = [acquire('next-plan', 'background'), acquire('last-plan', 'background'),
    ...Array.from({ length: 14 }, (_, i) => acquire('reader-' + i))];
  assert.equal(pool.status().queued, 16);
  await assert.rejects(acquire('overflow'), { code: 'queue_full' });
  const ready = Promise.all(queued.map(async op => (await op).release()));
  first.release();
  await ready;
  assert.equal(order.indexOf('next-plan'), 9);
  assert.equal(order.at(-1), 'last-plan');
  assert.equal(order.length, 17);
  assert.equal(pool.status().queued, 0);
});

test('a reader at their active limit cannot renew a queued research request', async t => {
  const { pool, acquire } = singleWorker(t, 2);
  const chat = await acquire('reader');
  const research = acquire('reader', 'background');
  pool.queued[0].expires = 0;
  pool.tick();
  chat.release();
  await assert.rejects(research, { status: 503, code: 'queue_timeout' });
  assert.equal(pool.status().active, 0);
});

test('a busy slot delays a large answer without shrinking it to the temporarily free KV budget', async t => {
  const { pool, acquire } = singleWorker(t, 2);
  const held = await acquire('reader');
  const request = chatRequest({ model: 'large', messages: [{ role: 'user', content: 'Compare the reports' }], max_tokens: 8192 },
    { 'x-inference-user': 'planner', 'x-inference-input-tokens': '2048', 'x-inference-priority': 'background' });
  const cancelled = new AbortController();
  const pending = pool.acquire(request, cancelled.signal);
  assert.equal(pool.status().queued, 1);
  cancelled.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(pool.status().queued, 0);
  const waiting = pool.acquire(request, AbortSignal.timeout(5000));
  await delay(25);
  assert.equal(pool.status().queued, 1);
  held.release();
  const lease = await waiting;
  assert.ok(lease.queueMs >= 20);
  assert.equal(lease.output, 2048);
  assert.equal(lease.tokens, 4096);
  assert.equal(request.output, 8192);
  lease.release();
});

test('per-profile image and KV budgets favor a full same-model reply and respect explicit fallback', async t => {
  const { pool } = singleWorker(t);
  pool.config.fallbacks = new Map([['large', ['alternate']]]);
  const worker = { epoch: 'instance', state: 'ready', model: 'large', revision: 'v1', sha256: '0'.repeat(64),
    capabilities: ['vision'], slots: 1, active: 0, activeTokens: 0, contextTokens: 8192, kvTokens: 8192, imageTokens: 512 };
  pool.update('one', { epoch: 'current', seq: 2, workers: [
    { ...worker, id: 'limited', devices: ['gpu0'], imageTokens: 1024, kvTokens: 4096 },
    { ...worker, id: 'full', devices: ['gpu1'] },
    { ...worker, id: 'other', devices: ['gpu2'], model: 'alternate' },
  ] });
  const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
  const request = (user, input, policy = 'wait') => chatRequest({
    model: 'large', messages: [{ role: 'user', content: [picture, picture] }], max_tokens: 2048,
  }, { 'x-inference-user': user, 'x-inference-policy': policy, 'x-inference-input-tokens': String(input) });
  const signal = AbortSignal.timeout(5000);
  const full = await pool.acquire(request('first', 1536), signal);
  assert.equal(full.worker.id, 'full');
  assert.equal(full.tokens, 1536 + 1024 + 2048);
  const limited = await pool.acquire(request('second', 1536, 'fallback'), signal);
  assert.equal(limited.worker.id, 'limited');
  assert.equal(limited.tokens, 4096);
  assert.equal(limited.output, 512);
  const alternate = await pool.acquire(request('third', 1536, 'fallback'), signal);
  assert.equal(alternate.worker.id, 'other');
  for (const lease of [full, limited, alternate]) lease.release();
  await assert.rejects(pool.acquire(request('fourth', 7168, 'pinned'), signal), { status: 400, code: 'context_length_exceeded' });
});

test('losing the only fitting replica leaves queued prompts eligible for recovery or timeout', async t => {
  const { pool } = singleWorker(t);
  const worker = { id: 'larger', epoch: 'instance', devices: ['gpu1'], state: 'ready', model: 'large', revision: 'v1',
    sha256: '1'.repeat(64), capabilities: [], slots: 1, active: 1, activeTokens: 1024, contextTokens: 8192, kvTokens: 8192 };
  pool.update('two', { epoch: 'current', seq: 1, workers: [worker] });
  const wait = user => pool.acquire(chatRequest({ model: 'large', messages: [{ role: 'user', content: 'Compare reports' }] },
    { 'x-inference-policy': 'pinned', 'x-inference-user': user, 'x-inference-input-tokens': '6144' }), AbortSignal.timeout(5000));
  const returning = wait('patient');
  const expires = assert.rejects(wait('expiring'), { status: 503, code: 'queue_timeout' });
  pool.managers.get('two').expiresAt = 0;
  pool.tick();
  assert.equal(pool.status().queued, 2);
  pool.queued.find(job => job.request.user === 'expiring').expires = 0;
  pool.tick();
  await expires;
  pool.update('two', { epoch: 'current', seq: 2, workers: [{ ...worker, active: 0, activeTokens: 0 }] });
  const lease = await returning;
  assert.equal(lease.worker.id, 'larger');
  lease.release();
  assert.equal(pool.status().queued, 0);
});

test('a generous output request reaches the selected engine with the whole prompt and the admitted ceiling', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 250 } });
  Object.assign(app.firstConfig.profiles.large, { contextTokens: 65536, kvTokens: 65536 });
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const messages = [{ role: 'system', content: 'echo-budget' },
    { role: 'user', content: 'Compare the annual reports.\n' + 'Report evidence. '.repeat(8000) + ' Include the appendix.' }];
  const tools = [{ type: 'function', function: { name: 'open_report' } }];
  const headers = { 'x-inference-input-tokens': '49152', 'x-inference-policy': 'pinned' };
  const body = { messages, tools, max_completion_tokens: 32768, stream: false };
  const response = await app.request('analyst', '', { headers, body });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-inference-max-output-tokens'), '16384');
  assert.equal(response.headers.get('x-inference-fallback'), 'false');
  const received = JSON.parse((await response.json()).choices[0].message.content);
  assert.deepEqual(received, { ...body, model: 'large', max_completion_tokens: 16384 });

  const stream = await app.request('reader', '', { body: { messages: messages.slice(0, 1), max_tokens: 4096 },
    headers: { 'x-inference-input-tokens': '8000', 'x-inference-context-window': '8192' } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('x-inference-max-output-tokens'), '192');
  const first = JSON.parse((await stream.text()).split('\n')[0].slice('data: '.length));
  assert.equal(JSON.parse(first.choices[0].delta.content).max_tokens, 192);

  const lastToken = await app.request('reader', 'one-token', {
    body: { stream: false }, headers: { 'x-inference-input-tokens': '65535' },
  });
  assert.equal(lastToken.headers.get('x-inference-max-output-tokens'), '1');
  assert.equal((await lastToken.json()).choices[0].finish_reason, 'length');

  for (const [tokens, code] of [[65536, 'context_length_exceeded'], [0, 'invalid_input_tokens']]) {
    const invalid = await app.request('analyst', '', { headers: { 'x-inference-input-tokens': String(tokens) }, body });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, code);
  }
  assert.equal((await app.status()).queued, 0);
});

test('a large planner prompt keeps its turn across staggered short chats and another busy rig', async t => {
  const { pool, acquire, order } = singleWorker(t, 2, 2);
  pool.update('two', { epoch: 'current', seq: 1, workers: [{ id: 'small', epoch: 'other', devices: ['gpu1'],
    state: 'ready', model: 'small', revision: 'v1', sha256: '1'.repeat(64), capabilities: ['research'],
    slots: 1, active: 0, activeTokens: 0, contextTokens: 2048, kvTokens: 2048 }] });
  const running = [await acquire('reader-0'), await acquire('reader-1')];
  const large = acquire('planner', 'background', 3500);
  const chats = Array.from({ length: 7 }, (_, i) => acquire('reader-' + (i + 2)));
  // Admit unrelated research after chats four and eight, on both sides
  // of the point where the planner gets a worker reserved for it.
  for (const batch of [chats.slice(0, 2), chats.slice(2, 6)]) {
    for (const next of batch) {
      running.shift().release();
      running.push(await next);
    }
    (await acquire('other-plan', 'background', 512, 'small')).release();
  }
  running.shift().release();
  assert.equal(pool.status().active, 1);
  assert.equal(pool.status().queued, 2);
  const waiting = pool.queued.find(job => job.request.user === 'reader-8');
  waiting.expires = 0;
  pool.tick();
  assert.ok(waiting.expires > 0);
  running.shift().release();
  (await large).release();
  (await chats.at(-1)).release();
  assert.deepEqual(order.slice(-2), ['planner', 'reader-8']);
});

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

test('arrival to admission includes upload time without spending the queue allowance', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 100 } });
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest(`${app.address}/v1/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { ...head(app.client.value), 'x-inference-user': 'slow-upload', expect: '100-continue' },
    }, resolve);
    req.once('error', reject);
    // Wait for the router to see the headers before delaying the body.
    req.once('continue', () => setTimeout(() => req.end(JSON.stringify({
      model: 'large', messages: [{ role: 'user', content: 'complete' }], stream: true,
    })), 150));
    req.flushHeaders();
  });
  assert.equal(response.statusCode, 200);
  const queueMs = Number(response.headers['x-inference-queue-ms']);
  assert.ok(queueMs >= 120);
  let text = '';
  for await (const chunk of response) text += chunk;
  assert.match(text, /\[DONE\]/);
  const { metrics } = await app.status();
  assert.equal(metrics.completed, 1);
  assert.equal(metrics.queueP95Ms, queueMs);
  assert.ok(Math.abs(metrics.arrivalTtftP95Ms - metrics.admittedTtftP95Ms - queueMs) <= 1);
});

test('research waits behind a compatible busy engine but unavailable capacity still expires', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 150 } });
  const headers = { 'x-inference-priority': 'background', 'x-inference-capabilities': 'research' };
  const expired = await app.request('planner', 'complete', { headers });
  assert.equal(expired.status, 503);
  assert.ok(Number(expired.headers.get('x-inference-queue-ms')) >= 150);
  assert.equal((await expired.json()).error.code, 'queue_timeout');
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

test('an engine socket loss drains sibling streams before another reader gets a fresh process', async t => {
  const app = await fixture(t);
  app.firstConfig.profiles.large.slots = 2;
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const before = (await app.state('first')).epoch;
  const reader = await firstEvent(await app.request('reader', 'hold'));
  const planner = await firstEvent(await app.request('planner', 'socket-loss', {
    headers: { 'x-inference-priority': 'background' },
  }));
  const partial = await planner.end();
  assert.match(partial, /error/);
  assert.doesNotMatch(partial, /\[DONE\]/);
  const next = app.request('next-reader');
  assert.match(await reader.end(), /\[DONE\]/);
  assert.match(await (await next).text(), /\[DONE\]/);
  assert.notEqual((await app.state('first')).epoch, before);
});

test('interrupting an oversized buffered response recycles the engine before the next reader', async t => {
  const app = await fixture(t);
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const before = (await app.state('first')).epoch;
  const oversized = await app.request('reader', 'oversized-mid-body', { body: { stream: false } });
  assert.equal(oversized.status, 502);
  const next = await app.request('planner', 'complete', { headers: { 'x-inference-priority': 'background' } });
  assert.equal(next.status, 200);
  assert.match(await next.text(), /\[DONE\]/);
  assert.notEqual((await app.state('first')).epoch, before);
  const { metrics } = await app.status();
  assert.deepEqual([metrics.completed, metrics.failed, metrics.cancelled], [1, 1, 0]);
});

test('active client cancellation aborts upstream cleanly without recycling the healthy engine', async t => {
  const app = await fixture(t);
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const before = (await app.state('first')).epoch;
  const abort = new AbortController();
  const stream = await firstEvent(await app.request('interrupt', 'hold', { signal: abort.signal }));
  const ended = assert.rejects(stream.end());
  abort.abort();
  await ended;
  await until(async () => (await app.status()).active === 0);
  // Single-user cancellation must NOT kill and restart the shared GPU engine process.
  const after = await app.state('first');
  assert.equal(after.epoch, before);
  assert.equal(after.state, 'ready');
  assert.match(await (await app.request('another')).text(), /\[DONE\]/);
  assert.equal((await app.status()).metrics.cancelled, 1);
});

test('a planner on another slot cannot extend the per-user wait when a slot is free', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 150 } });
  app.firstConfig.profiles.large.slots = 3;
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const reader = await firstEvent(await app.request('reader', 'hold'));
  const planner = await firstEvent(await app.request('planner', 'hold', { headers: { 'x-inference-priority': 'background' } }));
  const waiting = app.request('reader');
  assert.equal((await app.request('other')).status, 200);
  assert.equal((await waiting).status, 503);
  assert.match(await reader.end(), /\[DONE\]/);
  assert.match(await planner.end(), /\[DONE\]/);
});

test('Stop on a shared process lets the other reader finish and serves the next waiter without restarting the engine', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 250 } });
  app.firstConfig.profiles.large.slots = 2;
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const before = (await app.state('first')).epoch;
  const abort = new AbortController();
  const stopped = await firstEvent(await app.request('reader', 'hold', { signal: abort.signal }));
  const other = await firstEvent(await app.request('planner', 'hold', { headers: { 'x-inference-priority': 'background' } }));
  const waiting = app.request('next-reader');
  await until(async () => (await app.status()).queued === 1);
  const cancelled = assert.rejects(stopped.end());
  abort.abort();
  await cancelled;
  const result = await other.end();
  assert.match(result, /\[DONE\]/);
  assert.doesNotMatch(result, /error/);
  const next = await waiting;
  assert.equal(next.status, 200);
  assert.match(await next.text(), /\[DONE\]/);
  assert.equal((await app.state('first')).epoch, before);
  const { metrics } = await app.status();
  assert.deepEqual([metrics.completed, metrics.cancelled, metrics.failed], [2, 1, 0]);
});

test('saturated background queue respects queueTimeoutMs instead of renewing forever', async t => {
  const pool = new Pool({
    queueLimit: 16, queuePerUser: 4, backgroundQueueLimit: 16, backgroundSlots: 1,
    activePerUser: 1, queueTimeoutMs: 120, heartbeatTimeoutMs: 30_000, fallbackAfterMs: 0,
  });
  t.after(() => pool.close());
  pool.update('one', {
    epoch: 'current', seq: 1,
    workers: [{
      id: 'worker', epoch: 'instance', devices: ['gpu0'], state: 'ready', model: 'large', revision: 'v1',
      sha256: '0'.repeat(64), capabilities: ['research'], slots: 2, active: 0, activeTokens: 0,
      contextTokens: 4096, kvTokens: 4096,
    }],
  });
  const req = user => chatRequest(
    { model: 'large', messages: [{ role: 'user', content: 'Plan' }] },
    { 'x-inference-user': user, 'x-inference-priority': 'background' },
  );
  const activeBg = await pool.acquire(req('bg-1'), AbortSignal.timeout(5000));
  const queuedBg = pool.acquire(req('bg-2'), AbortSignal.timeout(5000));
  await assert.rejects(queuedBg, { status: 503, code: 'queue_timeout' });
  activeBg.release();
});

test('realistic byte-to-token heuristic avoids rejecting 60KB English prompts on a 32K window', () => {
  const messages = [{ role: 'user', content: 'word '.repeat(12_000) }]; // ~60KB
  const estimated = estimateInputTokens(messages, [], 0, DEFAULT_BYTES_PER_TOKEN);
  assert.ok(estimated > 15_000 && estimated < 25_000, `unexpected estimate ${estimated}`);
  const parsed = chatRequest(
    { model: 'large', messages, max_tokens: 512 },
    { 'x-inference-user': 'analyst', 'x-inference-context-window': '32768' },
  );
  assert.equal(parsed.input, estimated);
});

test('manager SQLite locks block a live duplicate while recovering immediately after SIGKILL', async t => {
  const app = await fixture(t);
  const lockFile = join(app.firstConfig.stateDir, 'manager.lock.sqlite');
  // Simulate a crashed process holding the SQLite lock and dying via process.kill(SIGKILL).
  const holder = spawnSync(process.execPath, ['-e', `
    const { mkdirSync } = require('node:fs');
    const { dirname } = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    mkdirSync(dirname(process.argv[1]), { recursive: true });
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    process.kill(process.pid, 'SIGKILL');
  `, lockFile], { timeout: 5000 });
  assert.equal(holder.signal, 'SIGKILL');
  // Restarted manager must recover cleanly instead of crash-looping on a stale lockfile.
  await app.register(app.firstConfig);
  await app.waitReady('first');
  // A live second manager sharing the same stateDir must still be rejected.
  await assert.rejects(app.register({ ...app.firstConfig, port: app.extraEngine }), /locked/);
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
