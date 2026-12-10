// Connects the desktop app (the dashboard installed from Claude as an app) to the dashboard.
// The app starts this with `node bridge.js`, sends each /api request as one JSON line on stdin,
// and gets each answer back as one JSON line on stdout:
//   in:  {"id":1,"method":"GET","path":"/api/state"}
//   out: {"id":1,"code":200,"data":{...}}
// If the console dashboard (start.cmd) is already running, requests are passed on to it.
// Otherwise this runs the dashboard itself, so http://localhost:<port>/ works too while the app is open.
// It stops when the app closes (stdin ends).
import readline from 'node:readline';
import { config } from './lib/config.js';

// stdout carries answers only: everything the dashboard logs goes to stderr.
console.log = console.error;
const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

const base = `http://127.0.0.1:${config.port}`;

async function consoleRunning() {
  try { return (await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

let handle;
if (await consoleRunning()) {
  handle = async (method, url, body) => {
    try {
      const r = await fetch(base + url.pathname + url.search, {
        method, signal: AbortSignal.timeout(config.appTimeoutSeconds * 1000),
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      return [r.status, await r.json().catch(() => ({}))];
    } catch {
      // The console window was closed: stop, and the app starts this again to run the dashboard itself.
      console.error('The console dashboard stopped');
      process.exit(3);
    }
  };
  write({ ready: true, mode: 'console' });
} else {
  const server = await import('./lib/server.js');
  server.start();
  handle = server.handle;
  write({ ready: true, mode: 'app' });
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let id = null;
  try {
    const msg = JSON.parse(line);
    id = msg.id;
    const [code, data] = await handle(msg.method === 'POST' ? 'POST' : 'GET', new URL(String(msg.path), 'http://localhost'), msg.body ?? null);
    write({ id, code, data });
  } catch (e) {
    console.error(e);
    write({ id, code: 400, data: { error: e.message } });
  }
}).on('close', () => setTimeout(() => process.exit(0), 100));
