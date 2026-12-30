import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { bearer, completionBytes, disconnected, fail, identifier, integer, object } from './http.mjs';
import { modelSpec } from './pool.mjs';
import { artifactSpec } from './weights.mjs';
import { ocrRequested, tryInference } from './gpu-handoff.mjs';

const execute = promisify(execFile);

export async function gpuInventory(config) {
  if (config.allowSimulation === true) {
    if (!Array.isArray(config.simulatedDevices) || config.simulatedDevices.some(device => !identifier(device))) throw Error('Invalid simulated GPU inventory');
    return new Set(config.simulatedDevices);
  }
  const { stdout } = await execute(config.nvidiaSmi ?? 'nvidia-smi', ['--query-gpu=uuid', '--format=csv,noheader'], { timeout: 5000, windowsHide: true });
  return new Set(stdout.trim().split(/\r?\n/).map(device => device.trim()).filter(device => /^GPU-[a-f0-9-]+$/i.test(device)));
}

export function loadProfiles(config) {
  const profiles = new Map();
  for (const [id, value] of Object.entries(config.profiles ?? {})) {
    const invocation = Array.isArray(value?.args) && value.args.every(arg => typeof arg === 'string') ? value.args.join(' ') : '';
    const configText = object(value?.engineConfig) ? JSON.stringify(value.engineConfig) : '';
    const contract = invocation.includes('{engineConfig}') ? configText : invocation;
    if (!identifier(id) || !object(value) || !['basalt', 'strata', 'simulation'].includes(value.engine) ||
        (value.engine === 'simulation') !== (config.allowSimulation === true) ||
        !isAbsolute(value.executable ?? '') || !contract.includes('{port}') || !contract.includes('{modelPath}') ||
        value.promptCacheDisabled !== true) {
      throw Error('Invalid engine invocation or cache configuration');
    }
    const spec = modelSpec(value);
    const imageTokens = integer(value.imageTokens ?? 0, 0, spec.contextTokens, 'invalid_image_tokens');
    if (spec.capabilities.includes('vision') && !imageTokens) throw Error('A vision profile requires a per-image token allowance');
    const engineModel = value.engineModel ?? spec.model;
    if (!identifier(engineModel) || !object(value.env ?? {}) || Object.entries(value.env ?? {}).some(([key, value]) => !/^[A-Z_][A-Z0-9_]*$/i.test(key) || typeof value !== 'string')) {
      throw Error('Invalid engine environment');
    }
    profiles.set(id, { ...value, ...spec, id, imageTokens, engineModel, asset: artifactSpec(value.asset) });
  }
  return profiles;
}

function renderTemplate(value, values) {
  if (Array.isArray(value)) return value.map(entry => renderTemplate(entry, values));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderTemplate(entry, values)]));
  if (typeof value !== 'string') return value;
  const exact = /^\{(\w+)\}$/.exec(value)?.[1];
  if (Object.hasOwn(values, exact)) return values[exact];
  return value.replace(/\{(\w+)\}/g, (token, name) => Object.hasOwn(values, name) ? String(values[name]) : token);
}

async function terminate(child, done, gracefulMs = 10_000) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await execute('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
      } catch (err) {
        if (child.exitCode === null && child.signalCode === null) throw err;
      }
    }
    await done;
    return;
  }
  const signalGroup = signal => {
    try { return process.kill(-child.pid, signal); } catch (err) {
      if (err.code === 'ESRCH') return false;
      throw err;
    }
  };
  const stages = [
    ['SIGTERM', Math.max(1, Math.ceil(gracefulMs / 50))],
    ['SIGKILL', 40],
  ];
  for (const [signal, attempts] of stages) {
    if (!signalGroup(signal)) return;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await delay(50);
      if (!signalGroup(0)) return;
    }
  }
  throw Error('Engine process group did not stop');
}

function attachStderrCapture(stream, maxLines = 32, maxLineChars = 512) {
  const lines = [];
  if (!stream) return { lines };
  let partial = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    partial += chunk;
    let newline;
    while ((newline = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, newline).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
      partial = partial.slice(newline + 1);
      if (!line) continue;
      lines.push(line.length > maxLineChars ? line.slice(0, maxLineChars) + '…' : line);
      if (lines.length > maxLines) lines.shift();
    }
    if (partial.length > maxLineChars * 2) partial = partial.slice(-maxLineChars);
  });
  stream.on('error', () => {});
  return {
    lines,
    flush() {
      const tail = partial.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
      partial = '';
      if (tail) {
        lines.push(tail.length > maxLineChars ? tail.slice(0, maxLineChars) + '…' : tail);
        if (lines.length > maxLines) lines.shift();
      }
      return lines;
    },
  };
}

export class EngineWorker {
  constructor(config, owner) {
    this.owner = owner;
    this.id = config.id;
    this.devices = config.devices;
    this.ocrLockPath = config.ocrLockPath;
    if (this.ocrLockPath !== undefined && (!isAbsolute(this.ocrLockPath) || this.devices.length !== 1)) {
      throw Error('OCR sharing requires one device and an absolute lock path');
    }
    this.yielding = false;
    this.recycleAfterDrain = undefined;
    this.port = config.port;
    this.asset = owner.asset;
    this.profile = owner.profiles.get(config.profile);
    this.state = 'starting';
    this.epoch = randomUUID();
    this.active = new Map();
    this.paused = false;
    this.cycle = new AbortController();
    this.seenLeases = new Set();
    this.url = `http://127.0.0.1:${this.port}/v1/chat/completions`;
  }

  snapshot() {
    const { model, revision, slots, contextTokens, kvTokens, capabilities, imageTokens } = this.profile;
    return { id: this.id, cleanupFailed: this.engineCleanupFailed === true, epoch: this.epoch, devices: this.devices, state: this.state, active: this.active.size,
      recycling: Boolean(this.recycleAfterDrain) && !this.paused && !this.yielding && !this.owner.stopping,
      sha256: this.profile.asset.sha256, activeTokens: [...this.active.values()].reduce((sum, lease) => sum + lease.tokens, 0),
      model, revision, slots, contextTokens, kvTokens, capabilities, imageTokens };
  }

  stateAs(state) {
    this.state = state;
    this.owner.changed();
  }

  async warm(signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.owner.warmTimeoutMs)]);
    while (!deadline.aborted) {
      try {
        const response = await fetch(this.url, {
          method: 'POST', headers: { 'content-type': 'application/json', ...this.owner.engineHeaders },
          body: JSON.stringify({ model: this.profile.engineModel, messages: [{ role: 'user', content: 'Warmup' }], max_tokens: 1, stream: false }),
          redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(5_000)]),
        });
        if (response.ok) {
          const value = await response.json();
          if (Array.isArray(value?.choices) && value.choices.length) return;
        } else await response.body?.cancel();
      } catch { /* A loading engine may refuse startup probes. */ }
      await delay(150, undefined, { signal: deadline }).catch(() => {});
    }
    deadline.throwIfAborted();
  }

  async runCycle(profile, signal) {
    const stageSignal = AbortSignal.any([signal, AbortSignal.timeout(this.owner.stageTimeoutMs)]);
    const modelPath = await this.asset(profile.asset, stageSignal);
    const cacheRoot = join(this.owner.stateDir, 'runtime');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const cacheDir = await mkdtemp(join(cacheRoot, `${this.id}-`));
    let readyAt;
    try {
      const template = { port: this.port, devices: this.devices.join(','), cacheDir, modelPath, model: profile.engineModel,
        engineConfig: join(cacheDir, 'engine.json'), engineKeyFile: join(cacheDir, 'engine.key') };
      if (profile.engineConfig) await writeFile(template.engineConfig, JSON.stringify(renderTemplate(profile.engineConfig, template)), { mode: 0o600 });
      if (this.owner.engineToken) await writeFile(template.engineKeyFile, this.owner.engineToken, { mode: 0o600 });
      const args = profile.args.map(arg => String(renderTemplate(arg, template)));
      const overrides = renderTemplate(profile.env ?? {}, template);
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...overrides,
        CUDA_VISIBLE_DEVICES: this.devices.join(','), XDG_CACHE_HOME: cacheDir, TMPDIR: cacheDir, TMP: cacheDir, TEMP: cacheDir };
      if (this.owner.engineToken) env.INFERENCE_ENGINE_TOKEN = this.owner.engineToken;
      signal.throwIfAborted();
      const child = spawn(profile.executable, args, { stdio: ['ignore', 'ignore', 'pipe'], cwd: cacheDir, env, detached: process.platform !== 'win32', windowsHide: true });
      const stderr = attachStderrCapture(child.stderr);
      const done = new Promise(resolve => {
        child.once('error', () => resolve({ code: null, signal: null }));
        child.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal }));
      });
      const childExited = new AbortController();
      done.then(exit => {
        childExited.abort();
        if (!signal.aborted && !this.owner.stopping && (exit?.code ?? 0) !== 0) {
          const tail = stderr.flush();
          if (tail.length) console.warn(`[engine:${this.id}] exited (${exit?.code ?? exit?.signal}): ${tail.slice(-5).join(' | ')}`);
        }
      });
      let cleanup;
      const stop = () => {
        cleanup ??= terminate(child, done, this.owner.gracefulShutdownMs).catch(() => { this.engineCleanupFailed = true; });
        return cleanup;
      };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      this.stateAs('warming');
      try {
        await this.warm(AbortSignal.any([signal, childExited.signal]));
        signal.throwIfAborted();
        childExited.signal.throwIfAborted();
        readyAt = performance.now();
        this.recycleAfterDrain = undefined;
        this.stopFailedEngine = stop;
        this.stateAs(this.paused || this.yielding ? 'draining' : 'ready');
        await done;
      } finally {
        this.stopFailedEngine = undefined;
        this.stateAs('starting');
        signal.removeEventListener('abort', stop);
        await stop();
        for (const lease of this.active.values()) lease.controller.abort();
        while (this.active.size) await delay(10);
      }
    } finally {
      await rm(cacheDir, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
    }
    return readyAt !== undefined && performance.now() - readyAt >= this.owner.stableAfterMs;
  }

  async runSharedCycle(profile, signal) {
    if (!this.ocrLockPath) return this.runCycle(profile, signal);
    let release;
    while (!(release = tryInference(this.ocrLockPath))) {
      if (this.state !== 'draining') {
        this.yielding = true;
        this.stateAs('draining');
      }
      await delay(200, undefined, { signal });
    }
    this.yielding = false;
    this.stateAs('starting');
    const timer = setInterval(() => {
      if (signal.aborted || this.owner.stopping) return;
      let requested = true;
      try { requested = ocrRequested(this.ocrLockPath); } catch { /* Stop accepting work if the lock is inaccessible. */ }
      if (!requested && !this.yielding) return;
      if (!this.yielding) {
        this.yielding = true;
        this.stateAs('draining');
      }
      // The final stream must reach the user before terminating the engine.
      if (!this.active.size) this.reset();
    }, 100);
    try { return await this.runCycle(profile, signal); }
    finally {
      clearInterval(timer);
      // An unconfirmed engine exit retains the device until process exit.
      if (this.engineCleanupFailed) this.retainedGpuLock = release;
      else release();
    }
  }

  async supervise() {
    let retries = 0;
    while (!this.owner.stopping) {
      const signal = this.cycle.signal;
      this.epoch = randomUUID();
      this.seenLeases.clear();
      this.stateAs('starting');
      let stable = false;
      try { stable = await this.runSharedCycle(this.profile, signal); } catch { /* The registry records the lifecycle without engine output. */ }
      if (this.owner.stopping) break;
      if (!signal.aborted || this.engineCleanupFailed) this.recycleAfterDrain = undefined;
      if (this.engineCleanupFailed) {
        this.stateAs('failed');
        await new Promise(resolve => this.owner.lifecycle.signal.addEventListener('abort', resolve, { once: true }));
        break;
      }
      if (signal.aborted) {
        retries = 0;
      } else {
        retries = stable ? 1 : retries + 1;
        this.stateAs('failed');
        if (retries > this.owner.restartLimit) {
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          retries = 0;
        } else {
          await delay(Math.min(this.owner.retryBaseMs * 2 ** (retries - 1), this.owner.retryMaxMs), undefined, { signal }).catch(() => {});
        }
      }
    }
  }

  reset() {
    this.stateAs('starting');
    const previous = this.cycle;
    this.cycle = new AbortController();
    previous.abort();
  }

  drain() {
    this.paused = true;
    if (this.state === 'ready') this.stateAs('draining');
  }

  resume() {
    this.paused = false;
    if (this.yielding || this.recycleAfterDrain) return;
    if (this.state === 'draining') this.stateAs('ready');
    else if (this.state === 'failed' && !this.engineCleanupFailed) this.reset();
  }

  async changeProfile(profile) {
    const previous = this.profile;
    const wasPaused = this.paused;
    const signal = this.owner.lifecycle.signal;
    try {
      await this.asset(profile.asset, AbortSignal.any([signal, AbortSignal.timeout(this.owner.stageTimeoutMs)]));
      this.drain();
      const deadline = performance.now() + this.owner.drainTimeoutMs;
      while (this.active.size && performance.now() < deadline) await delay(25, undefined, { signal });
      if (this.active.size) throw Error('Worker drain timed out');
      this.profile = profile;
      this.reset();
      const warmDeadline = performance.now() + this.owner.stageTimeoutMs + this.owner.warmTimeoutMs + 1_000;
      while (this.state !== 'draining' && this.state !== 'failed' && performance.now() < warmDeadline) await delay(25, undefined, { signal });
      if (this.state !== 'draining' || this.yielding) throw Error('Candidate did not warm');
      await this.owner.saveProfile(this.id, profile.id);
      this.operation = { profile: profile.id, status: 'active' };
    } catch {
      if (this.profile !== previous) {
        this.profile = previous;
        this.reset();
      }
      this.operation = { profile: profile.id, status: 'failed' };
    } finally {
      if (!wasPaused && !this.owner.stopping) this.resume();
    }
  }

  async generate(envelope, res) {
    if (envelope.version !== 1 || envelope.managerEpoch !== this.owner.epoch || envelope.workerEpoch !== this.epoch) {
      fail(409, 'stale_worker_epoch');
    }
    if (this.state !== 'ready' || this.paused || this.owner.stopping) fail(503, 'worker_unavailable');
    if (!identifier(envelope.leaseId) || !object(envelope.request) || envelope.request.model !== this.profile.model) fail(400, 'invalid_generation_request');
    const tokens = integer(envelope.tokens, 1, Math.min(this.profile.contextTokens, this.profile.kvTokens), 'invalid_token_budget');
    const output = integer(envelope.request.max_completion_tokens ?? envelope.request.max_tokens, 1, tokens - 1, 'invalid_token_budget');
    // Older version 1 routers only sent the combined reservation.
    if (envelope.inputTokens !== undefined && envelope.inputTokens !== tokens - output) fail(400, 'invalid_token_budget');
    if (this.active.size >= this.profile.slots || this.snapshot().activeTokens + tokens > this.profile.kvTokens) fail(429, 'worker_busy');
    if (this.seenLeases.has(envelope.leaseId)) fail(409, 'duplicate_lease');
    this.seenLeases.add(envelope.leaseId);
    if (this.seenLeases.size > 4096) this.seenLeases.delete(this.seenLeases.values().next().value);
    const controller = new AbortController();
    const lease = { tokens, controller };
    const cycle = this.cycle;
    this.active.set(envelope.leaseId, lease);
    this.owner.changed();
    const deadline = AbortSignal.timeout(this.owner.generationTimeoutMs);
    const clientDisconnected = disconnected(res);
    const signal = AbortSignal.any([clientDisconnected, controller.signal, cycle.signal, deadline]);
    try {
      const response = await fetch(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...this.owner.engineHeaders },
        body: JSON.stringify({ ...envelope.request, model: this.profile.engineModel }), redirect: 'error', signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        fail(502, 'engine_rejected_generation');
      }
      // Keep the status open until the first SSE byte or a complete JSON
      // response, so a stalled generation can still return HTTP 504.
      const chunks = envelope.request.stream ? response.body : [await completionBytes(response.body, signal)];
      res.setHeader('content-type', response.headers.get('content-type') ?? 'application/octet-stream');
      res.setHeader('cache-control', 'no-store');
      // A pipeline destroys the downstream socket on an upstream error.
      // That looks like a user cancellation and resets the crash counter
      // before the supervisor observes the child exit. Let the HTTP handler
      // close a failed response after we have classified the interruption.
      for await (const chunk of chunks) {
        signal.throwIfAborted();
        if (!res.write(chunk)) await once(res, 'drain', { signal });
      }
      signal.throwIfAborted();
      res.end();
    } catch (err) {
      // Reserve engine recycle strictly for confirmed engine crashes/socket-loss,
      // generation timeouts, or protocol corruption (oversized responses).
      // Ordinary client disconnects cleanly abort only the upstream HTTP request
      // so a single user cancelling cannot DoS the shared GPU engine.
      const lostConnection = !signal.aborted && err instanceof TypeError && err.cause !== undefined;
      const timedOut = deadline.aborted;
      const protocolCorruption = err?.code === 'worker_response_too_large';
      if ((lostConnection || timedOut || protocolCorruption) && this.stopFailedEngine && !cycle.signal.aborted &&
          !controller.signal.aborted && cycle === this.cycle && !this.owner.stopping) {
        if (lostConnection) this.recycleAfterDrain = this.stopFailedEngine;
        else this.recycleAfterDrain ??= () => this.reset();
        this.stateAs('draining');
      }
      if (deadline.aborted && signal.reason === deadline.reason) fail(504, 'generation_timeout');
      throw err;
    } finally {
      this.active.delete(envelope.leaseId);
      if (this.recycleAfterDrain && !this.active.size && this.state === 'draining' && cycle === this.cycle && !this.owner.stopping) {
        this.recycleAfterDrain();
      }
      this.owner.changed();
    }
  }
}
