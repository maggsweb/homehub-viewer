// Measures, from this PC, how quickly the hub and the internet answer. It only opens a
// connection and closes it again (no data is sent), so it needs no login and costs nothing.
import net from 'node:net';
import { config } from './config.js';

const TIMEOUT = config.checkTimeoutSeconds * 1000;
// Well-known public servers ("host:port"): the internet only counts as down if none answers.
const INTERNET = config.internetServers.map((s) => { const i = s.lastIndexOf(':'); return [s.slice(0, i), Number(s.slice(i + 1))]; });

// Milliseconds to open a TCP connection, or null if it failed or timed out.
export function probe(host, port) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const s = net.connect({ host, port, timeout: TIMEOUT });
    const done = (ms) => { s.destroy(); resolve(ms); };
    s.once('connect', () => done(Number(process.hrtime.bigint() - start) / 1e6));
    s.once('timeout', () => done(null));
    s.once('error', () => done(null));
  });
}

export async function checkHealth() {
  const [hub, ...nets] = await Promise.all([probe(config.hubHost, config.hubPort), ...INTERNET.map(([h, p]) => probe(h, p))]);
  const ok = nets.filter((n) => n != null);
  return { hub, net: ok.length ? Math.min(...ok) : null };
}
