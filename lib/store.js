// History: which devices exist, when they were online, and how much data they used.
import { DatabaseSync } from 'node:sqlite';

const OFFLINE_AFTER = 60_000;      // ignore Wi-Fi dropouts shorter than this
const GAP = 10 * 60_000;           // a longer gap in polling ends what we can claim to know
const MAX_BYTES_PER_MS = 150_000;  // a little over 1 Gbit/s
const SPEED_WINDOW = 60_000;       // live speed is averaged over this long

const day = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const isPrivate = (mac) => (parseInt(mac.slice(0, 2), 16) & 2) !== 0;
const badCounter = (d) => !(d.rx >= 0 && d.tx >= 0 && d.rx < 1e15 && d.tx < 1e15)
  || (Math.min(d.rx, d.tx) < 100 && Math.max(d.rx, d.tx) > 1e9);

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.live = new Map();       // latest hub reading per MAC
    this.rates = new Map();      // recent hub totals per MAC, for live speed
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
      CREATE INDEX IF NOT EXISTS sessions_open ON sessions (mac) WHERE ended = 0;
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT, mac TEXT, rx INTEGER NOT NULL, tx INTEGER NOT NULL, PRIMARY KEY (day, mac));`);
    // Added later: a type you set, which replaces the hub's guess. Empty means use the hub's.
    if (!this.all(`PRAGMA table_info(devices)`).some((c) => c.name === 'my_type')) {
      this.db.exec(`ALTER TABLE devices ADD COLUMN my_type TEXT NOT NULL DEFAULT ''`);
    }
    // Events copied from the hub's own log, so History covers times this PC was off.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS log_events (
        key TEXT PRIMARY KEY, t INTEGER NOT NULL, exact INTEGER NOT NULL, kind TEXT NOT NULL,
        mac TEXT, ip TEXT, name TEXT, via TEXT, band TEXT, approx INTEGER NOT NULL DEFAULT 0,
        source TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS log_events_t ON log_events (t);
      CREATE TABLE IF NOT EXISTS log_gaps (start INTEGER NOT NULL, end INTEGER NOT NULL);`);
    // Hub and internet response times measured from this PC (milliseconds; NULL = no answer).
    this.db.exec(`CREATE TABLE IF NOT EXISTS health (t INTEGER PRIMARY KEY, hub REAL, net REAL);`);
  }

  saveHealth({ hub, net }, now = Date.now()) {
    this.run(`INSERT OR REPLACE INTO health VALUES (?,?,?)`, now, hub, net);
    if (now - (this.prunedAt ?? 0) > 3_600_000) {   // keep 31 days
      this.prunedAt = now;
      this.run(`DELETE FROM health WHERE t<?`, now - 31 * 864e5);
    }
  }

  // Health over a period: the latest check, a summary, chart buckets and a list of problems.
  health(from, now = Date.now()) {
    const rows = this.all(`SELECT * FROM health WHERE t>=? ORDER BY t`, from);
    const span = now - from, size = span <= 864e5 ? 5 * 60_000 : span <= 7 * 864e5 ? 30 * 60_000 : 2 * 3_600_000;
    const STEP = 60_000;   // checks further apart than this mean the PC or dashboard was off
    const buckets = new Map();
    for (let t = Math.floor(from / size) * size; t <= now; t += size) buckets.set(t, { t, n: 0, netFail: 0, hubFail: 0, net: 0, hub: 0, netOk: 0, hubOk: 0 });
    for (const r of rows) {
      const b = buckets.get(Math.floor(r.t / size) * size); if (!b) continue;
      b.n++;
      if (r.net == null) b.netFail++; else { b.net += r.net; b.netOk++; }
      if (r.hub == null) b.hubFail++; else { b.hub += r.hub; b.hubOk++; }
    }
    const chart = [...buckets.values()].map((b) => ({ t: b.t, n: b.n, netFail: b.netFail, hubFail: b.hubFail,
      net: b.netOk ? b.net / b.netOk : null, hub: b.hubOk ? b.hub / b.hubOk : null }));

    // Problems: two or more failed checks in a row, and stretches nothing was measured.
    const events = [];
    let run = [];
    const close = (next) => {
      if (run.length >= 2) {
        const hubDown = run.filter((r) => r.hub == null).length > run.length / 2;
        events.push({ kind: hubDown ? 'hub' : 'internet', start: run[0].t, end: next ? next.t : run.at(-1).t, open: !next });
      }
      run = [];
    };
    let prev = null, measured = 0;
    for (const r of rows) {
      if (prev && r.t - prev.t > STEP) {
        close(null);
        if (r.t - prev.t > 2 * STEP) events.push({ kind: 'off', start: prev.t, end: r.t });
      } else if (prev) measured += r.t - prev.t;
      if (r.net == null) run.push(r); else close(r);
      prev = r;
    }
    close(null);
    if (prev && now - prev.t > 2 * STEP) events.push({ kind: 'off', start: prev.t, end: now, open: true });
    if (rows.length && rows[0].t - from > 2 * STEP && from > this.healthStart()) events.push({ kind: 'off', start: from, end: rows[0].t });

    const ok = rows.filter((r) => r.net != null), hubOk = rows.filter((r) => r.hub != null);
    const avg = (a, k) => (a.length ? a.reduce((s, r) => s + r[k], 0) / a.length : null);
    const sorted = ok.map((r) => r.net).sort((a, b) => a - b);
    const problems = events.filter((e) => e.kind !== 'off');
    return {
      latest: rows.at(-1) ?? null, size, chart, events: events.sort((a, b) => b.start - a.start),
      summary: { checks: rows.length, measuredFrom: Math.max(from, this.healthStart() ?? now), measured,
        upPct: rows.length ? ok.length / rows.length * 100 : null, netAvg: avg(ok, 'net'), hubAvg: avg(hubOk, 'hub'),
        netP95: sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : null,
        problems: problems.length, downtime: problems.reduce((s, e) => s + e.end - e.start, 0) },
    };
  }

  healthStart() { return this.one(`SELECT MIN(t) t FROM health`)?.t ?? null; }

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

      for (const d of readings) {
        let row = this.one(`SELECT * FROM devices WHERE mac=?`, d.mac);
        const isNew = !row;
        if (isNew) {
          this.run(`INSERT INTO devices (mac,hub_name,type,status,first_seen) VALUES (?,?,?,?,?)`,
            d.mac, d.name, d.type, firstRun ? 'known' : 'new', d.firstSeen ?? now);
          row = this.one(`SELECT * FROM devices WHERE mac=?`, d.mac);
        }
        this.run(`UPDATE devices SET hub_name=COALESCE(NULLIF(?,''),hub_name), type=COALESCE(NULLIF(?,''),type),
          last_seen=MAX(COALESCE(last_seen,0),?) WHERE mac=?`, d.name, d.type, d.online ? now : d.lastSeen ?? 0, d.mac);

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

        this.count(d, row, now);
      }
      this.run(`UPDATE sessions SET ended=1 WHERE ended=0 AND last<?`, now - OFFLINE_AFTER);
      this.run(`INSERT OR REPLACE INTO meta VALUES ('last_poll',?)`, String(now));
      if (firstRun) this.run(`INSERT INTO meta VALUES ('started',?)`, String(now));
      return out;
    });
    this.live = new Map(readings.map((d) => [d.mac, d]));
    return alerts;
  }

  // The hub reports running totals; usage is the change between readings.
  count(d, row, now) {
    if (d.rx === null || badCounter(d)) { this.rates.delete(d.mac); return; }
    // Live speed: the hub updates its totals every 10 seconds or so, so average over the last minute.
    const s = (this.rates.get(d.mac) ?? []).filter((x) => now - x.t <= SPEED_WINDOW);
    if (s.length && (d.rx < s.at(-1).rx || d.tx < s.at(-1).tx)) s.length = 0;   // totals reset
    s.push({ t: now, rx: d.rx, tx: d.tx });
    this.rates.set(d.mac, s);
    if (row.counted_at) {
      const rx = d.rx - row.rx, tx = d.tx - row.tx;
      const max = (now - row.counted_at) * MAX_BYTES_PER_MS;
      // Totals that fall (a hub reboot) or jump impossibly just reset the baseline.
      if (rx >= 0 && tx >= 0 && rx <= max && tx <= max && rx + tx > 0) {
        this.run(`INSERT INTO usage VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET rx=rx+excluded.rx, tx=tx+excluded.tx`,
          day(now), d.mac, rx, tx);
      }
    }
    this.run(`UPDATE devices SET rx=?, tx=?, counted_at=? WHERE mac=?`, d.rx, d.tx, now, d.mac);
  }

  devices(now = Date.now()) {
    const open = new Map(this.all(`SELECT mac,start,exact FROM sessions WHERE ended=0`).map((s) => [s.mac, s]));
    const today = new Map(this.all(`SELECT * FROM usage WHERE day=?`, day(now)).map((u) => [u.mac, u]));
    const rows = this.all(`SELECT * FROM devices`);
    return rows.map((r) => {
      const l = this.live.get(r.mac), s = open.get(r.mac), u = today.get(r.mac);
      const priv = isPrivate(r.mac);
      // Only suggest a match when it is the only candidate: several phones may all be called iPhone.
      const twins = r.status !== 'known' && priv && r.hub_name
        ? rows.filter((o) => o.mac !== r.mac && o.status === 'known' && o.hub_name === r.hub_name && isPrivate(o.mac)) : [];
      return {
        mac: r.mac, name: r.label || r.hub_name || r.mac, label: r.label, hubName: r.hub_name,
        type: r.my_type || r.type, myType: r.my_type, hubType: r.type, status: r.status, private: priv, linkedTo: r.linked_to, maybe: twins.length === 1 ? twins[0].mac : null,
        firstSeen: r.first_seen, lastSeen: r.last_seen, online: !!s, since: s?.start ?? null, sinceExact: !!s?.exact,
        ip: l?.ip ?? '', link: l?.link ?? '', via: l?.via ?? '', signal: l?.signal ?? null,
        rx: u?.rx ?? 0, tx: u?.tx ?? 0, ...this.speed(r.mac, !!s),
        usage: !l || l.rx === null ? 'none' : badCounter(l) ? 'faulty' : 'ok',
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

  usageSince(from) { return this.all(`SELECT * FROM usage WHERE day>=? ORDER BY day`, from); }
  meta(k) { return this.one(`SELECT v FROM meta WHERE k=?`, k)?.v ?? null; }
}
