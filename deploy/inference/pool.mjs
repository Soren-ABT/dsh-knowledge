import { randomUUID } from 'node:crypto';
import { fail, HttpError, identifier, integer, object } from './http.mjs';

const capabilities = new Set(['vision', 'tools', 'research']);

export function modelSpec(value) {
  if (!object(value) || !identifier(value.model) || !identifier(value.revision) ||
      !Array.isArray(value.capabilities) || value.capabilities.some(cap => !capabilities.has(cap))) {
    fail(400, 'invalid_model_profile');
  }
  const contextTokens = integer(value.contextTokens, 1, 4_194_304, 'invalid_context_tokens');
  const slots = integer(value.slots, 1, 64, 'invalid_slots');
  return {
    model: value.model,
    revision: value.revision,
    capabilities: [...new Set(value.capabilities)],
    contextTokens,
    kvTokens: integer(value.kvTokens, 1, contextTokens * slots, 'invalid_kv_tokens'),
    slots,
  };
}

const options = ['temperature', 'top_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty',
  'response_format', 'tool_choice', 'parallel_tool_calls', 'stream_options', 'logprobs', 'top_logprobs'];
const roles = new Set(['developer', 'system', 'user', 'assistant', 'tool']);
const parts = new Set(['text', 'image_url']);

export const DEFAULT_BYTES_PER_TOKEN = 3;

export function estimateInputTokens(messages, tools = [], encodedImageBytes = 0, bytesPerToken = DEFAULT_BYTES_PER_TOKEN) {
  const ratio = Number.isFinite(bytesPerToken) && bytesPerToken > 0 ? bytesPerToken : DEFAULT_BYTES_PER_TOKEN;
  const rawBytes = Math.max(0, Buffer.byteLength(JSON.stringify([messages, tools])) - encodedImageBytes);
  return Math.max(1, Math.ceil(rawBytes / ratio)) + 8 * messages.length;
}

export function chatRequest(body, headers, config = {}) {
  if (!identifier(body.model) || !Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 128) {
    fail(400, 'invalid_chat_request');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail(400, 'invalid_stream');
  if (body.n !== undefined && body.n !== 1) fail(400, 'one_completion_required');
  const required = new Set();
  let images = 0;
  let encodedImageBytes = 0;
  for (const message of body.messages) {
    if (!object(message) || !roles.has(message.role)) fail(400, 'invalid_message');
    if (Array.isArray(message.content)) {
      if (message.content.length > 20) fail(400, 'too_many_content_parts');
      for (const part of message.content) {
        if (!object(part) || !parts.has(part.type)) fail(400, 'unsupported_content_part');
        if (part.type === 'text' && typeof part.text !== 'string') fail(400, 'invalid_text_part');
        if (part.type === 'image_url') {
          if (!object(part.image_url) || typeof part.image_url.url !== 'string' ||
              !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(part.image_url.url)) {
            fail(400, 'inline_image_required');
          }
          images += 1;
          // Count visual tokens per worker below, never the transport encoding.
          encodedImageBytes += Buffer.byteLength(part.image_url.url);
          required.add('vision');
        }
      }
    } else if (typeof message.content !== 'string' &&
        !(message.role === 'assistant' && message.content == null && Array.isArray(message.tool_calls))) {
      fail(400, 'invalid_message_content');
    }
    if (message.role === 'tool' || message.tool_calls !== undefined) required.add('tools');
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > 32 || body.tools.some(tool => !object(tool) || tool.type !== 'function' || !object(tool.function) || !identifier(tool.function.name))) {
      fail(400, 'invalid_tools');
    }
    if (body.tools.length) required.add('tools');
  }
  const explicit = headers['x-inference-capabilities'];
  if (explicit !== undefined) {
    for (const cap of explicit.split(',')) {
      if (!capabilities.has(cap)) fail(400, 'invalid_capabilities');
      required.add(cap);
    }
  }
  const policy = headers['x-inference-policy'] ?? 'wait';
  if (!['wait', 'pinned', 'fallback'].includes(policy)) fail(400, 'invalid_inference_policy');
  const allowedFallbacks = headers['x-inference-fallback-models']?.split(',');
  if (allowedFallbacks && (policy !== 'fallback' || allowedFallbacks.length > 16 || allowedFallbacks.some(model => !identifier(model)))) {
    fail(400, 'invalid_fallback_models');
  }
  const revision = headers['x-inference-revision'];
  if (revision !== undefined && !identifier(revision)) fail(400, 'invalid_model_revision');
  const priority = headers['x-inference-priority'] ?? 'interactive';
  if (!['interactive', 'background'].includes(priority)) fail(400, 'invalid_priority');
  const user = headers['x-inference-user'];
  if (!identifier(user)) fail(400, 'verified_user_required');
  const output = integer(body.max_completion_tokens ?? body.max_tokens ?? 256, 1, 1_048_576, 'invalid_output_tokens');
  const engineBody = { model: body.model, messages: body.messages, stream: body.stream ?? false };
  if (body.max_completion_tokens !== undefined) engineBody.max_completion_tokens = output;
  else engineBody.max_tokens = output;
  if (body.tools !== undefined) engineBody.tools = body.tools;
  for (const key of options) {
    if (body[key] !== undefined) engineBody[key] = body[key];
  }
  const estimate = headers['x-inference-input-tokens'];
  const input = estimate === undefined
    ? estimateInputTokens(body.messages, body.tools ?? [], encodedImageBytes, config.bytesPerToken)
    : integer(Number(estimate), 1, 4_194_304, 'invalid_input_tokens');
  const context = integer(Number(headers['x-inference-context-window'] ?? 4_194_304), 1, 4_194_304, 'invalid_context_window');
  if (input >= context) fail(400, 'context_length_exceeded');
  return { model: body.model, revision, required, user, policy, allowedFallbacks, priority, input, context, output, images, engineBody };
}

function compatible(request, worker) {
  return (!request.revision || worker.revision === request.revision) &&
    [...request.required].every(cap => worker.capabilities.includes(cap));
}

// A worker's permanent limits can bound a completion. Other active leases
// are temporary, so wait for them instead of shortening a reader's answer.
function outputLimit(request, worker) {
  const context = Math.min(request.context, worker.contextTokens, worker.kvTokens);
  return Math.min(request.output, context - request.input - worker.imageTokens * request.images);
}

export class Pool {
  constructor(config) {
    this.config = config;
    this.managers = new Map();
    this.queued = [];
    this.activeByUser = new Map();
    this.backgroundActive = 0;
    this.interactiveBurst = 0;
    this.reservation = undefined;
    this.schedule = setInterval(() => this.tick(), 50);
    this.schedule.unref();
    this.closed = false;
  }

  close() {
    this.closed = true;
    clearInterval(this.schedule);
    for (const job of [...this.queued]) this.remove(job, new HttpError(503, 'router_stopping'));
    for (const manager of this.managers.values()) this.expire(manager, 'router_stopping');
  }

  update(id, snapshot) {
    if (this.closed) fail(503, 'router_stopping');
    if (!identifier(snapshot.epoch) || !Array.isArray(snapshot.workers) || snapshot.workers.length > 64) fail(400, 'invalid_snapshot');
    const seq = integer(snapshot.seq, 1, Number.MAX_SAFE_INTEGER, 'invalid_heartbeat_sequence');
    const seen = new Set();
    const devices = new Set();
    const workers = snapshot.workers.map(value => {
      if (!object(value) || !identifier(value.id) || seen.has(value.id) || !identifier(value.epoch) ||
          !['starting', 'warming', 'ready', 'draining', 'failed'].includes(value.state) ||
          !/^[0-9a-f]{64}$/.test(value.sha256) || !Array.isArray(value.devices) || !value.devices.length || value.devices.length > 16) fail(400, 'invalid_worker');
      seen.add(value.id);
      for (const device of value.devices) {
        if (!identifier(device) || devices.has(device)) fail(400, 'device_overlap');
        devices.add(device);
      }
      return { id: value.id, epoch: value.epoch, state: value.state, devices: value.devices, sha256: value.sha256, ...modelSpec(value),
        recycling: value.recycling === true && ['draining', 'starting', 'warming'].includes(value.state),
        active: integer(value.active, 0, value.slots, 'invalid_active_slots'),
        activeTokens: integer(value.activeTokens, 0, value.kvTokens, 'invalid_active_tokens'),
        imageTokens: integer(value.imageTokens ?? 0, 0, 4_194_304, 'invalid_image_budget') };
    });
    let manager = this.managers.get(id);
    if (manager && manager.epoch === snapshot.epoch && seq <= manager.seq) fail(409, 'stale_heartbeat');
    if (manager && manager.epoch !== snapshot.epoch) {
      if (manager.retired.has(snapshot.epoch)) fail(409, 'stale_manager_epoch');
      if (!manager.expired && !manager.offline) fail(409, 'manager_epoch_still_active');
      manager.retired.add(manager.epoch);
    }
    if (!manager || manager.epoch !== snapshot.epoch) {
      manager = { id, epoch: snapshot.epoch, retired: manager?.retired ?? new Set(), workers: new Map() };
      this.managers.set(id, manager);
    } else if (manager.offline) {
      fail(409, 'stale_manager_epoch');
    }
    manager.seq = seq;
    manager.expiresAt = performance.now() + this.config.heartbeatTimeoutMs;
    manager.expired = false;
    for (const value of workers) {
      const previous = manager.workers.get(value.id);
      if (previous?.epoch === value.epoch) {
        Object.assign(previous, value);
        if (previous.quarantined && value.active === 0 && seq > previous.quarantined) previous.quarantined = null;
      } else {
        if (previous) this.interrupt(previous, 'worker_replaced');
        manager.workers.set(value.id, { ...value, manager, reservations: new Map() });
      }
    }
    for (const [id, worker] of manager.workers) {
      if (seen.has(id)) continue;
      this.interrupt(worker, 'worker_removed');
      manager.workers.delete(id);
    }
    this.tick();
  }

  offline(id, snapshot) {
    const manager = this.managers.get(id);
    if (!manager || manager.epoch !== snapshot.epoch || !Number.isSafeInteger(snapshot.seq) || snapshot.seq <= manager.seq) {
      fail(409, 'stale_manager_epoch');
    }
    manager.seq = snapshot.seq;
    manager.offline = true;
    this.expire(manager, 'manager_removed');
  }

  expire(manager, reason) {
    manager.expired = true;
    for (const worker of manager.workers.values()) this.interrupt(worker, reason);
  }

  interrupt(worker, reason) {
    for (const lease of worker.reservations.values()) lease.controller.abort(new HttpError(503, reason));
  }

  tiers(request, allowFallback) {
    const fallback = allowFallback && request.policy === 'fallback' && !request.revision
      ? (this.config.fallbacks.get(request.model) ?? []).filter(model => !request.allowedFallbacks || request.allowedFallbacks.includes(model)) : [];
    return [request.model, ...fallback];
  }

  fitsKnownProfile(request) {
    // Include warming profiles and any later authorized fallback. An absent
    // model is an availability problem and keeps its ordinary queue deadline.
    const tiers = this.tiers(request, true);
    const tooSmall = new Set();
    for (const manager of this.managers.values()) {
      if (manager.expired) continue;
      for (const worker of manager.workers.values()) {
        if (!tiers.includes(worker.model) || !compatible(request, worker)) continue;
        if (outputLimit(request, worker) > 0) return true;
        tooSmall.add(worker.model);
      }
    }
    if (tiers.every(model => tooSmall.has(model))) return false;
    return undefined;
  }

  candidates(job, now, capacity = 'available', reservedWorker) {
    const { request } = job;
    const tiers = this.tiers(request, now >= job.fallbackAt);
    const options = [];
    for (const manager of this.managers.values()) {
      if (manager.expired) continue;
      for (const worker of manager.workers.values()) {
        if (worker === reservedWorker) continue;
        const recovering = worker.recycling && capacity === 'renew';
        if (!recovering && (worker.state !== 'ready' || worker.quarantined)) continue;
        const tier = tiers.indexOf(worker.model);
        if (tier < 0 || !compatible(request, worker)) continue;
        const output = outputLimit(request, worker);
        if (output < 1) continue;
        const tokens = request.input + output + worker.imageTokens * request.images;
        const reserved = [...worker.reservations.values()];
        const active = Math.max(worker.active, reserved.length);
        const used = Math.max(worker.activeTokens, reserved.reduce((sum, lease) => sum + lease.tokens, 0));
        const busy = active >= worker.slots || tokens + used > worker.kvTokens;
        if (capacity === 'available' && busy) continue;
        if (capacity === 'renew') {
          if (request.priority === 'interactive') {
            if (!recovering && worker !== this.reservation?.reservedWorker &&
                !(busy && reserved.some(lease => lease.priority === 'background'))) continue;
          } else {
            // Background jobs may only renew while waiting behind an interactive turn
            // or a recovering worker, never when saturated by other background jobs.
            if (!recovering && !(busy && reserved.some(lease => lease.priority === 'interactive'))) continue;
          }
        }
        if (capacity === 'any' && job === this.reservation?.job && worker === this.reservation.reservedWorker) {
          return { worker, tokens, output, tier, load: active / worker.slots };
        }
        options.push({ worker, tokens, output, tier, load: active / worker.slots });
      }
    }
    return options.sort((a, b) => a.tier - b.tier || b.output - a.output ||
      a.load - b.load || (a.worker.lastUsed ?? 0) - (b.worker.lastUsed ?? 0))[0];
  }

  acquire(request, signal, arrivedAt = performance.now()) {
    if (this.closed) fail(503, 'router_stopping');
    signal.throwIfAborted();
    const now = performance.now();
    // Report arrival to admission, but start the wait and fallback clocks
    // only once the complete request is eligible for scheduling.
    const maxBackgroundQueueMs = this.config.maxBackgroundQueueMs ?? Math.min(600_000, this.config.queueTimeoutMs * 4);
    const job = {
      request, signal, arrivedAt, now,
      expires: now + this.config.queueTimeoutMs,
      maxExpires: now + maxBackgroundQueueMs,
      fallbackAt: now + this.config.fallbackAfterMs,
    };
    return new Promise((resolve, reject) => {
      Object.assign(job, { resolve, reject, cancel: () => this.remove(job, signal.reason) });
      // Give an admitted request a zero queue allowance when queueing is disabled.
      this.queued.push(job);
      signal.addEventListener('abort', job.cancel, { once: true });
      this.tick();
      if (!this.queued.includes(job)) return;
      const perUser = this.queued.filter(entry => entry.request.user === request.user).length;
      const background = this.queued.filter(entry => entry.request.priority === 'background').length;
      if (this.queued.length > this.config.queueLimit || perUser > this.config.queuePerUser ||
          (request.priority === 'background' && background > this.config.backgroundQueueLimit)) {
        this.remove(job, new HttpError(429, 'queue_full'));
      }
    });
  }

  remove(job, error) {
    const index = this.queued.indexOf(job);
    if (index < 0) return;
    this.queued.splice(index, 1);
    if (job === this.reservation?.job) this.reservation = undefined;
    job.signal.removeEventListener('abort', job.cancel);
    if (error) job.reject(error);
  }

  // A stream of small chats can keep a large prompt from ever fitting
  // even after its turn comes due. Drain just one matching worker until
  // the oldest eligible background request fits. Other rigs remain usable.
  oldestResearch(now) {
    if (this.backgroundActive >= this.config.backgroundSlots) return;
    for (const job of this.queued) {
      if (job.request.priority !== 'background' ||
          (this.activeByUser.get(job.request.user) ?? 0) >= this.config.activePerUser) continue;
      const candidate = this.candidates(job, now);
      if (candidate) return { job, candidate };
      const waiting = this.candidates(job, now, 'any');
      if (waiting) return { job, reservedWorker: waiting.worker };
    }
  }

  tick() {
    if (this.closed) return;
    const now = performance.now();
    for (const manager of this.managers.values()) {
      if (!manager.expired && manager.expiresAt <= now) this.expire(manager, 'worker_heartbeat_expired');
    }
    for (const job of [...this.queued]) {
      // Once a prompt has fit a profile, losing that replica is an
      // availability change. Keep waiting within the existing deadline.
      job.fitsProfile ??= this.fitsKnownProfile(job.request);
      if (job.fitsProfile === false) {
        this.remove(job, new HttpError(400, 'context_length_exceeded'));
        continue;
      }
      // Research and chat share a worker. Keep a chat's queue allowance
      // intact while research occupies a compatible worker. A busy unrelated
      // model, lost worker or ordinary chat burst cannot renew that allowance.
      const { user, priority } = job.request;
      const belowUserLimit = (this.activeByUser.get(user) ?? 0) < this.config.activePerUser;
      if (belowUserLimit && priority === 'interactive' && this.candidates(job, now, 'renew')) {
        job.expires = now + this.config.queueTimeoutMs;
      }
      if (job.expires > now) continue;
      if (belowUserLimit && priority === 'background' && this.config.backgroundSlots > 0 &&
          this.backgroundActive < this.config.backgroundSlots &&
          now < job.maxExpires && this.candidates(job, now, 'renew')) {
        job.expires = Math.min(job.maxExpires, now + this.config.queueTimeoutMs);
      } else this.remove(job, new HttpError(503, 'queue_timeout'));
    }
    while (this.queued.length) {
      const turn = this.interactiveBurst >= 8 ? this.oldestResearch(now) : undefined;
      this.reservation = turn?.reservedWorker ? turn : undefined;
      if (turn?.candidate) {
        this.admit(turn.job, turn.candidate, now);
        continue;
      }
      const oldest = new Set();
      const eligible = [];
      for (const job of this.queued) {
        const { user, priority } = job.request;
        if (oldest.has(user) || (this.activeByUser.get(user) ?? 0) >= this.config.activePerUser ||
            (priority === 'background' && (this.backgroundActive >= this.config.backgroundSlots ||
              (turn && this.backgroundActive + 1 === this.config.backgroundSlots)))) continue;
        const candidate = this.candidates(job, now, 'available', turn?.reservedWorker);
        if (!candidate) continue;
        oldest.add(user);
        eligible.push({ job, candidate });
      }
      eligible.sort((a, b) => Number(b.job.request.priority === 'interactive') - Number(a.job.request.priority === 'interactive') ||
        (this.activeByUser.get(a.job.request.user) ?? 0) - (this.activeByUser.get(b.job.request.user) ?? 0) ||
        a.job.now - b.job.now);
      const next = eligible[0];
      if (!next) break;
      this.admit(next.job, next.candidate, now);
    }
  }

  admit(job, { worker, tokens, output }, now) {
    const { user, priority } = job.request;
    const controller = new AbortController();
    const admittedAt = performance.now();
    const lease = {
      id: randomUUID(), worker, tokens, output, priority, controller, admittedAt, queueMs: admittedAt - job.arrivedAt,
      signal: AbortSignal.any([job.signal, controller.signal]),
      release: (interrupted = false) => {
        if (!worker.reservations.delete(lease.id)) return;
        if (interrupted) worker.quarantined = worker.manager.seq;
        const count = this.activeByUser.get(user) - 1;
        if (count === 0) this.activeByUser.delete(user);
        else this.activeByUser.set(user, count);
        if (priority === 'background') this.backgroundActive -= 1;
        this.tick();
      },
    };
    // Check eligibility before charging this lease to its user and worker.
    // A younger job can run elsewhere without restarting the oldest job's
    // eight-chat wait, even before it has a worker reserved.
    if (priority === 'background' && this.interactiveBurst && this.oldestResearch(now)?.job === job) {
      this.interactiveBurst = 0;
    }
    worker.reservations.set(lease.id, lease);
    worker.lastUsed = now;
    this.activeByUser.set(user, (this.activeByUser.get(user) ?? 0) + 1);
    if (priority === 'background') {
      this.backgroundActive += 1;
    } else {
      this.interactiveBurst = Math.min(8, this.interactiveBurst + 1);
    }
    this.remove(job);
    job.resolve(lease);
  }

  status() {
    return {
      queued: this.queued.length, active: [...this.activeByUser.values()].reduce((sum, count) => sum + count, 0),
      backgroundActive: this.backgroundActive,
      managers: [...this.managers.values()].map(manager => ({ id: manager.id, epoch: manager.epoch,
        online: !manager.expired, workers: [...manager.workers.values()].map(worker => ({
          id: worker.id, model: worker.model, revision: worker.revision, sha256: worker.sha256, epoch: worker.epoch, devices: worker.devices,
          capabilities: worker.capabilities, contextTokens: worker.contextTokens, kvTokens: worker.kvTokens,
          slots: worker.slots, active: Math.max(worker.active, worker.reservations.size), state: manager.expired ? 'unavailable' : worker.state,
        })),
      })),
    };
  }
}
