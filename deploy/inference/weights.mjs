import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { integer, object } from './http.mjs';

export function artifactSpec(value) {
  if (!object(value) || !/^[0-9a-f]{64}$/.test(value.sha256) || Boolean(value.file) === Boolean(value.url)) {
    throw Error('Specify one verified weight file or approved HTTPS source');
  }
  if (value.file && (typeof value.file !== 'string' || !isAbsolute(value.file))) throw Error('Weight path must be absolute');
  if (value.url) {
    const url = new URL(value.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error('Weight source must use approved HTTPS');
  }
  return { ...value, bytes: integer(value.bytes, 1, Number.MAX_SAFE_INTEGER, 'invalid_weight_size') };
}

function verifier(asset) {
  let size = 0;
  const hash = createHash('sha256');
  return new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > asset.bytes) { callback(Error('Weight exceeds approved size')); return; }
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      callback(size === asset.bytes && hash.digest('hex') === asset.sha256 ? undefined : Error('Weight verification failed'));
    },
  });
}

async function verifyFile(path, asset, signal) {
  const verify = verifier(asset);
  verify.resume();
  await pipeline(createReadStream(path), verify, { signal });
}

function waitForPending(promise, signal) {
  signal?.throwIfAborted();
  const settled = promise.then(() => {}, () => {});
  if (!signal) return settled;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    settled.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

export function weightStore(stateDir) {
  const installed = join(stateDir, 'models');
  const pending = new Map();
  return async (asset, signal) => {
    while (true) {
      signal?.throwIfAborted();
      const previous = pending.get(asset.sha256);
      if (previous) {
        await waitForPending(previous, signal);
        continue;
      }
      signal?.throwIfAborted();
      const path = join(installed, asset.sha256);
      const stage = async () => {
        await mkdir(installed, { recursive: true, mode: 0o700 });
        try {
          await verifyFile(path, asset, signal);
          return path;
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        const temporary = `${path}.${randomUUID()}.part`;
        try {
          let source;
          if (asset.file) source = createReadStream(asset.file);
          else {
            const response = await fetch(asset.url, { signal, redirect: 'error' });
            if (!response.ok || !response.body) {
              await response.body?.cancel();
              throw Error('Approved weight download failed');
            }
            source = Readable.fromWeb(response.body);
          }
          await pipeline(source, verifier(asset), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
          await chmod(temporary, 0o400);
          await rename(temporary, path);
          return path;
        } finally {
          await rm(temporary, { force: true });
        }
      };
      const result = stage();
      pending.set(asset.sha256, result);
      try { return await result; } finally {
        if (pending.get(asset.sha256) === result) pending.delete(asset.sha256);
      }
    }
  };
}
