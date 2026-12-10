// Reads the BT Smart Hub 2's public status pages. No login is needed or sent.
import https from 'node:https';
import { config, hubOrigin } from './config.js';

function get(path) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: config.hubHost, port: config.hubPort, path,
      rejectUnauthorized: false,                        // the hub's certificate is self-signed
      headers: { Referer: `${hubOrigin}/home.htm` },    // the hub answers 403 without this
      signal: AbortSignal.timeout(config.hubTimeoutSeconds * 1000),
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('error', reject);
      res.on('end', () => res.statusCode === 200
        ? resolve(body)
        : reject(new Error(`Hub answered ${res.statusCode} for ${path}`)));
    });
    req.on('error', reject);
  });
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

// Extracts `var name = [{k:'v',...},...]` as text; hub output is never executed.
function records(text, name) {
  const at = text.match(new RegExp(`var\\s+${name}\\s*=`));
  if (!at) throw new Error(`Hub response has no ${name}`);
  const end = text.indexOf(';', at.index);
  if (end < 0) throw new Error(`Hub response is cut short in ${name}`);
  return [...text.slice(at.index, end).matchAll(/\{([^{}]*)\}/g)].map(([, body]) =>
    Object.fromEntries([...body.matchAll(/(\w+):'([^']*)'/g)].map(([, k, v]) => [k, decode(v)])));
}

const clean = (s) => (!s || s === 'NA' || s === 'NULL' || s === 'Unknown' ? '' : s);
const isMac = (s) => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(s);
const hubTime = (s) => { const t = Date.parse(s); return t > 0 ? t : null; };

export async function readHub() {
  // One at a time: the hub is a small device.
  const main = await get('/cgi/cgi_basicMyDevice.js');
  const mesh = await get('/cgi/cgi_owl.js');

  const known = records(main, 'known_device_list');
  const rate = records(main, 'rate');
  const nodes = records(mesh, 'owl_tplg');
  const stations = records(mesh, 'owl_station');
  if (!known.length) throw new Error('Hub returned an empty device list');

  const nodeName = new Map(nodes.map((n) => [n.device_id, n.ordering === '1' ? 'Hub' : 'Disc']));
  const devices = new Map();
  const entry = (mac) => {
    if (!devices.has(mac)) {
      devices.set(mac, { mac, name: '', ip: '', type: '', firstSeen: null, lastSeen: null,
        online: false, link: '', via: '', signal: null, rx: null, tx: null });
    }
    return devices.get(mac);
  };

  for (const k of known) {
    const mac = k.mac?.toUpperCase();
    if (!isMac(mac ?? '')) continue;
    const name = clean(k.name);
    Object.assign(entry(mac), {
      name: isMac(name.toUpperCase()) ? clean(k.hostname) : name,
      ip: clean(k.ip), type: clean(k.device),
      firstSeen: hubTime(k.time_first_seen), lastSeen: hubTime(k.time_last_active),
      online: k.activity === '1',
      link: /^eth/.test(k.port) ? 'Cable' : k.port === 'wl0' ? '5 GHz' : k.port === 'wl1' ? '2.4 GHz' : '',
    });
  }
  // The mesh list is the better source for online state, band, signal and access point.
  for (const s of stations) {
    const mac = s.station_mac?.toUpperCase();
    if (!isMac(mac ?? '')) continue;
    const d = entry(mac);
    d.online = s.online === '1';
    d.link = { Ether: 'Cable', '5G': '5 GHz', '2.4G': '2.4 GHz' }[s.connect_type] ?? d.link;
    d.via = nodeName.get(s.parent_id) ?? '';
    d.signal = d.link !== 'Cable' && Number(s.signal_strength) < 0 ? Number(s.signal_strength) : null;
    d.ip ||= clean(s.station_ip);
    const alias = clean(s.station_name);
    if (!isMac(alias.toUpperCase())) d.name ||= alias;
    if (Number(s.last_connect) > 0) d.lastSeen = Number(s.last_connect) * 1000;
  }
  for (const r of rate) {
    const d = devices.get(r.mac?.toUpperCase());
    if (d) { d.rx = Number(r.rx); d.tx = Number(r.tx); }
  }
  for (const n of nodes) {
    for (const m of [n.device_mac, n.device_id, n.eth_mac]) {
      const d = devices.get(m?.toUpperCase());
      if (d) d.type = 'BT Wi-Fi equipment';
    }
  }
  return [...devices.values()];
}
