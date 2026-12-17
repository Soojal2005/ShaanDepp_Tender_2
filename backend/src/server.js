/**
 * Process entry point: configuration -> database -> migrations -> baseline
 * data -> background jobs -> HTTP server.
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

const bgDb = Object.create(db, {
  withContext: { value: (ctx, fn) => db.withBackgroundContext(ctx, fn) },
});
const jobs = createJobs(bgDb);
const scheduler = config.jobsEnabled ? startScheduler(bgDb, jobs) : null;

const app = createApp({ db, jobs, schedulerRunning: Boolean(scheduler) });
const server = app.listen(config.port, () => {
  log.info('API listening', {
    port: config.port,
    env: config.env,
    database: db.kind,
    mail: config.mail.dryRun ? 'dry_run' : 'live',
    tenderbookSync: config.tenderbook.enabled,
    jobs: scheduler ? scheduler.count : 'off',
  });
  // Warm the market-analytics cache in the background so the first visit to the
  // Reports & Analytics page does not wait on the catalogue scan.
  getMarketOverview(db).then(
    () => log.info('market analytics cache warmed'),
    (err) => log.warn('market analytics warm-up failed (will retry lazily)', { error: err.message })
  );
});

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
