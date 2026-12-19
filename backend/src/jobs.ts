import { logger } from './core/logger.js';
import { pruneRateLimits } from './core/rateLimit.js';
import type { Job } from './core/module.js';
import { moduleDefs } from './modules/index.js';

const timers: NodeJS.Timeout[] = [];

const coreJobs: Job[] = [{ name: 'prune-rate-limits', intervalMs: 3_600_000, run: pruneRateLimits }];

export function startJobs(): void {
  for (const job of [...coreJobs, ...moduleDefs.flatMap((m) => m.jobs ?? [])]) {
    let running = false;
    const t = setInterval(() => {
      if (running) return;
      running = true;
      job
        .run()
        .catch((err) => logger.error({ err, job: job.name }, 'job failed'))
        .finally(() => {
          running = false;
        });
    }, job.intervalMs);
    t.unref();
    timers.push(t);
  }
}

export function stopJobs(): void {
  for (const t of timers.splice(0)) clearInterval(t);
}
