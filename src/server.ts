import { createServer, type RequestListener } from 'node:http';
import { config } from './config/env.js';
import { startupFailure } from './utils/startup-error.js';
let handler: RequestListener | undefined;
let closeDatabase: (() => Promise<void>) | undefined;
let stopWorker: (() => Promise<void>) | undefined;
let stopPurchaseWorker: (() => Promise<void>) | undefined;
let drainEmails: (() => Promise<void>) | undefined;
let stopPush: (() => Promise<void>) | undefined;
let stopping = false;
const server = createServer((req, res) => {
  if (handler) return handler(req, res);
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
  res.end(
    JSON.stringify({ error: 'Backend sedang menyiapkan database. Coba kembali sebentar lagi.' }),
  );
});
async function stop() {
  if (stopping) return;
  stopping = true;
  handler = undefined;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  await stopWorker?.();
  await stopPurchaseWorker?.();
  await stopPush?.();
  await closed;
  await drainEmails?.();
  await closeDatabase?.();
  process.exit(0);
}
try {
  // Reserve the port before opening database connections.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.PORT, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { closeDb } = await import('./db/index.js');
  closeDatabase = closeDb;
  // Apply reviewed migrations explicitly before starting an API or worker.
  const { checkDatabase } = await import('./repositories/system.repository.js');
  await checkDatabase();
  const { app } = await import('./app.js');
  const { drainPasswordResetEmails } = await import('./services/password-reset-email.service.js');
  drainEmails = drainPasswordResetEmails;
  if (config.RUN_WORKER === 'true') {
    const { startWorker } = await import('./services/worker.service.js');
    stopWorker = startWorker();
  }
  if (config.RUN_PV_WORKER === 'true') {
    const { startPurchaseWorker } = await import('./services/pv-purchase-delivery.service.js');
    stopPurchaseWorker = startPurchaseWorker();
  }
  const { startApprovalPush } = await import('./services/approval-notifications.service.js');
  stopPush = startApprovalPush();
  handler = app;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(`IMP API ready: ${config.BETTER_AUTH_URL} | Mode Accurate dikelola di Settings`);
} catch (error) {
  console.error(
    JSON.stringify({
      event: 'server.start.failed',
      ...startupFailure(error, config.PORT),
    }),
  );
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabase?.().catch(() => {});
  process.exit(1);
}
