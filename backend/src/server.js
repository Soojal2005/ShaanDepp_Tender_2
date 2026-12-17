/**
 * Process entry point: configuration -> database -> migrations -> baseline
 * data -> HTTP server -> background jobs (deferred).
 *
 * The HTTP server starts BEFORE the scheduler so the container's healthcheck
 * passes quickly. During a rolling deploy the PaaS keeps the old container
 * alive until the new one is healthy; if both containers grab all Supabase
 * connections at once, neither can start. Deferring the scheduler by a few
 * seconds lets the old container drain first.
 */
import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb, getDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { DEMO_PASSWORD, seedBaseline, seedDemo } from './db/seed.js';
import { createJobs } from './jobs/definitions.js';
import { startScheduler } from './jobs/scheduler.js';
import { getMarketOverview } from './services/analytics.js';
import { shutdownGepnic } from './services/gepnic/index.js';
import { log } from './log.js';

process.on('uncaughtException', (err) => {
  log.error('uncaught exception — exiting', { error: err.message, stack: err.stack });
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  log.error('unhandled rejection — exiting', { error: err?.message, stack: err?.stack });
  process.exit(1);
});

let scheduler = null;
let server = null;

try {
  const db = await getDb();
  if (config.db.migrateOnStart) {
    const { applied } = await migrate(db);
    if (applied.length) log.info('database migrated', { applied });
  }
  await seedBaseline(db);
  if (config.seedDemo) {
    await seedDemo(db);
    log.warn('demo accounts available (development only)', { password: DEMO_PASSWORD });
  }

  const jobs = createJobs(db);

  // Start the HTTP server FIRST so the healthcheck passes and the PaaS can
  // stop the old container, freeing its database connections.
  const app = createApp({ db, jobs, schedulerRunning: config.jobsEnabled });
  server = app.listen(config.port, () => {
    log.info('API listening', {
      port: config.port,
      env: config.env,
      database: db.kind,
      mail: config.mail.dryRun ? 'dry_run' : 'live',
      tenderbookSync: config.tenderbook.enabled,
      jobs: config.jobsEnabled ? 'deferred' : 'off',
    });
  });

  // Defer scheduler + cache warm-up so the old deployment's connections drain
  // before catch-up jobs grab ours. 15 s in production, immediate otherwise.
  const schedulerDelay = config.isProd ? 15_000 : 0;
  setTimeout(() => {
    scheduler = config.jobsEnabled ? startScheduler(db, jobs) : null;
    if (scheduler) log.info('scheduler started', { jobs: scheduler.count });
    getMarketOverview(db).then(
      () => log.info('market analytics cache warmed'),
      (err) => log.warn('market analytics warm-up failed (will retry lazily)', { error: err.message })
    );
  }, schedulerDelay);

  async function shutdown(signal) {
    log.info('shutting down', { signal });
    scheduler?.stop();
    server.close(async () => {
      await shutdownGepnic().catch(() => {});
      await closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} catch (err) {
  log.error('startup failed — exiting', { error: err.message, stack: err.stack });
  process.exit(1);
}
