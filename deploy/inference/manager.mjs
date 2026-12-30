import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { authorize, bearer, fail, identifier, integer, json, listen, object, origin, readSecret, requestJson, runCli, send } from './http.mjs';
import { EngineWorker, gpuInventory, loadProfiles } from './engine.mjs';
import { weightStore } from './weights.mjs';

// OS-released SQLite write locks prevent stale O_EXCL lockfile crash-loops after SIGKILL/OOM.
function acquireSqliteLock(path, label, busyMessage) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS lock_owner (id INTEGER PRIMARY KEY CHECK (id = 1), label TEXT, pid INTEGER, host TEXT, acquired_at TEXT)');
    db.prepare('INSERT OR REPLACE INTO lock_owner (id, label, pid, host, acquired_at) VALUES (1, ?, ?, ?, ?)')
      .run(label, process.pid, hostname(), new Date().toISOString());
    return () => {
      try { db.exec('COMMIT'); } catch { /* ignore */ }
      db.close();
    };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    if (((err?.errcode ?? 0) & 0xff) === 5 || /database is locked/i.test(err?.message ?? '')) {
      throw Error(busyMessage);
    }
    throw err;
  }
}

async function persistedProfiles(path) {
  let loaded;
  try { loaded = JSON.parse(await readFile(path, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw err;
  }
  if (!object(loaded) || Object.entries(loaded).some(([id, profile]) => !identifier(id) || !identifier(profile))) throw Error('Invalid persisted profile selection');
  return new Map(Object.entries(loaded));
}

export async function startManager(config) {
  if (!identifier(config.id) || !isAbsolute(config.stateDir ?? '')) throw Error('Set an enrolled manager ID and absolute state directory');
  const router = origin(config.routerOrigin);
  const [enrollmentToken, controlToken, engineToken] = await Promise.all([
    readSecret(config.enrollmentSecret), readSecret(config.controlSecret), config.engineSecret ? readSecret(config.engineSecret) : undefined,
  ]);
  if (new Set([enrollmentToken, controlToken, engineToken]).size !== 3) throw Error('Inference service credentials must be distinct');
  const profiles = loadProfiles(config);
  const minHeartbeat = integer(config.heartbeatMs ?? 2_000, 50, 60_000, 'invalid_heartbeat_interval');
  const settings = {
    stateDir: config.stateDir,
    restartLimit: integer(config.restartLimit ?? 3, 0, 20, 'invalid_restart_limit'),
    retryBaseMs: integer(config.retryBaseMs ?? 500, 10, 60_000, 'invalid_restart_delay'),
    retryMaxMs: integer(config.retryMaxMs ?? 10_000, 10, 300_000, 'invalid_restart_delay'),
    stableAfterMs: integer(config.stableAfterMs ?? 120_000, 100, 3_600_000, 'invalid_stable_interval'),
    warmTimeoutMs: integer(config.warmTimeoutMs ?? 90_000, 100, 3_600_000, 'invalid_warm_timeout'),
    stageTimeoutMs: integer(config.stageTimeoutMs ?? 3_600_000, 100, 86_400_000, 'invalid_stage_timeout'),
    drainTimeoutMs: integer(config.drainTimeoutMs ?? 30_000, 100, 600_000, 'invalid_drain_timeout'),
    gracefulShutdownMs: integer(config.gracefulShutdownMs ?? 10_000, 100, 120_000, 'invalid_graceful_shutdown'),
    generationTimeoutMs: integer(config.generationTimeoutMs ?? 310_000, 100, 3_600_000, 'invalid_generation_timeout'),
    maxBody: integer(config.maxRequestBytes ?? 1_052_672, 1024, 16_781_312, 'invalid_request_limit'),
  };
  const available = await gpuInventory(config);
  if (!Array.isArray(config.workers) || !config.workers.length || config.workers.length > 64) throw Error('Configure at least one local worker');
  const stateDir = config.stateDir;
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = join(stateDir, 'manager.lock.sqlite');
  const releaseManagerLock = acquireSqliteLock(lockPath, config.id, 'Worker state directory is locked by another manager');
  const deviceLocks = [];
  const releaseLock = async () => {
    for (const release of deviceLocks.splice(0).reverse()) release();
    releaseManagerLock();
  };
  try {
    const selectionPath = join(stateDir, 'active-profiles.json');
    const selections = await persistedProfiles(selectionPath);
    const workers = new Map();
    const used = new Set();
    const ports = new Set([config.port ?? 8791]);
    const lifecycle = new AbortController();
    let dirty = false;
    let heartbeatTimer;
    let heartbeatTask;
    let registered = false;
    let seq = 0;
    let writes = Promise.resolve();
    let closing;
    const owner = {
      profiles, engineToken, engineHeaders: engineToken ? bearer(engineToken) : {}, epoch: randomUUID(), lifecycle,
      asset: weightStore(stateDir), ...settings, stopping: false,
      saveProfile(id, profile) {
        const write = writes.then(async () => {
          const next = new Map(selections).set(id, profile);
          const temporary = `${selectionPath}.${randomUUID()}.part`;
          try {
            await writeFile(temporary, JSON.stringify(Object.fromEntries(next)), { flag: 'wx', mode: 0o600 });
            await rename(temporary, selectionPath);
            selections.set(id, profile);
          } finally { await rm(temporary, { force: true }); }
        });
        writes = write.catch(() => {});
        return write;
      },
      changed() {
        if (dirty || owner.stopping) return;
        dirty = true;
        if (heartbeatTask) return;
        // Coalesce changes but publish them ahead of the idle heartbeat.
        // In particular the router needs to see a draining worker before
        // waiters time out during a cancellation.
        clearTimeout(heartbeatTimer);
        heartbeatTimer = setTimeout(publish, 10);
      },
    };
    // Administrative acknowledgments and heartbeat updates share one ordering.
    const snapshot = () => ({ version: 1, epoch: owner.epoch, seq: ++seq,
      workers: [...workers.values()].map(worker => worker.snapshot()) });
    async function sync(action) {
      return requestJson(`${router}/v1/workers/${config.id}/${action}`, 'POST', enrollmentToken,
        snapshot(),
        AbortSignal.timeout(Math.max(250, Math.min(minHeartbeat, 5_000))));
    }
    function publish() {
      heartbeatTimer = undefined;
      if (owner.stopping) return;
      dirty = false;
      heartbeatTask = sync(registered ? 'heartbeat' : 'register').then(() => { registered = true; }, () => { registered = false; }).finally(() => {
        heartbeatTask = undefined;
        if (!owner.stopping) heartbeatTimer = setTimeout(publish, dirty ? 10 : minHeartbeat);
      });
    }
    for (const worker of config.workers) {
      const selected = selections.get(worker.id) ?? worker.profile;
      const profile = profiles.get(selected);
      if (typeof worker.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(worker.id) ||
          /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(worker.id) || workers.has(worker.id) || !profile ||
          !Array.isArray(worker.devices) || !worker.devices.length || worker.devices.length > 16 ||
          (worker.devices.length > 1 && profile.groupedDevices !== true)) throw Error('Invalid worker name, profile or device assignment');
      for (const device of worker.devices) {
        if (!available.has(device) || used.has(device)) throw Error('GPU unavailable or assigned twice');
        used.add(device);
      }
      const port = integer(worker.port, 1024, 65535, 'invalid_engine_port');
      if (ports.has(port)) throw Error('Worker ports must be unique');
      ports.add(port);
      workers.set(worker.id, new EngineWorker({ ...worker, profile: selected }, owner));
    }
    const lockDir = config.deviceLockDir ?? (config.allowSimulation ? join(stateDir, 'devices') : join(tmpdir(), 'dsh-inference-devices'));
    if (!isAbsolute(lockDir)) throw Error('GPU lock directory must be absolute');
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    for (const id of used) {
      const path = join(lockDir, `${createHash('sha256').update(id).digest('hex')}.lock.sqlite`);
      deviceLocks.push(acquireSqliteLock(path, id, 'GPU is locked by another manager'));
    }
    const server = await listen(config, 8791, async (req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') {
        send(res, 200, { status: 'ok', readyWorkers: [...workers.values()].filter(worker => worker.state === 'ready').length });
        return;
      }
      const match = /^\/v1\/workers\/([^/]+)\/(generate|drain|resume|profile|status)$/.exec(req.url);
      if (!match) fail(404, 'not_found');
      authorize(req, controlToken);
      const worker = workers.get(match[1]);
      const action = match[2];
      if (!worker) fail(404, 'unknown_worker');
      if (req.method === 'GET' && action === 'status') {
        send(res, 200, { ...worker.snapshot(), operation: worker.operation });
        return;
      }
      if (req.method !== 'POST' || action === 'status') fail(404, 'not_found');
      if (owner.stopping) fail(503, 'manager_stopping');
      const body = await json(req, action === 'generate' ? settings.maxBody : 1024);
      if (action === 'generate') return worker.generate(body, res);
      if (worker.operation?.status === 'pending') fail(409, 'worker_profile_change_pending');
      if (action === 'drain') worker.drain();
      if (action === 'resume') worker.resume();
      if (action === 'profile') {
        if (worker.yielding) fail(409, 'ocr_owns_device');
        const profile = profiles.get(body.profile);
        if (!profile || (worker.devices.length > 1 && profile.groupedDevices !== true)) fail(400, 'profile_not_approved_for_worker');
        worker.operation = { profile: profile.id, status: 'pending' };
        worker.profileChange = worker.changeProfile(profile);
        send(res, 202, { ...worker.operation, snapshot: snapshot() });
        return;
      }
      send(res, 200, { ...worker.snapshot(), snapshot: snapshot() });
    });
    const processes = [...workers.values()].map(worker => worker.supervise());
    clearTimeout(heartbeatTimer);
    publish();
    return { server, close() {
      if (closing) return closing;
      closing = (async () => {
        owner.stopping = true;
        lifecycle.abort();
        clearTimeout(heartbeatTimer);
        await heartbeatTask;
        for (const worker of workers.values()) worker.drain();
        // A draining manager is still live. Keep its leases valid until the
        // last response completes or the configured grace period ends.
        const closed = new Promise(resolve => server.close(resolve));
        const deadline = performance.now() + settings.drainTimeoutMs;
        let nextBeat = 0;
        let beat;
        do {
          if (!beat && performance.now() >= nextBeat) {
            nextBeat = performance.now() + minHeartbeat;
            beat = sync(registered ? 'heartbeat' : 'register')
              .then(() => { registered = true; }, () => { registered = false; })
              .finally(() => { beat = undefined; });
          }
          if (![...workers.values()].some(worker => worker.active.size)) break;
          await delay(25);
        } while (performance.now() < deadline);
        for (const worker of workers.values()) worker.cycle.abort();
        await beat;
        await Promise.allSettled(processes);
        await Promise.allSettled([...workers.values()].map(worker => worker.profileChange));
        if (registered) await sync('unregister').catch(() => {});
        server.closeAllConnections();
        await closed;
        if ([...workers.values()].some(worker => worker.engineCleanupFailed)) throw Error('Engine cleanup failed, GPU locks retained');
        await releaseLock();
      })();
      return closing;
    } };
  } catch (err) {
    await releaseLock();
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(startManager).catch(err => { console.error(err.message); process.exitCode = 1; });
}
