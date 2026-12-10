// History: which devices exist and when they were online, plus live speed from the hub's running totals.
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

const OFFLINE_AFTER = 60_000;      // ignore Wi-Fi dropouts shorter than this
const GAP = 10 * 60_000;           // a longer gap in polling ends what we can claim to know
const SPEED_WINDOW = 60_000;       // live speed is averaged over this long

const isPrivate = (mac) => (parseInt(mac.slice(0, 2), 16) & 2) !== 0;
const badCounter = (d) => !(d.rx >= 0 && d.tx >= 0 && d.rx < 1e15 && d.tx < 1e15)
  || (Math.min(d.rx, d.tx) < 100 && Math.max(d.rx, d.tx) > 1e9);

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.live = new Map();       // latest hub reading per MAC
    this.rates = new Map();      // recent hub totals per MAC, for live speed
    this.traffic = [];           // download and upload across all devices at each reading, in memory only
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS devices (
        mac TEXT PRIMARY KEY, hub_name TEXT, type TEXT, label TEXT DEFAULT '', owner TEXT DEFAULT '',
        status TEXT NOT NULL,           -- known | new | watch
        first_seen INTEGER, last_seen INTEGER, linked_to TEXT,
        rx INTEGER, tx INTEGER, counted_at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY, mac TEXT NOT NULL, start INTEGER NOT NULL, exact INTEGER NOT NULL,
        last INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0, end_exact INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS sessions_start ON sessions (start);
      CREATE INDEX IF NOT EXISTS sessions_open ON sessions (mac) WHERE ended = 0;`);
    // Added later: a type you set, which replaces the hub's guess. Empty means use the hub's.
    if (!this.all(`PRAGMA table_info(devices)`).some((c) => c.name === 'my_type')) {
      this.db.exec(`ALTER TABLE devices ADD COLUMN my_type TEXT NOT NULL DEFAULT ''`);
    }
    // Added later: whether the hub still lists the device. One removed in the hub's settings is left
    // out of the lists, but kept here so its name still shows in History, and comes back if it rejoins.
    if (!this.all(`PRAGMA table_info(devices)`).some((c) => c.name === 'listed')) {
      this.db.exec(`ALTER TABLE devices ADD COLUMN listed INTEGER NOT NULL DEFAULT 1`);
    }
    // Events copied from the hub's own log, so History covers times this PC was off.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS log_events (
        key TEXT PRIMARY KEY, t INTEGER NOT NULL, exact INTEGER NOT NULL, kind TEXT NOT NULL,
        mac TEXT, ip TEXT, name TEXT, via TEXT, band TEXT, approx INTEGER NOT NULL DEFAULT 0,
        source TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS log_events_t ON log_events (t);
      CREATE TABLE IF NOT EXISTS log_gaps (start INTEGER NOT NULL, end INTEGER NOT NULL);`);
  }

  all(sql, ...a) { return this.db.prepare(sql).all(...a); }
  one(sql, ...a) { return this.db.prepare(sql).get(...a); }
  run(sql, ...a) { return this.db.prepare(sql).run(...a); }

  tx(fn) {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // Records one hub reading. Returns the devices to alert about.
  record(readings, now = Date.now()) {
    const alerts = this.tx(() => {
      const out = [];
      const lastPoll = Number(this.one(`SELECT v FROM meta WHERE k='last_poll'`)?.v ?? 0);
      const firstRun = !lastPoll;
      const gap = now - lastPoll > GAP;
      if (gap) this.run(`UPDATE sessions SET ended=1, end_exact=0 WHERE ended=0`);
      // Only a complete reading gets here (readHub throws otherwise), so what's missing was removed.
      this.run(`UPDATE devices SET listed=0`);

      for (const d of readings) {
        let row = this.one(`SELECT * FROM devices WHERE mac=?`, d.mac);
        const isNew = !row;
        if (isNew) {
          this.run(`INSERT INTO devices (mac,hub_name,type,status,first_seen) VALUES (?,?,?,?,?)`,
            d.mac, d.name, d.type, firstRun ? 'known' : 'new', d.firstSeen ?? now);
          row = this.one(`SELECT * FROM devices WHERE mac=?`, d.mac);
        }
        this.run(`UPDATE devices SET hub_name=COALESCE(NULLIF(?,''),hub_name), type=COALESCE(NULLIF(?,''),type),
          last_seen=MAX(COALESCE(last_seen,0),?), listed=1 WHERE mac=?`, d.name, d.type, d.online ? now : d.lastSeen ?? 0, d.mac);

        let joined = false;
        if (d.online) {
          const open = this.one(`SELECT id FROM sessions WHERE mac=? AND ended=0`, d.mac);
          if (open) this.run(`UPDATE sessions SET last=? WHERE id=?`, now, open.id);
          else {
            joined = true;
            this.run(`INSERT INTO sessions (mac,start,exact,last) VALUES (?,?,?,?)`, d.mac, now, gap ? 0 : 1, now);
          }
        }
        if (isNew && !firstRun) out.push({ mac: d.mac, kind: 'new' });
        else if (joined && !gap && row.status === 'watch') out.push({ mac: d.mac, kind: 'watch' });

        this.rate(d, now);
      }
      this.run(`UPDATE sessions SET ended=1 WHERE ended=0 AND last<?`, now - OFFLINE_AFTER);
      this.run(`INSERT OR REPLACE INTO meta VALUES ('last_poll',?)`, String(now));
      if (firstRun) this.run(`INSERT INTO meta VALUES ('started',?)`, String(now));
      return out;
    });
    this.live = new Map(readings.map((d) => [d.mac, d]));
    this.recordTraffic(readings, now);
    return alerts;
  }

  // The hub reports running data totals; live speed is how fast they grow.
  rate(d, now) {
    if (d.rx === null || badCounter(d)) { this.rates.delete(d.mac); return; }
    // Live speed: the hub updates its totals every 10 seconds or so, so average over the last minute.
    const s = (this.rates.get(d.mac) ?? []).filter((x) => now - x.t <= SPEED_WINDOW);
    if (s.length && (d.rx < s.at(-1).rx || d.tx < s.at(-1).tx)) s.length = 0;   // totals reset
    s.push({ t: now, rx: d.rx, tx: d.tx });
    this.rates.set(d.mac, s);
  }

  // For the bar charts on Now: the last trafficMinutes of readings taken while the dashboard has
  // been running. Never saved, so there is nothing from before it started.
  recordTraffic(readings, now) {
    const speeds = readings.filter((d) => d.online).map((d) => this.speed(d.mac, true)).filter((s) => s.down !== null);
    this.traffic = this.traffic.filter((x) => now - x.t < config.trafficMinutes * 60_000);
    if (speeds.length) {
      this.traffic.push({ t: now, down: speeds.reduce((a, s) => a + s.down, 0), up: speeds.reduce((a, s) => a + s.up, 0) });
    }
  }

  devices() {
    const open = new Map(this.all(`SELECT mac,start,exact FROM sessions WHERE ended=0`).map((s) => [s.mac, s]));
    const rows = this.all(`SELECT * FROM devices`);
    return rows.map((r) => {
      const l = this.live.get(r.mac), s = open.get(r.mac);
      const priv = isPrivate(r.mac);
      // Only suggest a match when it is the only candidate: several phones may all be called iPhone.
      const twins = r.status !== 'known' && priv && r.hub_name
        ? rows.filter((o) => o.mac !== r.mac && o.status === 'known' && o.hub_name === r.hub_name && isPrivate(o.mac)) : [];
      return {
        mac: r.mac, name: r.label || r.hub_name || r.mac, label: r.label, hubName: r.hub_name,
        type: r.my_type || r.type, myType: r.my_type, hubType: r.type, status: r.status, private: priv, linkedTo: r.linked_to, maybe: twins.length === 1 ? twins[0].mac : null,
        firstSeen: r.first_seen, lastSeen: r.last_seen, listed: !!r.listed, online: !!s, since: s?.start ?? null, sinceExact: !!s?.exact,
        ip: l?.ip ?? '', link: l?.link ?? '', via: l?.via ?? '', signal: l?.signal ?? null,
        port: l?.port ?? '', address: l?.address ?? '', leaseSeconds: l?.leaseSeconds ?? null,
        ...this.speed(r.mac, !!s),
      };
    });
  }

  // Bytes per second over the last minute, or nulls when there isn't enough to tell.
  speed(mac, online) {
    const s = this.rates.get(mac);
    if (!online || !s || s.length < 2 || s.at(-1).t - s[0].t < 10_000) return { down: null, up: null };
    const secs = (s.at(-1).t - s[0].t) / 1000;
    return { down: (s.at(-1).rx - s[0].rx) / secs, up: (s.at(-1).tx - s[0].tx) / secs };
  }

  update(mac, { label, type, status, linkTo }) {
    if (!this.one(`SELECT 1 FROM devices WHERE mac=?`, mac)) return false;
    this.tx(() => {
      if (linkTo) {
        const o = this.one(`SELECT * FROM devices WHERE mac=?`, linkTo);
        if (o && linkTo !== mac) {
          this.run(`UPDATE devices SET label=?, my_type=?, status='known', linked_to=? WHERE mac=?`,
            o.label || o.hub_name || '', o.my_type || o.type || '', linkTo, mac);
        }
      }
      if (typeof label === 'string') this.run(`UPDATE devices SET label=? WHERE mac=?`, label.trim().slice(0, 60), mac);
      if (typeof type === 'string') this.run(`UPDATE devices SET my_type=? WHERE mac=?`, type.trim().slice(0, 40), mac);
      if (['known', 'watch'].includes(status)) this.run(`UPDATE devices SET status=? WHERE mac=?`, status, mac);
    });
    return true;
  }

  // Saves one reading of the hub's log (entries oldest first, already classified or null).
  saveLog(entries) {
    if (!entries.length) return 0;
    return this.tx(() => {
      const oldest = entries[0].t, newest = entries.at(-1).t;
      const before = Number(this.meta('log_newest') || 0);
      // If the oldest line we can see now is later than the newest line we saw last time,
      // the hub's log rolled over while the dashboard wasn't reading it.
      if (before && oldest > before) this.run(`INSERT INTO log_gaps VALUES (?,?)`, before, oldest);
      if (!this.meta('log_first')) this.setMeta('log_first', oldest);
      this.setMeta('log_newest', Math.max(before, newest));
      let added = 0;
      for (const e of entries) {
        if (!e.event) continue;
        const v = e.event;
        added += Number(this.run(`INSERT OR IGNORE INTO log_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          e.key, e.t, e.exact ? 1 : 0, v.kind, v.mac ?? null, v.ip ?? null, v.name ?? null, v.via ?? null,
          v.band ?? null, v.approx ? 1 : 0, v.source ?? null, v.detail ?? null).changes);
      }
      return added;
    });
  }

  setMeta(k, v) { this.run(`INSERT OR REPLACE INTO meta VALUES (?,?)`, k, String(v)); }

  // Builds the History timeline from the stored log events, newest first.
  // A device's log usually has several lines per connection (address, Wi-Fi, band), so these
  // are merged, and a leave followed by a quick rejoin (moving between Hub and Disc) is dropped.
  logHistory(ownIps = []) {
    const out = [];
    const rows = this.all(`SELECT * FROM log_events ORDER BY t, rowid`);
    const state = new Map();   // mac -> { online, lastJoin (item), pendingLeave (item) }
    const flush = (s, upTo) => {
      if (s.pending && s.pending.t + 3 * 60_000 <= upTo) { out.push(s.pending); s.online = false; s.pending = null; }
    };
    let burst = null;
    for (const r of rows) {
      for (const s of state.values()) flush(s, r.t);
      if (r.kind === 'join' || r.kind === 'leave') {
        const s = state.get(r.mac) ?? { online: null, lastJoin: null, pending: null };
        state.set(r.mac, s);
        if (r.kind === 'join') {
          if (s.pending) { s.pending = null; s.online = true; }               // a quick rejoin: not a real leave
          if (s.online && s.lastJoin && r.t - s.lastJoin.t < 3 * 60_000) {
            // Same connection, another line about it: fill in details.
            s.lastJoin.via ||= r.via; s.lastJoin.band ||= r.band; s.lastJoin.ip ||= r.ip; s.lastJoin.name ||= r.name;
          } else if (!s.online) {
            s.lastJoin = { t: r.t, kind: 'joined', mac: r.mac, ip: r.ip, name: r.name, via: r.via, band: r.band, exact: !!r.exact };
            out.push(s.lastJoin);
            s.online = true;
          }
        } else if (s.online !== false) {
          // An address lease ending is only a rough time; a Wi-Fi leave is exact. Keep the best one.
          if (s.pending && !s.pending.approx) continue;
          s.pending = { t: r.t, kind: 'left', mac: r.mac, ip: r.ip || s.lastJoin?.ip, name: r.name || s.lastJoin?.name,
            approx: !!r.approx, exact: !!r.exact };
        }
      } else if (r.kind === 'broadband') {
        // The hub retries every few seconds while broadband is down: show each run as one line.
        if (burst && r.t - burst.end < 10 * 60_000) { burst.end = r.t; burst.count++; } else {
          burst = { t: r.t, end: r.t, count: 1, kind: 'broadband', exact: !!r.exact };
          out.push(burst);
        }
      } else if (r.kind === 'restart') {
        const last = out.findLast((x) => x.kind === 'restart');
        if (last && r.t - last.t < 5 * 60_000) { last.detail ||= r.detail; continue; }
        out.push({ t: r.t, kind: 'restart', detail: r.detail, exact: !!r.exact });
      } else if (r.kind === 'admin' && !ownIps.includes(r.ip)) {
        out.push({ t: r.t, kind: 'admin', ip: r.ip, exact: !!r.exact });
      }
    }
    for (const s of state.values()) flush(s, Infinity);
    for (const g of this.all(`SELECT * FROM log_gaps`)) out.push({ t: g.end, start: g.start, kind: 'gap', exact: true });
    const first = Number(this.meta('log_first') || 0);
    if (first) out.push({ t: first, kind: 'start', exact: true });
    return out.sort((a, b) => b.t - a.t);
  }

  meta(k) { return this.one(`SELECT v FROM meta WHERE k=?`, k)?.v ?? null; }
}
