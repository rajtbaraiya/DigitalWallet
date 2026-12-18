import cluster from 'node:cluster';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { migrate, openDb } from './db.js';
import { createApp } from './app.js';

const { values: args } = parseArgs({ options: { workers: { type: 'string' } }, strict: false });

const PORT = Number(process.env.PORT ?? 3000);
const DB_FILE = resolve(process.env.DB_FILE ?? 'data/wallet.db');
const WORKERS = Number(args.workers ?? process.env.WORKERS ?? 1);
const ADMIN_KEY = process.env.ADMIN_KEY ?? 'dev-admin-key';

function startWorker() {
  const db = openDb(DB_FILE);
  const server = createServer(createApp(db, { adminKey: ADMIN_KEY }));
  server.keepAliveTimeout = 5000;
  server.listen(PORT, () => {
    if (WORKERS <= 1 || cluster.worker?.id === 1) {
      console.log(`Wallet API listening on http://localhost:${PORT}  (db: ${DB_FILE}, workers: ${WORKERS})`);
    }
  });
  const shutdown = () => server.close(() => { db.close(); process.exit(0); });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (cluster.isPrimary) {
  mkdirSync(dirname(DB_FILE), { recursive: true });
  const db = openDb(DB_FILE);
  migrate(db);
  db.close();

  if (WORKERS > 1) {
    // Several OS processes share one database file. This proves correctness does not depend on
    // everything running in a single thread.
    for (let i = 0; i < WORKERS; i++) cluster.fork();
    cluster.on('exit', (worker, code) => {
      if (code !== 0 && !worker.exitedAfterDisconnect) cluster.fork();
    });
  } else {
    startWorker();
  }
} else {
  startWorker();
}
