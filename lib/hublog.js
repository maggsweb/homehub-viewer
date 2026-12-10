// Reads the hub's event log. This needs the admin password (typed on the History tab), so it
// logs in, reads one page and logs out again. It only reads: nothing on the hub is changed.
import https from 'node:https';
import crypto from 'node:crypto';
import { config, hubOrigin } from './config.js';

export class LoginError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

function session() {
  let cookie = '';
  return (method, path, body) => new Promise((resolve, reject) => {
    const req = https.request({
      host: config.hubHost, port: config.hubPort, path, method, rejectUnauthorized: false,
      signal: AbortSignal.timeout(config.hubLogTimeoutSeconds * 1000),
      headers: { Referer: `${hubOrigin}/home.htm`, ...(cookie && { Cookie: cookie }),
        ...(body && { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }) },
    }, (res) => {
      const set = res.headers['set-cookie']?.map((c) => c.split(';')[0]).find((c) => c.startsWith('urn='));
      if (set) cookie = set;
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Returns the log's lines as text, in the order the hub gives them.
export async function readHubLog(password) {
  if (!/^[\x20-\x7e]+$/.test(password)) throw new LoginError('password', 'The password has characters the hub login does not handle');
  const request = session();
  await request('GET', '/');
  const login = await request('POST', '/login.cgi',
    `GO=home.htm&usr=admin&pws=${crypto.createHash('md5').update(password).digest('hex')}`);
  const answer = login.data.trim();
  if (answer === 'login_error') throw new LoginError('password', 'The hub says the password is wrong');
  if (answer === 'login_lock' || answer === 'attack_error') throw new LoginError('locked', 'The hub has locked admin login for a while');
  try {
    await request('GET', '/helpdesk.htm');
    const page = await request('GET', '/cgi/cgi_helpdesk.js');
    if (page.status !== 200) throw new Error(`Hub answered ${page.status} for the event log`);
    return parseLines(page.data);
  } finally {
    await request('POST', '/logout.cgi', 'GO=home.htm&usr=admin').catch(() => {});
  }
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { return unescape(s); } };

export function parseLines(text) {
  const at = text.match(/var\s+evtlog_list\s*=/);
  if (!at) throw new Error('The hub page has no event log');
  const body = text.slice(at.index, text.indexOf(';', at.index));
  return [...body.matchAll(/\[\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => decode(m[1]).trim()).filter(Boolean);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const STAMP = /^(\d{1,2}):(\d{2}):(\d{2}),\s*(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s*(.*)$/;

// Works out each line's full date. The hub's lines have no year, and its clock may be wrong for a
// few lines after a restart, before it syncs. Returns entries oldest first.
export function dateLines(lines, now = new Date()) {
  const raw = lines.map((line) => {
    const m = line.match(STAMP);
    if (!m) return null;
    const month = MONTHS.indexOf(m[5].toLowerCase());
    if (month < 0) return null;
    const [h, mi, s, d] = [m[1], m[2], m[3], m[4]].map(Number);
    return { stamp: line.slice(0, line.length - m[6].length).trim(), text: m[6], month, d, h, mi, s,
      v: ((month * 32 + d) * 24 + h) * 3600 + mi * 60 + s };
  }).filter(Boolean);
  // The hub may list newest first or oldest first; check which way times mostly run.
  let down = 0, up = 0;
  for (let i = 1; i < raw.length; i++) { if (raw[i].v < raw[i - 1].v) down++; else if (raw[i].v > raw[i - 1].v) up++; }
  const newestFirst = down >= up ? raw : [...raw].reverse();

  // Same text at the same moment can repeat, so number repeats to keep each line distinct.
  const seen = new Map();
  for (const e of [...newestFirst].reverse()) {
    const k = `${e.stamp}|${e.text}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    e.key = `${k}#${n}`;
  }

  let year = now.getFullYear();
  const newest = newestFirst[0];
  if (newest && new Date(year, newest.month, newest.d, newest.h, newest.mi, newest.s) > new Date(now.getTime() + 86_400_000)) year--;
  let prev = null;
  for (let i = 0; i < newestFirst.length; i++) {
    const e = newestFirst[i];
    if (prev) {
      if (e.v > prev.v) {
        if (prev.month <= 1 && e.month >= 10) year--;          // going back past New Year
        else { e.t = prev.t; e.exact = false; continue; }      // clock glitch: borrow the next valid time
      } else {
        // A line earlier than its neighbours on both sides is a clock glitch too.
        const ahead = newestFirst.slice(i + 1, i + 41);
        const between = ahead.filter((x) => x.v > e.v && x.v <= prev.v).length;
        const below = ahead.filter((x) => x.v <= e.v).length;
        if (between > below) { e.t = prev.t; e.exact = false; continue; }
      }
    }
    e.t = new Date(year, e.month, e.d, e.h, e.mi, e.s).getTime();
    e.exact = true;
    prev = e;
  }
  return newestFirst.reverse().map(({ key, t, exact, text }) => ({ key, t, exact, text }));
}

const macOf = (s) => s?.toUpperCase();
const MAC = '([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})';

// Turns one log line into an event, or null for the many lines that don't matter here.
export function classify(text) {
  let m;
  if ((m = text.match(new RegExp(`^DHCP device (Connected|Disconnected):\\s*([\\d.]+),\\s*${MAC},\\s*(.*)$`, 'i')))) {
    const name = m[4].trim();
    return { kind: m[1].toLowerCase() === 'connected' ? 'join' : 'leave', mac: macOf(m[3]), ip: m[2],
      name: name.toLowerCase() === 'unknown' ? '' : name, approx: m[1].toLowerCase() !== 'connected', source: 'address' };
  }
  if ((m = text.match(new RegExp(`station \\(([^)]*)\\)IF\\[([^\\]]+)\\]\\(${MAC}\\):STA\\(${MAC}\\).*\\bjoin\\b`, 'i')))) {
    return { kind: 'join', mac: macOf(m[4]), via: /disc/i.test(m[1]) ? 'Disc' : 'Hub',
      band: /5/.test(m[2]) ? '5 GHz' : /2\.?4/.test(m[2]) ? '2.4 GHz' : '', source: 'wifi' };
  }
  if ((m = text.match(new RegExp(`STA\\(${MAC}\\).*\\bleave\\b`, 'i')))) return { kind: 'leave', mac: macOf(m[1]), source: 'wifi' };
  if ((m = text.match(new RegExp(`^(5G|2\\.4G) Client associate from ${MAC}.*?(?:host\\s+(\\S+))?$`, 'i')))) {
    return { kind: 'join', mac: macOf(m[2]), band: m[1].startsWith('5') ? '5 GHz' : '2.4 GHz', name: m[3] ?? '', source: 'wifi' };
  }
  if ((m = text.match(new RegExp(`^(5G|2\\.4G) Client disassociate from ${MAC}`, 'i')))) return { kind: 'leave', mac: macOf(m[2]), source: 'wifi' };
  if (/^(System up|Booting firmware|System start)/i.test(text)) {
    return { kind: 'restart', detail: /PowerButton/i.test(text) ? 'power button' : '' };
  }
  if (/^PPP: Sending PADI/i.test(text)) return { kind: 'broadband' };
  if ((m = text.match(/admin login success(?:ful)?\s+(?:from|by)\s+([\d.]+)/i))) return { kind: 'admin', ip: m[1] };
  return null;
}
