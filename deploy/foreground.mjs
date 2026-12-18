import { configure } from './infrastructure.mjs';
import { once } from 'node:events';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { authorize, bearer, completionBytes, disconnected, fail, HttpError, identifier, integer, json, listen, loopback, object, origin,
  readSecret, runCli, send } from './inference/http.mjs';

const fallbackSuffix = '-allow-fallback';
const responseHeaders = ['x-inference-model', 'x-inference-revision', 'x-inference-fallback', 'x-inference-max-output-tokens'];
const fallbackNotice = (model, revision) => `*Local fallback: \`${model}\` (${revision}).*\n\n`;
const noticePattern = /^\*Local fallback: `([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})` \([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}\)\.\*\n\n/;

function choices(models) {
  if (!object(models) || Object.keys(models).length === 0 || Object.keys(models).length > 32) throw Error('Configure one or more foreground models');
  const available = new Map();
  for (const [id, profile] of Object.entries(models)) {
    if (!identifier(id) || id.endsWith(fallbackSuffix) || !object(profile) || !identifier(profile.model) ||
        (profile.revision !== undefined && !identifier(profile.revision)) || typeof profile.name !== 'string' ||
        !profile.name.trim() || profile.name.length > 80) throw Error('Invalid foreground model choice');
    const approved = profile.fallbackModels ?? [];
    if (!Array.isArray(approved) || approved.length > 16 || approved.some(value => !identifier(value) || value === profile.model)) {
      throw Error('Invalid foreground fallback choices');
    }
    const context = integer(profile.contextWindow, 1, 4_194_304, 'invalid_context_window');
    const output = integer(profile.maxTokens, 1, context, 'invalid_max_tokens');
    const limits = { context_window: context, max_tokens: output };
    available.set(id, { id, name: `${profile.name} (wait)`, model: profile.model, revision: profile.revision, limits });
    if (approved.length) {
      const flexible = `${id}${fallbackSuffix}`;
      if (!identifier(flexible)) throw Error('Foreground model alias is too long for its fallback choice');
      available.set(flexible, { id: flexible, name: `${profile.name} (allow local fallback)`, model: profile.model, approved, limits });
    }
  }
  return available;
}

function stripNotice(messages, known) {
  if (!Array.isArray(messages)) return messages;
  const withoutNotice = text => {
    if (typeof text !== 'string') return text;
    const match = noticePattern.exec(text);
    return match && known.has(match[1]) ? text.slice(match[0].length) : text;
  };
  return messages.map(message => {
    if (!object(message) || message.role !== 'assistant') return message;
    if (typeof message.content === 'string') {
      const content = withoutNotice(message.content);
      return { ...message, content: content || (message.tool_calls?.length ? null : content) };
    }
    if (Array.isArray(message.content) && message.content[0]?.type === 'text') {
      const [first, ...rest] = message.content;
      const text = withoutNotice(first.text);
      return { ...message, content: [{ ...first, text }, ...rest] };
    }
    return message;
  });
}

async function shownStream(response, res, notice, signal) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let disclosed = !notice;
  async function write(value) {
    if (!res.write(value)) await once(res, 'drain', { signal });
  }
  for await (const chunk of response) {
    signal.throwIfAborted();
    buffer += decoder.write(Buffer.from(chunk));
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      if (separator.index > 1_048_576) fail(502, 'invalid_inference_stream');
      const frame = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      if (!disclosed) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data && data !== '[DONE]') {
          const value = JSON.parse(data);
          if (Array.isArray(value.choices) && value.choices.some(choice => object(choice?.delta))) {
            await write(`data: ${JSON.stringify({ id: value.id, object: 'chat.completion.chunk', created: value.created,
              model: response.headers['x-inference-model'], choices: [{ index: 0, delta: { role: 'assistant', content: notice }, finish_reason: null }] })}\n\n`);
            disclosed = true;
          }
        }
      }
      await write(`${frame}\n\n`);
    }
    if (buffer.length > 1_048_576) fail(502, 'invalid_inference_stream');
  }
  if ((buffer + decoder.end()).trim()) fail(502, 'incomplete_inference_stream');
  res.end();
}

async function boundedCompletion(response, signal) {
  const bytes = await completionBytes(response, signal, 'inference_response_too_large');
  return JSON.parse(bytes.toString('utf8'));
}

// fetch hides informational responses. Use the same HTTP 102 handshake
// as the indexer so a queued request gets a fresh budget on admission.
function chatResponse(endpoint, headers, body, signal, timer) {
  return new Promise((resolve, reject) => {
    const sendRequest = endpoint.protocol === 'https:' ? https : http;
    const req = sendRequest(endpoint, { method: 'POST', headers: {
      ...headers, 'x-inference-queue-progress': '1',
    }, signal }, resolve);
    req.on('error', reject);
    req.on('information', info => {
      if (info.statusCode === 102 && !signal.aborted) timer.refresh();
    });
    req.end(JSON.stringify(body));
  });
}

async function relayCompletion(response, res, selected, request, signal) {
  const queueMs = Number(response.headers['x-inference-queue-ms']);
  if (Number.isSafeInteger(queueMs) && queueMs >= 0) res.setHeader('x-inference-queue-ms', String(queueMs));
  if (response.statusCode !== 200) {
    const status = response.statusCode;
    if (status === 400) {
      // Surface only the known capacity error. Never forward upstream error bodies.
      const body = await boundedCompletion(response, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (body?.error?.code === 'context_length_exceeded') fail(400, 'context_length_exceeded');
    }
    response.destroy();
    if (status === 503) {
      return send(res, 503, { error: { type: 'inference_error', code: 'model_unavailable',
        message: selected.approved ? 'The preferred model and approved local alternatives are busy or unavailable.' : 'The selected model is busy or unavailable. Keep this model to wait again, or select its local fallback option when available.' } });
    }
    if (status === 504) fail(504, 'inference_timeout');
    fail([400, 413, 429].includes(status) ? status : 502, 'inference_request_failed');
  }
  const actual = response.headers['x-inference-model'];
  const revision = response.headers['x-inference-revision'];
  const fallback = actual !== selected.model;
  if (!identifier(actual) || !identifier(revision) || (selected.revision && revision !== selected.revision) ||
      response.headers['x-inference-fallback'] !== String(fallback) || (fallback && !selected.approved?.includes(actual))) {
    response.destroy();
    fail(502, 'unexpected_inference_model');
  }
  const forwarded = Object.fromEntries(responseHeaders.flatMap(key => {
    const value = response.headers[key];
    return value === undefined ? [] : [[key, value]];
  }));
  const notice = fallback ? fallbackNotice(actual, revision) : '';
  if (request.stream) {
    if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
      response.destroy();
      fail(502, 'invalid_inference_stream');
    }
    res.writeHead(200, { ...forwarded, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    if (!notice) return pipeline(response, res, { signal });
    return shownStream(response, res, notice, signal);
  }
  const completion = await boundedCompletion(response, signal);
  if (notice) {
    for (const choice of completion.choices ?? []) {
      if (choice.message) choice.message.content = notice + (choice.message.content ?? '');
    }
  }
  send(res, 200, completion, forwarded);
}

export async function startForeground(input) {
  const config = await configure(input, 'foreground');
  if (!loopback(config.host ?? '127.0.0.1') || !identifier(config.userKey)) {
    throw Error('Foreground requires a literal loopback and a server-assigned workspace user key');
  }
  const endpoint = new URL('/v1/chat/completions', origin(config.routerOrigin));
  const [providerToken, routerToken] = await Promise.all([readSecret(config.providerSecret), readSecret(config.routerSecret)]);
  if (providerToken === routerToken) throw Error('Use distinct provider and router credentials');
  const maxBytes = integer(config.maxRequestBytes ?? 1_048_576, 1024, 16_777_216, 'invalid_request_size');
  const timeout = integer(config.timeoutMs ?? 360_000, 100, 3_600_000, 'invalid_request_timeout');
  const maxDuration = integer(config.maxDurationMs ?? 3_600_000, 100, 86_400_000, 'invalid_max_duration');
  const models = choices(config.models);
  const knownFallbacks = new Set([...models.values()].flatMap(model => model.approved ?? []));
  const lifecycle = new AbortController();
  const server = await listen(config, 8792, async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { status: 'ok' });
    authorize(req, providerToken);
    if (req.method === 'GET' && req.url === '/v1/models') {
      return send(res, 200, { object: 'list', data: [...models.values()].map(choice => ({ object: 'model', id: choice.id,
        name: choice.name, owned_by: 'private-inference', ...choice.limits })) });
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') fail(404, 'not_found');
    const downstream = disconnected(res);
    const body = await json(req, maxBytes);
    const selected = models.get(body.model);
    if (!selected) fail(400, 'unknown_foreground_model');
    const { user: _user, ...request } = body;
    request.model = selected.model;
    const output = request.max_completion_tokens ?? request.max_tokens ?? Math.min(256, selected.limits.max_tokens);
    integer(output, 1, selected.limits.max_tokens, 'invalid_output_limit');
    if (request.max_completion_tokens !== undefined) request.max_completion_tokens = output;
    else request.max_tokens = output;
    request.messages = stripNotice(request.messages, knownFallbacks);
    const headers = { ...bearer(routerToken), 'content-type': 'application/json', 'x-inference-user': config.userKey,
      'x-inference-context-window': String(selected.limits.context_window),
      'x-inference-policy': selected.approved ? 'fallback' : 'pinned' };
    if (selected.approved) headers['x-inference-fallback-models'] = selected.approved.join(',');
    if (selected.revision) headers['x-inference-revision'] = selected.revision;
    const deadline = new AbortController();
    const signal = AbortSignal.any([downstream, deadline.signal, lifecycle.signal]);
    const idle = setTimeout(() => deadline.abort(), timeout).unref();
    const overall = setTimeout(() => deadline.abort(), maxDuration).unref();
    let response;
    try {
      response = await chatResponse(endpoint, headers, request, signal, idle);
      idle.refresh();
      // No await between subscribing and starting the consumer. This also
      // covers buffered responses while they are still being assembled.
      response.on('data', () => idle.refresh());
      await relayCompletion(response, res, selected, request, signal);
    } catch (error) {
      if (downstream.aborted) return;
      if (deadline.signal.aborted) fail(504, 'inference_timeout');
      if (error instanceof HttpError) throw error;
      fail(502, 'inference_unavailable');
    } finally {
      clearTimeout(idle);
      clearTimeout(overall);
      if (response && !response.complete) response.destroy();
    }
  });
  return { server, close: () => {
    lifecycle.abort();
    return new Promise(resolve => server.close(resolve));
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(startForeground).catch(err => { console.error(err.message); process.exitCode = 1; });
}
