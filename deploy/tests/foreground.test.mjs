import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startForeground } from '../foreground.mjs';
import { localOrigin } from '../inference/http.mjs';
import { fixture, firstEvent, head, post, until } from '../inference/test/harness.mjs';

const provider = 'fixture-foreground-provider-key-enough-bytes';
const upstream = 'fixture-foreground-router-key-enough-bytes';
const notices = {
  small: '*Local fallback: `small` (v1).*\n\n',
};

async function foreground(t, folder, address, routerSecret, fallbackModels = ['small']) {
  const file = join(folder, `foreground-${fallbackModels.join('-')}.key`);
  await writeFile(file, provider);
  const app = await startForeground({ port: 0, userKey: 'employee-workspace-73', providerSecret: { file }, routerSecret,
    routerOrigin: address, models: { 'local-chat': { name: 'Large', model: 'large', revision: 'v1', contextWindow: 32768, maxTokens: 2048, fallbackModels } } });
  t.after(() => app.close());
  return localOrigin(app.server);
}

const completion = (address, choice, extra = {}) => post(`${address}/v1/chat/completions`, provider, {
  model: choice, messages: [{ role: 'user', content: 'test' }], stream: true, ...extra.body,
}, { headers: { ...head(provider), ...extra.headers }, signal: extra.signal ?? AbortSignal.timeout(5000) });

function parseSse(data) {
  return data.split('\n\n').filter(value => value.startsWith('data: ') && !value.includes('[DONE]')).map(value => JSON.parse(value.slice(6)));
}

test('DSH-shaped choices wait by default, expose approved fallback, and keep a fixed stream model', async t => {
  const app = await fixture(t);
  await app.register(app.firstConfig);
  await app.register(app.secondConfig);
  await app.waitReady('first');
  await app.waitReady('second');
  const address = await foreground(t, app.folder, app.address, app.client);
  assert.equal((await fetch(`${address}/v1/models`)).status, 401);
  const inventory = await (await fetch(`${address}/v1/models`, { headers: head(provider) })).json();
  assert.deepEqual(inventory.data.map(({ id, name }) => ({ id, name })), [
    { id: 'local-chat', name: 'Large (wait)' }, { id: 'local-chat-allow-fallback', name: 'Large (allow local fallback)' },
  ]);
  const photo = await completion(address, 'local-chat', {body:{ messages:[{role:'user',content:[
    {type:'text',text:'Describe this image'},
    {type:'image_url',image_url:{url:'data:image/png;base64,'+Buffer.alloc(50*1024).toString('base64')}}
  ]}] }});
  assert.equal(photo.status,200);
  assert.equal(photo.headers.get('x-inference-model'),'large');
  await photo.text();
  const tooLong = await completion(address, 'local-chat', { body: { max_completion_tokens: 2049 } });
  assert.equal(tooLong.status, 400);
  const hold = await firstEvent(await app.request('other-employee', 'hold'));
  const pinned = completion(address, 'local-chat', { headers: { 'x-inference-policy': 'fallback' } });
  await until(async () => (await app.status()).queued === 1);
  const fallback = await completion(address, 'local-chat-allow-fallback');
  assert.equal(fallback.headers.get('x-inference-model'), 'small');
  assert.equal(fallback.headers.get('x-inference-fallback'), 'true');
  const shown = parseSse(await fallback.text());
  assert(shown.every(chunk => chunk.model === 'small'));
  assert.equal(shown[0].choices[0].delta.content, notices.small);
  assert.equal(shown[1].choices[0].delta.content, 'small-v1/gpu0');
  assert.match(await hold.end(), /\[DONE\]/);
  const waited = await pinned;
  assert.equal(waited.headers.get('x-inference-model'), 'large');
  assert.equal(waited.headers.get('x-inference-fallback'), 'false');
  assert.doesNotMatch(await waited.text(), /Local fallback/);
  const status = await fetch(`${app.address}/v1/pool`, { headers: head(app.statusOnly.value) });
  assert.equal(status.status, 200);
  assert.equal((await post(`${app.address}/v1/workers/first/slot/drain`, app.statusOnly.value, {})).status, 401);
});

test('foreground Stop preserves a second stream and a waiter even with a long heartbeat interval', async t => {
  const app = await fixture(t, { manager: { heartbeatMs: 1000 },
    limits: { heartbeatTimeoutMs: 2500, queueTimeoutMs: 150 } });
  app.firstConfig.profiles.large.slots = 2;
  await app.register(app.firstConfig);
  await app.waitReady('first');
  const address = await foreground(t, app.folder, app.address, app.client);
  const abort = new AbortController();
  const chat = await firstEvent(await completion(address, 'local-chat', {
    signal: abort.signal, body: { messages: [{ role: 'user', content: 'hold' }] },
  }));
  const research = await firstEvent(await app.request('planner', 'hold', { headers: { 'x-inference-priority': 'background' } }));
  const next = app.request('next-reader');
  await until(async () => (await app.status()).queued === 1);
  const stopped = assert.rejects(chat.end());
  abort.abort();
  await stopped;
  assert.match(await research.end(), /\[DONE\]/);
  const result = await next;
  assert.equal(result.status, 200);
  assert.match(await result.text(), /\[DONE\]/);
  assert.equal((await app.status()).metrics.cancelled, 1);
});

test('the employee allowlist blocks an otherwise eligible router alternative before dispatch', async t => {
  const app = await fixture(t, { limits: { queueTimeoutMs: 210 } });
  await app.register(app.firstConfig);
  await app.register(app.secondConfig);
  await app.waitReady('first');
  await app.waitReady('second');
  const address = await foreground(t, app.folder, app.address, app.client, ['different-approved-model']);
  const held = await firstEvent(await app.request('other-employee', 'hold'));
  const response = await completion(address, 'local-chat-allow-fallback');
  assert.equal(response.status, 503);
  assert.equal((await app.status()).metrics.fallback, 0);
  assert.match(await held.end(), /\[DONE\]/);
});

test('foreground uses only the provisioned identity and preserves tool calls while disclosing fallback', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'foreground-fixture-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const routerFile = join(folder, 'router.key');
  await writeFile(routerFile, upstream);
  const seen = [];
  const mock = createServer(async (req, res) => {
    const blocks = [];
    for await (const data of req) blocks.push(data);
    const body = JSON.parse(Buffer.concat(blocks));
    seen.push({ body, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-inference-model': 'small', 'x-inference-revision': 'v1', 'x-inference-fallback': 'true' });
    const tool_calls = [{ id: 'test-tool', type: 'function', index: 0, function: { name: 'lookup', arguments: '{}' } }];
    const event = JSON.stringify({ id: 'test-turn', object: 'chat.completion.chunk', model: 'small', choices: [{ index: 0, delta: { tool_calls } }] });
    res.write(`data: ${event.slice(0, 17)}`);
    setTimeout(() => res.end(`${event.slice(17)}\n\ndata: [DONE]\n\n`), 10);
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mock.close(resolve)));
  const address = await foreground(t, folder, localOrigin(mock), { file: routerFile });
  const response = await completion(address, 'local-chat-allow-fallback', {
    headers: { 'x-inference-user': 'other-user', 'x-inference-priority': 'background', 'x-inference-revision': 'spoofed' },
    body: { user: 'other-user', messages: [
      { role: 'assistant', content: notices.small, tool_calls: [{ id: 'tool-history', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', content: 'synthetic result', tool_call_id: 'tool-history' },
    ] },
  });
  assert.equal(response.status, 200);
  const output = await response.text();
  assert.match(output, /\[DONE\]/);
  const events = parseSse(output);
  assert.equal(events[0].choices[0].delta.content, notices.small);
  assert.equal(events[1].choices[0].delta.tool_calls[0].id, 'test-tool');
  assert.equal(seen.length, 1);
  const inbound = seen[0];
  assert.equal(inbound.headers.authorization, `Bearer ${upstream}`);
  assert.equal(inbound.headers['x-inference-user'], 'employee-workspace-73');
  assert.equal(inbound.headers['x-inference-fallback-models'], 'small');
  assert.equal(inbound.headers['x-inference-policy'], 'fallback');
  assert.equal(inbound.headers['x-inference-priority'], undefined);
  assert.equal(inbound.headers['x-inference-revision'], undefined);
  assert.equal(inbound.body.user, undefined);
  assert.equal(inbound.body.model, 'large');
  assert.equal(inbound.body.messages[0].content, null);
  assert.equal(inbound.body.messages[1].content, 'synthetic result');
});
