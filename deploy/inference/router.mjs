import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { authorize, authenticated, bearer, completionBytes, disconnected, fail, HttpError, identifier, integer, json, listen, object, origin,
  readSecret, requestJson, runCli, send } from './http.mjs';
import { chatRequest, Pool } from './pool.mjs';

function configureLimits(config) {
  const limits = config.limits ?? {};
  const fallbacks = new Map();
  for (const [model, tiers] of Object.entries(config.fallbacks ?? {})) {
    if (!identifier(model) || !Array.isArray(tiers) || tiers.length > 16 || tiers.some(tier => !identifier(tier) || tier === model)) {
      throw Error('Invalid fallback tiers');
    }
    fallbacks.set(model, [...new Set(tiers)]);
  }
  return {
    fallbacks,
    maxRequestBytes: integer(limits.maxRequestBytes ?? 1_048_576, 1024, 16_777_216, 'invalid_request_limit'),
    heartbeatTimeoutMs: integer(limits.heartbeatTimeoutMs ?? 10_000, 250, 300_000, 'invalid_heartbeat_timeout'),
    queueTimeoutMs: integer(limits.queueTimeoutMs ?? 30_000, 100, 600_000, 'invalid_queue_timeout'),
    generateTimeoutMs: integer(limits.generateTimeoutMs ?? 300_000, 100, 3_600_000, 'invalid_generation_timeout'),
    fallbackAfterMs: integer(limits.fallbackAfterMs ?? 2500, 0, 600_000, 'invalid_fallback_delay'),
    queueLimit: integer(limits.queueLimit ?? 16, 0, 1024, 'invalid_queue_limit'),
    queuePerUser: integer(limits.queuePerUser ?? 4, 0, 128, 'invalid_per_user_queue_limit'),
    activePerUser: integer(limits.activePerUser ?? 2, 1, 64, 'invalid_per_user_active_limit'),
    backgroundSlots: integer(limits.backgroundSlots ?? 1, 0, 64, 'invalid_background_slots'),
    backgroundQueueLimit: integer(limits.backgroundQueueLimit ?? 16, 0, 1024, 'invalid_background_queue_limit'),
    bytesPerToken: limits.bytesPerToken === undefined ? 3 : integer(limits.bytesPerToken, 1, 16, 'invalid_bytes_per_token'),
    ...(limits.maxBackgroundQueueMs !== undefined
      ? { maxBackgroundQueueMs: integer(limits.maxBackgroundQueueMs, 100, 3_600_000, 'invalid_max_background_queue_timeout') }
      : {}),
  };
}

async function streamCompletion(upstream, res, model, signal, sample) {
  const decode = new StringDecoder('utf8');
  let text = '';
  let ended = false;
  for await (const chunk of upstream.body) {
    signal.throwIfAborted();
    text += decode.write(Buffer.from(chunk));
    let frame;
    while ((frame = /\r?\n\r?\n/.exec(text))) {
      if (frame.index > 1_048_576) fail(502, 'invalid_worker_stream');
      const payload = text.slice(0, frame.index).split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      text = text.slice(frame.index + frame[0].length);
      if (!payload) continue;
      if (ended) fail(502, 'invalid_worker_stream');
      if (payload === '[DONE]') {
        ended = true;
        continue;
      }
      let value;
      try { value = JSON.parse(payload); } catch { fail(502, 'invalid_worker_stream'); }
      if (!object(value) || value.error || !Array.isArray(value.choices)) fail(502, 'worker_generation_failed');
      if (value.choices.some(choice => choice?.delta?.content || choice?.delta?.tool_calls || choice?.delta?.reasoning_content)) {
        sample.firstToken ??= performance.now();
      }
      sample.outputTokens = value.usage?.completion_tokens ?? sample.outputTokens;
      if (!res.write(`data: ${JSON.stringify({ ...value, model })}\n\n`)) await once(res, 'drain', { signal });
    }
    if (text.length > 1_048_576) fail(502, 'invalid_worker_stream');
  }
  if (!ended || (text + decode.end()).trim()) fail(502, 'worker_stream_interrupted');
  res.end('data: [DONE]\n\n');
}

async function wholeCompletion(upstream, signal) {
  const payload = await completionBytes(upstream.body, signal);
  let value;
  try { value = JSON.parse(payload); } catch { fail(502, 'invalid_worker_response'); }
  if (!object(value) || value.error || !Array.isArray(value.choices)) fail(502, 'worker_generation_failed');
  return value;
}

function stats() {
  const recent = [];
  const totals = { completed: 0, failed: 0, cancelled: 0, fallback: 0, outputTokens: 0 };
  const percentile = (key, p) => {
    const values = recent.flatMap(sample => Number.isFinite(sample[key]) ? [sample[key]] : []).sort((a, b) => a - b);
    return values.length ? Math.round(values[Math.ceil(values.length * p) - 1]) : null;
  };
  return {
    record(result, sample) {
      totals[result] += 1;
      if (sample.fallback) totals.fallback += 1;
      if (result === 'completed' && Number.isSafeInteger(sample.outputTokens) && sample.outputTokens >= 0) totals.outputTokens += sample.outputTokens;
      recent.push(sample);
      if (recent.length > 512) recent.shift();
    },
    summary() {
      return { ...totals, samples: recent.length, queueP95Ms: percentile('queueMs', 0.95),
        arrivalTtftP95Ms: percentile('arrivalTtftMs', 0.95), admittedTtftP95Ms: percentile('admittedTtftMs', 0.95) };
    },
  };
}

export async function startRouter(config) {
  const adminToken = await readSecret(config.adminSecret);
  const callers = new Map();
  const services = new Map();
  const hosts = new Set();
  const origins = new Set();
  const tokens = new Set([adminToken]);
  const distinct = async (ref) => {
    const token = await readSecret(ref);
    if (tokens.has(token)) throw Error('Inference service credentials must be distinct');
    tokens.add(token);
    return token;
  };
  const statusToken = config.statusSecret ? await distinct(config.statusSecret) : undefined;
  for (const [id, value] of Object.entries(config.callers ?? {})) {
    const identityScope = value.identityScope ?? id;
    if (!identifier(id) || !identifier(identityScope)) throw Error('Invalid caller identity');
    callers.set(id, { token: await distinct(value.secret), identityScope, mayBackground: value.background === true });
  }
  if (!callers.size) throw Error('Configure at least one inference caller');
  for (const [id, value] of Object.entries(config.managers ?? {})) {
    const address = origin(value.origin);
    if (!identifier(id) || !identifier(value.hostId) || hosts.has(value.hostId) || origins.has(address)) {
      throw Error('Configure one enrollment and unique origin per inference host');
    }
    services.set(id, { origin: address, enrollmentToken: await distinct(value.enrollmentSecret), controlToken: await distinct(value.controlSecret) });
    hosts.add(value.hostId);
    origins.add(address);
  }
  const limits = configureLimits(config);
  const counters = stats();
  const pool = new Pool(limits);
  const handler = async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      send(res, 200, { status: 'ok', readyWorkers: pool.status().managers.flatMap(manager => manager.workers).filter(worker => worker.state === 'ready').length });
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/pool') {
      if (!statusToken || !authenticated(req, statusToken)) authorize(req, adminToken);
      send(res, 200, { ...pool.status(), metrics: counters.summary() });
      return;
    }
    const heartbeat = /^\/v1\/workers\/([^/]+)\/(register|heartbeat|unregister)$/.exec(req.url);
    if (req.method === 'POST' && heartbeat) {
      const [, id, action] = heartbeat;
      const service = services.get(id);
      if (!service) fail(401, 'authentication_required');
      authorize(req, service.enrollmentToken);
      const snapshot = await json(req, 128 * 1024);
      if (snapshot.version !== 1) fail(400, 'unsupported_protocol_version');
      if (action === 'unregister') pool.offline(id, snapshot);
      else {
        if (action === 'heartbeat' && pool.managers.get(id)?.epoch !== snapshot.epoch) fail(409, 'registration_required');
        pool.update(id, snapshot);
      }
      send(res, 200, { version: 1 });
      return;
    }
    const control = /^\/v1\/workers\/([^/]+)\/([^/]+)\/(drain|resume|profile)$/.exec(req.url);
    if (req.method === 'POST' && control) {
      authorize(req, adminToken);
      const [, id, worker, action] = control;
      if (!services.has(id) || !identifier(worker)) fail(404, 'unknown_worker');
      const service = services.get(id);
      const body = await json(req, 1024);
      const result = await requestJson(`${service.origin}/v1/workers/${worker}/${action}`, 'POST', service.controlToken, body,
        AbortSignal.any([disconnected(res), AbortSignal.timeout(5_000)]));
      // Apply the change before acknowledging it. An older control reply must
      // never overwrite a later heartbeat or revive a retired manager.
      const manager = pool.managers.get(id);
      const { snapshot, ...reply } = result;
      if (!manager || manager.offline || snapshot?.version !== 1 || snapshot.epoch !== manager.epoch) {
        fail(409, 'manager_changed');
      }
      if (snapshot.seq > manager.seq) pool.update(id, snapshot);
      send(res, action === 'profile' ? 202 : 200, reply);
      return;
    }
    if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/generate'].includes(req.url)) fail(404, 'not_found');
    const caller = [...callers.values()].find(value => authenticated(req, value.token));
    if (!caller) fail(401, 'authentication_required');
    const started = performance.now();
    const signal = disconnected(res);
    const input = chatRequest(await json(req, limits.maxRequestBytes), req.headers, { bytesPerToken: limits.bytesPerToken });
    if (input.priority === 'background' && !caller.mayBackground) fail(403, 'background_not_allowed');
    input.user = JSON.stringify([caller.identityScope, input.user]);
    const sample = {};
    let result = 'failed';
    let lease;
    let generation;
    try {
      // Only clients that understand queue progress opt in. A final pulse
      // on admission starts their full generation allowance.
      const notify = req.headers['x-inference-queue-progress'] === '1'
        ? () => { if (!res.destroyed && !res.headersSent) res.writeProcessing(); } : undefined;
      const queuePulse = notify ? setInterval(notify, 3000) : undefined;
      try {
        lease = await pool.acquire(input, signal, started);
        notify?.();
      } finally {
        clearInterval(queuePulse);
        sample.queueMs = lease?.queueMs ?? performance.now() - started;
        if (!res.destroyed) res.setHeader('x-inference-queue-ms', String(Math.round(sample.queueMs)));
      }
      const { worker } = lease;
      const { manager } = worker;
      const peer = services.get(manager.id);
      sample.fallback = worker.model !== input.model;
      generation = AbortSignal.any([lease.signal, AbortSignal.timeout(limits.generateTimeoutMs)]);
      const outputKey = input.engineBody.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens';
      const upstream = await fetch(`${peer.origin}/v1/workers/${worker.id}/generate`, {
        method: 'POST',
        headers: { ...bearer(peer.controlToken), 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, leaseId: lease.id, managerEpoch: manager.epoch, workerEpoch: worker.epoch,
          tokens: lease.tokens, inputTokens: lease.tokens - lease.output,
          request: { ...input.engineBody, model: worker.model, [outputKey]: lease.output } }),
        redirect: 'error',
        signal: generation,
      });
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        if (upstream.status === 504) fail(504, 'generation_timeout');
        fail(502, 'worker_rejected_generation');
      }
      const headers = { 'x-inference-model': worker.model, 'x-inference-revision': worker.revision,
        'x-inference-fallback': String(sample.fallback), 'x-inference-max-output-tokens': String(lease.output) };
      if (input.engineBody.stream) {
        if (!/^text\/event-stream(?:\s*;|$)/i.test(upstream.headers.get('content-type') ?? '')) {
          await upstream.body.cancel();
          fail(502, 'invalid_worker_stream');
        }
        res.writeHead(200, { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        res.flushHeaders();
        await streamCompletion(upstream, res, worker.model, generation, sample);
      } else {
        const completion = await wholeCompletion(upstream, generation);
        sample.outputTokens = completion.usage?.completion_tokens;
        send(res, 200, { ...completion, model: worker.model }, headers);
      }
      result = 'completed';
      if (sample.firstToken !== undefined) {
        sample.arrivalTtftMs = sample.firstToken - started;
        sample.admittedTtftMs = sample.firstToken - lease.admittedAt;
      }
    } catch (err) {
      if (signal.aborted) { result = 'cancelled'; return; }
      const error = (generation?.reason instanceof HttpError && generation.reason) ||
        (generation?.aborted && new HttpError(504, 'generation_timeout')) ||
        (err instanceof HttpError ? err : new HttpError(502, 'worker_unavailable'));
      if (res.headersSent) {
        res.end(`data: ${JSON.stringify({ error: { message: error.code, type: 'inference_error', code: error.code } })}\n\n`);
      } else {
        throw error;
      }
    } finally {
      if (result !== 'completed') lease?.controller.abort();
      // Only quarantine a worker on confirmed failure, not ordinary client cancellation.
      lease?.release(result === 'failed');
      counters.record(result, sample);
    }
  };
  try {
    const server = await listen(config, 8790, handler);
    return { server, async close() {
      pool.close();
      const closed = new Promise(resolve => server.close(resolve));
      server.closeIdleConnections();
      await closed;
    } };
  } catch (err) {
    pool.close();
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(startRouter).catch(err => { console.error(err.message); process.exitCode = 1; });
}
