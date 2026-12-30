import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export const fail = (status, code) => { throw new HttpError(status, code); };
export const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function integer(value, low, high, name) {
  if (!Number.isSafeInteger(value) || value < low || value > high) fail(400, name);
  return value;
}

export async function readSecret(ref) {
  const value = ref?.env ? process.env[ref.env] : ref?.file ? (await readFile(ref.file, 'utf8')).trim() : undefined;
  if (typeof value !== 'string' || !/^[\x21-\x7e]{32,512}$/.test(value)) throw Error('Invalid secret reference or credential');
  return value;
}

export function authenticated(req, secret) {
  const token = req.headers.authorization;
  const expected = `Bearer ${secret}`;
  return typeof token === 'string' && Buffer.byteLength(token) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export function authorize(req, secret) {
  if (!authenticated(req, secret)) fail(401, 'authentication_required');
}

export const bearer = token => ({ authorization: `Bearer ${token}` });

export async function json(req, maxBytes = 1024 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) fail(415, 'json_required');
  if (Number(req.headers['content-length']) > maxBytes) fail(413, 'request_too_large');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) fail(413, 'request_too_large');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'invalid_json'); }
  if (!object(value)) fail(400, 'invalid_json_object');
  return value;
}

export async function completionBytes(body, signal, limitCode = 'worker_response_too_large') {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > 16_777_216) fail(502, limitCode);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  return Buffer.concat(chunks, bytes);
}

export function send(res, status, data, headers = {}) {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers, 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(data));
  }
}

export function errorResponse(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = err instanceof HttpError ? err.status : 500;
  const code = err instanceof HttpError ? err.code : 'internal_error';
  send(res, status, { error: { message: code, type: 'inference_error', code } }, status === 413 ? { connection: 'close' } : {});
}

export function loopback(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('Invalid inference service origin'); }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname)))) {
    throw Error('Inference service origin requires TLS or literal loopback');
  }
  return url.origin;
}

export async function listen(config, defaultPort, handler) {
  const host = config.host ?? '127.0.0.1';
  const port = integer(config.port ?? defaultPort, 0, 65535, 'invalid_listen_port');
  if (!config.tls && !loopback(host)) throw Error('Inference service requires TLS on non-loopback listeners');
  const dispatch = (req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(err => errorResponse(res, err));
  };
  const opts = { requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000 };
  const server = config.tls
    ? https.createServer({ ...opts, key: await readFile(config.tls.keyFile), cert: await readFile(config.tls.certFile), minVersion: 'TLSv1.2' }, dispatch)
    : http.createServer(opts, dispatch);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

export function localOrigin(server, tls = false) {
  const { address, port } = server.address();
  const host = address.includes(':') ? `[${address}]` : address;
  return `${tls ? 'https' : 'http'}://${host}:${port}`;
}

export async function requestJson(url, method, token, value, signal) {
  const response = await fetch(url, {
    method,
    headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify(value),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    fail(response.status, 'peer_request_rejected');
  }
  if (!response.body) fail(502, 'invalid_peer_response');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      bytes += chunk.byteLength;
      if (bytes > 1024 * 1024) fail(502, 'peer_response_too_large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function disconnected(res) {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort(new HttpError(499, 'client_disconnected'));
  });
  return controller.signal;
}

export async function runCli(start) {
  const pathname = process.argv[2] ?? process.env.INFERENCE_CONFIG;
  if (!pathname) throw Error('Pass the JSON config path or set INFERENCE_CONFIG');
  const instance = await start(JSON.parse(await readFile(pathname, 'utf8')));
  console.log(`Inference service ready at ${localOrigin(instance.server, Boolean(instance.server.setSecureContext))}`);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    if (closing) return;
    closing = true;
    try { await instance.close(); } catch { process.exitCode = 1; }
  });
}
