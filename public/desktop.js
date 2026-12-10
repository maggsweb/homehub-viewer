// Desktop app support. Installed from Claude as a desktop app, this page can't reach the hub
// itself, so it starts bridge.js with Node (from the dashboard's folder on this PC) and sends
// every /api request to it. Served by start.cmd (plain http on this PC), this file does nothing.
// Its settings come from config.json in that folder. The folder comes from app.json, which
// artifact.js writes when the app is published; it's asked for only if that folder has moved.
const local = location.protocol !== 'https:';

let bridge = null;                       // { send } once bridge.js says it's ready
let status = 'Starting the dashboard…';  // shown in place of the hub status until then

const $ = (id) => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null && k !== ''));
  return e;
}
// The dashboard's folder on this PC: the one published in app.json, or one entered here if that has moved.
let published = '';
const entered = () => { try { return localStorage.getItem('appFolder') ?? ''; } catch { return ''; } };
async function findFolder(desktop) {
  if (!published) try { published = (await (await fetch('app.json', { cache: 'no-store' })).json()).folder ?? ''; } catch { /* not published */ }
  for (const dir of [published, entered()]) if (dir && await desktop.fs.exists(`${dir}\\bridge.js`)) return dir;
  return '';
}
const folderInput = (value) => el('input', { value, placeholder: 'Folder with bridge.js and config.json',
  'aria-label': 'Dashboard folder', style: 'flex:1 1 280px' });

// The card above the tabs: says what's wrong and offers the one thing that fixes it.
function showCard(text, ...actions) {
  status = text;
  $('appcard').replaceChildren(el('p', { textContent: text, style: 'flex-basis:100%;font-size:15px' }), ...actions);
  $('appcard').hidden = false;
}

async function setup() {
  let claude;
  for (let i = 0; i < 50 && !(claude = window.claude); i++) await new Promise((r) => setTimeout(r, 100));
  const desktop = claude && await claude.use('desktop');
  if (!desktop?.childProcess) return offerInstall(desktop);
  desktop.app.dock.setIcon(drawIcon(256)).catch(() => {});
  if (await desktop.permissions.state('full-access') === 'granted') return start(desktop);
  askToStart(desktop);
}

// In a browser or beside a chat: the dashboard needs its desktop app.
async function offerInstall(desktop) {
  const state = await desktop?.install.state().catch(() => 'unavailable');
  const text = 'Home network reads your hub from this PC, so it runs as a desktop app.';
  if (state === 'installed' && desktop.install.open) {
    return showCard(text, el('button', { className: 'primary', textContent: 'Open the app', onclick: () => desktop.install.open() }));
  }
  if (state === 'available') {
    return showCard(text, el('button', { className: 'primary', textContent: 'Install as app', onclick: async () => {
      if (await desktop.install.request() === 'installed') showCard('Installed. Open Home network from your apps.');
    } }));
  }
  showCard(`${text} Install it from the Claude desktop app, then open it from your apps.`);
}

// First run in the app: full access is needed to run Node. Asked for from a click, never on load.
async function askToStart(desktop) {
  const state = await desktop.permissions.state('full-access');
  if (state === 'unavailable') return showCard('This app needs full access to run the dashboard, and that isn’t available here.');
  if (state === 'denied') {
    return showCard('Full access is turned off, so the app can’t run the dashboard. Turn it on in the app’s permissions.',
      el('button', { className: 'primary', textContent: 'Permissions', onclick: async () => { await desktop.permissions.manage(); setup(); } }));
  }
  showCard('To read your hub, the app runs the dashboard with Node from its folder on this PC. That needs full access.',
    el('button', { className: 'primary', textContent: 'Allow and start', onclick: async () => {
      const p = await desktop.permissions.request(['full-access', 'menu-bar']);
      if (p['full-access'] === 'granted') start(desktop); else askToStart(desktop);
    } }));
}

async function start(desktop) {
  const dir = await findFolder(desktop);
  const ask = (text) => {
    const input = folderInput(dir || entered() || published);
    showCard(text, input, el('button', { className: 'primary', textContent: 'Start', onclick: () => {
      try { localStorage.setItem('appFolder', input.value.trim()); } catch { /* not saved */ }
      start(desktop);
    } }));
  };
  if (!dir) {
    return ask(published ? `The dashboard isn’t in ${published} any more. Enter the folder it’s in now.` : 'Enter the folder the dashboard is in.');
  }
  let config;
  try { config = JSON.parse(await desktop.fs.readFile(`${dir}\\config.json`, 'utf8')); } catch (e) {
    return ask(`Couldn’t read config.json in ${dir}: ${e.message}`);
  }
  if (!(config.appTimeoutSeconds > 0)) return ask(`config.json in ${dir} has no appTimeoutSeconds.`);
  status = 'Starting the dashboard…';
  $('appcard').hidden = true;
  if (await desktop.permissions.state('menu-bar') === 'granted') {
    desktop.tray.set({ icon: drawIcon(32), iconIsTemplate: false, toolTip: 'Reading the hub while the app is open',
      menu: [{ label: 'Show Home network', click: () => desktop.window.show() }] }).catch(() => {});
  }
  launch(desktop, dir, config.appTimeoutSeconds * 1000);
}

let crashes = [];
function launch(desktop, dir, timeoutMs) {
  const p = desktop.childProcess.spawn('node', ['bridge.js'], { cwd: dir });
  const pending = new Map();
  let next = 1, buf = '', err = '';
  const send = (url, body) => new Promise((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('The dashboard didn’t answer')); }, timeoutMs);
    pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    p.stdin.write(`${JSON.stringify({ id, method: body ? 'POST' : 'GET', path: url, body })}\n`).catch((e) => pending.get(id)?.reject(e));
  });
  p.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ready) { bridge = { send }; dispatchEvent(new Event('bridgeready')); }
      else { pending.get(msg.id)?.resolve(msg); pending.delete(msg.id); }
    }
  });
  p.stderr.on('data', (chunk) => { err = (err + chunk).slice(-1500); });
  p.on('error', (e) => {
    bridge = null;
    showCard(`Couldn’t run Node, so the dashboard can’t start. Is Node.js installed? (${e.message})`,
      el('button', { textContent: 'Try again', onclick: () => start(desktop) }));
  });
  p.on('exit', (code) => {
    bridge = null;
    for (const w of pending.values()) w.reject(new Error('The dashboard stopped'));
    pending.clear();
    if (code === 3) return launch(desktop, dir, timeoutMs);   // the console dashboard closed: run it here instead
    crashes = [...crashes.filter((t) => Date.now() - t < 60_000), Date.now()];
    if (crashes.length < 3) { status = 'The dashboard stopped. Restarting…'; return setTimeout(() => launch(desktop, dir, timeoutMs), 2000); }
    const last = err.trim().split('\n').slice(-3).join(' ');
    showCard(`The dashboard keeps stopping${last ? `: ${last}` : '.'}`, el('button', { textContent: 'Try again', onclick: () => { crashes = []; start(desktop); } }));
  });
}

// The app's icon: a white Wi-Fi mark on the dashboard's blue.
function drawIcon(size) {
  const c = el('canvas', { width: size, height: size }), g = c.getContext('2d'), s = size / 256;
  g.fillStyle = '#2a6fc9';
  g.beginPath(); g.roundRect(0, 0, size, size, size * 0.22); g.fill();
  g.strokeStyle = '#fff'; g.lineCap = 'round'; g.lineWidth = 22 * s;
  for (const r of [44, 88]) { g.beginPath(); g.arc(128 * s, 176 * s, r * s, Math.PI * 1.25, Math.PI * 1.75); g.stroke(); }
  g.fillStyle = '#fff'; g.beginPath(); g.arc(128 * s, 176 * s, 15 * s, 0, Math.PI * 2); g.fill();
  return c.toDataURL('image/png');
}

if (!local) {
  window.transport = Promise.resolve(async (url, body) => {
    if (!bridge) throw Object.assign(new Error(status), { stopped: status });
    const { code, data } = await bridge.send(url, body);
    if (code >= 400) throw new Error(data?.error ?? `Error ${code}`);
    return data;
  });
  setup().catch((e) => showCard(`Couldn’t start: ${e.message}`));
}
