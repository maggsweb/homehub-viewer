import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readHub } from './hub.js';
import { checkHealth } from './health.js';
import { Store } from './store.js';
import { notify } from './notify.js';
import { readHubLog, dateLines, classify, LoginError } from './hublog.js';
import { config, pageSettings } from './config.js';

// The dashboard itself: reads the hub on a timer and answers the page's /api requests.
// Used by server.js (the console window) and bridge.js (the desktop app).
const root = path.dirname(import.meta.dirname);
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const store = new Store(path.join(root, 'data', 'history.db'));
const hub = { ok: false, at: null, error: 'Waiting for the first reading' };

async function poll() {
  try {
    const alerts = store.record(await readHub());
    if (!hub.ok) console.log(new Date().toLocaleTimeString(), 'Reading the hub');
    Object.assign(hub, { ok: true, at: Date.now(), error: null });
    if (alerts.length && config.notifications) {
      const byMac = new Map(store.devices().map((d) => [d.mac, d]));
      const names = alerts.map((a) => byMac.get(a.mac).name).join(', ');
      const anyNew = alerts.some((a) => a.kind === 'new');
      notify(anyNew ? 'Unknown device on your network' : 'Watched device is back', names);
    }
  } catch (e) {
    if (hub.ok || !hub.at) console.error(new Date().toLocaleTimeString(), 'Hub:', e.message);
    Object.assign(hub, { ok: false, error: e.message });
  }
  setTimeout(poll, config.pollSeconds * 1000);
}

// Hub and internet response, timed from this PC. Runs on its own timer so a slow hub can't delay it.
let health = null;
async function pollHealth() {
  try {
    health = { ...(await checkHealth()), t: Date.now() };
    store.saveHealth(health, health.t);
  } catch (e) { console.error(new Date().toLocaleTimeString(), 'Health check:', e.message); }
  setTimeout(pollHealth, config.pollSeconds * 1000);
}

// The hub's event log needs the admin password. You type it on the History tab; it's kept in
// memory only, never saved to disk: until you log out or logForgetMinutes pass without History being
// open (so refreshing or switching tabs keeps you logged in).
const LOG_MINUTES = config.logMinutes;
const hubLog = { state: 'locked', at: null, message: null };
let held = null;            // { password, seen, read } while History is open
let reading = null;         // the read in progress, so two never overlap
// This PC's own addresses: its logins to read the log are left out of History.
const ownIps = () => Object.values(os.networkInterfaces()).flat().filter((i) => i?.family === 'IPv4').map((i) => i.address);

function forget() {
  held = null;
  if (hubLog.state === 'ok') Object.assign(hubLog, { state: 'locked', message: null });
}

async function readLog(password) {
  reading ??= (async () => {
    try {
      const entries = dateLines(await readHubLog(password)).map((e) => ({ ...e, event: classify(e.text) }));
      const added = store.saveLog(entries);
      console.log(new Date().toLocaleTimeString(), `Read the hub log (${entries.length} lines, ${added} new events)`);
      Object.assign(hubLog, { state: 'ok', at: Date.now(), message: null });
      return { ok: true };
    } catch (e) {
      console.error(new Date().toLocaleTimeString(), 'Hub log:', e.message);   // messages never include the password
      const wrong = e instanceof LoginError && e.kind === 'password';
      const locked = e instanceof LoginError && e.kind === 'locked';
      Object.assign(hubLog, { state: 'error', message: wrong ? 'The hub says that password is wrong.'
        : locked ? 'The hub has locked admin login after failed tries. Wait 15 minutes, then try again.'
          : `Couldn't read the hub log: ${e.message}` });
      return { ok: false, code: wrong ? 401 : locked ? 423 : 502 };
    } finally { reading = null; }
  })();
  return reading;
}

// While History is open, re-read every logMinutes; logForgetMinutes after the page stops checking in, forget the password.
setInterval(async () => {
  if (!held) return;
  if (Date.now() - held.seen > config.logForgetMinutes * 60_000) return forget();
  if (Date.now() - held.read >= LOG_MINUTES * 60_000) {
    held.read = Date.now();
    const r = await readLog(held.password);
    if (!r.ok) held = null;   // never retry a failed login on a timer: the hub locks after failed tries
  }
}, 30_000);

// Answers one /api request: [status code, JSON data]. `body` is the parsed JSON of a POST.
export async function handle(method, url, body) {
  if (method === 'GET') {
    if (url.pathname === '/api/state') {
      return [200, { settings: pageSettings, hub, health, historyUnlocked: !!held, started: Number(store.meta('started')) || null, devices: store.devices() }];
    }
    if (url.pathname === '/api/history') {
      if (held) held.seen = Date.now();
      return [200, { log: { ...hubLog, unlocked: !!held }, items: store.logHistory(ownIps()) }];
    }
    if (url.pathname === '/api/health') {
      const days = [1, 7, 30].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 1;
      return [200, store.health(Date.now() - days * 864e5)];
    }
    if (url.pathname === '/api/usage') return [200, store.usageSince(url.searchParams.get('from') ?? '')];
  }
  if (method === 'POST' && url.pathname === '/api/history/unlock') {
    const { password } = body ?? {};
    if (typeof password !== 'string' || !password) return [400, { error: 'Enter the hub password' }];
    const r = await readLog(password);
    if (!r.ok) return [r.code, { error: hubLog.message }];
    held = { password, seen: Date.now(), read: Date.now() };
    return [200, { ok: true }];
  }
  if (method === 'POST' && url.pathname === '/api/history/lock') { forget(); return [200, { ok: true }]; }
  if (method === 'POST' && url.pathname === '/api/device') {
    const { mac, ...change } = body ?? {};
    return store.update(String(mac), change) ? [200, { ok: true }] : [404, { error: 'No such device' }];
  }
  return [404, { error: 'Not found' }];
}

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/desktop.js': ['desktop.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const hosts = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);

async function readJson(req) {
  let body = '';
  for await (const c of req) { body += c; if (body.length > 10_000) throw new Error('Too large'); }
  return JSON.parse(body);
}

const server = http.createServer(async (req, res) => {
  const send = (code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  try {
    // Stops other websites in the browser from reading or changing anything here.
    if (!hosts.has(req.headers.host)) return send(403, { error: 'Forbidden' });
    const { origin } = req.headers;
    if (origin && !hosts.has(origin.replace('http://', ''))) return send(403, { error: 'Forbidden' });
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && files[url.pathname]) {
      const [file, type] = files[url.pathname];
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      return res.end(fs.readFileSync(path.join(root, 'public', file)));
    }
    let body = null;
    // Log out is sent as a beacon with no body; every other POST carries JSON.
    if (req.method === 'POST' && url.pathname !== '/api/history/lock') {
      if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'JSON only' });
      body = await readJson(req);
    }
    send(...await handle(req.method, url, body));
  } catch (e) {
    console.error(e);
    send(400, { error: e.message });
  }
});

// Starts reading the hub and serves the dashboard on http://localhost:<port>/.
export function start() {
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is in use. The dashboard may already be running.` : e.message);
    process.exit(1);
  });
  server.listen(config.port, '127.0.0.1', () => {
    console.log(`Router dashboard: http://localhost:${config.port}/`);
    poll();
    pollHealth();
  });
}
