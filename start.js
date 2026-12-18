// One-command launcher: starts the backend API (which also serves the frontend page),
// waits until it is healthy, then opens the app in the browser.
//
//   node start.js              -> 1 process
//   node start.js --workers 4  -> 4 processes sharing one database
//   node start.js --no-open    -> do not open the browser
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    workers: { type: 'string', default: process.env.WORKERS ?? '1' },
    port: { type: 'string', default: process.env.PORT ?? '3000' },
    'no-open': { type: 'boolean', default: false },
  },
});

// 1. Node version check (node:sqlite needs 22.13+)
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js 22.13 or newer is required (you have ${process.version}). Get it from https://nodejs.org`);
  process.exit(1);
}

// 2. Find a free port, starting from the requested one.
// Binding alone is not enough: another app may hold only localhost (::1 or 127.0.0.1) while the
// wildcard bind still succeeds, and the browser would open THAT app. So also check whether anything
// answers on each loopback address.
function answers(host, port) {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    sock.setTimeout(300);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => resolve(false));
  });
}
function canBind(port) {
  return new Promise((resolve) => {
    const s = createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)));
    s.listen(port);
  });
}
async function isFree(port) {
  const [v4, v6] = await Promise.all([answers('127.0.0.1', port), answers('::1', port)]);
  return !v4 && !v6 && (await canBind(port));
}
let port = Number(args.port);
while (!(await isFree(port))) {
  console.log(`Port ${port} is busy, trying ${port + 1}...`);
  port++;
}

// 3. Start the backend (it also serves the frontend at /)
const server = spawn(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'server.js'), '--workers', args.workers],
  { cwd: ROOT, stdio: 'inherit', env: { ...process.env, PORT: String(port) } },
);
server.on('exit', (code) => process.exit(code ?? 0));
const stop = () => { server.kill(); setTimeout(() => process.exit(0), 500); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// 4. Wait until healthy, then open the browser
const url = `http://localhost:${port}`;
let ready = false;
for (let i = 0; i < 100 && !ready; i++) {
  try { ready = (await fetch(`${url}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 150)); }
}
if (!ready) {
  console.error('Server did not start. See the errors above.');
  stop();
} else {
  console.log(`\n  Wallet is running:`);
  console.log(`    Frontend : ${url}`);
  console.log(`    API      : ${url}/v1/...`);
  console.log(`    Health   : ${url}/health`);
  console.log(`\n  Press Ctrl+C to stop.\n`);
  if (!args['no-open']) {
    const [cmd, cmdArgs] =
      process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]]
      : ['xdg-open', [url]];
    spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
}
