import { createApp } from './app.js';
import { config } from './core/config.js';
import { closePool } from './core/db.js';
import { logger } from './core/logger.js';
import { migrate } from './core/migrate.js';
import { startJobs, stopJobs } from './jobs.js';

async function main() {
  const cfg = config();
  await migrate();
  const app = createApp();
  const server = app.listen(cfg.PORT, () => logger.info({ port: cfg.PORT }, 'securebank api listening'));
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  startJobs();

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    stopJobs();
    server.close(() => void closePool().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  logger.fatal(e, 'failed to start');
  process.exit(1);
});
