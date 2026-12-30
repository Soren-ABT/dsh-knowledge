import { fixture, firstEvent, until } from './harness.mjs';

const workloads = Array.from({ length: 20 }, (_, index) => index % 5 === 0 ? 'hold' : `fixture-${index}`);
const parallelism = 6;

for (const slots of [1, 2, 4]) {
  const cleanup = [];
  try {
    const app = await fixture({ after: callback => cleanup.push(callback) }, {
      secondProfile: 'large', limits: { heartbeatTimeoutMs: 1_000, queueTimeoutMs: 10_000 },
    });
    const rigs = [app.firstConfig, app.secondConfig].slice(0, slots === 1 ? 1 : 2);
    const started = performance.now();
    for (const [index, config] of rigs.entries()) {
      if (slots === 4) config.workers.push({ id: 'extra', profile: 'large', devices: ['gpu1'], port: index === 0 ? app.extraEngine : app.secondExtraEngine });
      await app.register(config);
    }
    await until(async () => (await app.status()).managers.flatMap(manager => manager.workers).filter(worker => worker.state === 'ready').length === slots);
    const coldReadyMs = Math.round(performance.now() - started);
    const measuring = performance.now();
    let next = 0;
    let errors = 0;
    let peakActive = 0;
    let measuringActive = true;
    const metrics = (async () => {
      while (measuringActive) {
        peakActive = Math.max(peakActive, (await app.status()).active);
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    })();
    try {
      await Promise.all(Array.from({ length: parallelism }, async () => {
        while (next < workloads.length) {
          const index = next++;
          try {
            const result = await firstEvent(await app.request(`bench-${index}`, workloads[index]));
            if (!(await result.end()).includes('data: [DONE]')) errors += 1;
          } catch { errors += 1; }
        }
      }));
    } finally {
      measuringActive = false;
      await metrics;
    }
    const seconds = (performance.now() - measuring) / 1000;
    const { completed, failed, fallback, queueP95Ms, arrivalTtftP95Ms, admittedTtftP95Ms, outputTokens } = (await app.status()).metrics;
    console.log(JSON.stringify({ slots, rigs: rigs.length, parallelism, requests: workloads.length, coldReadyMs,
      peakActive, completed, errors: Math.max(errors, failed), fallbackFraction: fallback / workloads.length, queueP95Ms, arrivalTtftP95Ms,
      admittedTtftP95Ms, outputTokens, outputTokensPerSecond: Number((outputTokens / seconds).toFixed(2)) }));
    if (errors || completed !== workloads.length) process.exitCode = 1;
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}
