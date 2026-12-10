const $ = (id) => document.getElementById(id);
// Builds elements with text nodes only: device names are chosen by the devices, so are never treated as HTML.
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') e.style.cssText = v;
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter((k) => k != null && k !== ''));
  return e;
}
const bytes = (n) => {
  if (!n) return '0';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'], i = Math.min(4, Math.floor(Math.log10(n) / 3)), v = n / 1000 ** i;
  return `${v.toFixed(i < 2 || v >= 100 ? 0 : 1)} ${u[i]}`;
};
// Network speeds are shown in bits per second, like broadband speeds.
const speed = (b) => { const v = b * 8; return v >= 1e6 ? `${(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)} Mb/s` : `${Math.round(v / 1e3)} kb/s`; };
// Below this speed (idleBelowKbps in config.json, in bytes per second here) a device counts as idle.
const ACTIVE = () => (state.settings?.idleBelowKbps ?? 0) * 125;
const time = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayName = (t) => {
  const d = new Date(t), y = new Date(); y.setDate(y.getDate() - 1);
  if (key(d) === key(new Date())) return 'Today';
  if (key(d) === key(y)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
};
const when = (t) => !t ? 'Unknown' : dayName(t) === 'Today' ? time(t) : `${dayName(t)} ${time(t)}`;
// In the desktop app, desktop.js sets window.transport, which passes requests to bridge.js instead.
const api = async (url, body) => {
  const t = await window.transport;
  if (t) return t(url, body);
  const r = await fetch(url, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `Error ${r.status}`);
  return r.json();
};

let state = { hub: {}, devices: [] }, log = {}, logFetched = 0, net = null, netFetched = 0, usage = [], view = 'now', editing = null;
const byMac = (mac) => state.devices.find((d) => d.mac === mac);

async function refresh() {
  try {
    state = await api('/api/state');
    // The hub log only changes every logMinutes, so History is fetched once a minute at most.
    if (view === 'history' && Date.now() - logFetched > 60_000) { log = await api('/api/history'); logFetched = Date.now(); }
    // Health history is fetched every 30 seconds at most; the live figures come with the state.
    if (view === 'network' && Date.now() - netFetched > 30_000) { net = await api(`/api/health?days=${$('nperiod').value}`); netFetched = Date.now(); }
    if (view === 'usage') usage = await api(`/api/usage?from=${range().from}`);
    render();
  } catch (e) {
    $('hub').className = 'bad'; $('hub').textContent = e.stopped ?? 'The dashboard has stopped. Run start.cmd to restart it.';
  }
}

function render() {
  const h = state.hub;
  $('hub').className = h.ok ? '' : 'bad';
  $('hub').textContent = h.ok ? `Updated ${new Date(h.at).toLocaleTimeString('en-GB')}` : h.at ? `Can't reach the hub since ${when(h.at)}` : 'Connecting to the hub…';
  $('hub').title = h.error ?? '';
  const focus = document.activeElement?.dataset?.focus;
  // Padlock on the History tab: open while the hub password is held, closed otherwise.
  const open = view === 'history' && log.log ? !!log.log.unlocked : !!state.historyUnlocked;
  $('hicon').textContent = open ? '🔓' : '🔒';
  $('hicon').title = open ? 'Unlocked: the hub password is entered' : 'Locked: enter the hub password on this tab to fetch new events';
  $('hicon').setAttribute('aria-label', open ? '(unlocked)' : '(locked)');
  renderAlerts();
  ({ now: renderNow, history: renderHistory, network: renderNetwork, usage: renderUsage })[view]();
  if (focus) document.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

let alertSig = '';
function renderAlerts() {
  const fresh = state.devices.filter((d) => d.status === 'new');
  document.title = fresh.length ? `(${fresh.length}) Home network` : 'Home network';
  const sig = JSON.stringify(fresh.map((d) => [d.mac, d.name, d.ip, d.maybe]));
  if (sig === alertSig) return;   // unchanged: don't have screen readers announce it again
  alertSig = sig;
  const act = (d, change) => async () => { await api('/api/device', { mac: d.mac, ...change }); refresh(); };
  $('alerts').replaceChildren(...fresh.map((d) => {
    const twin = d.maybe && byMac(d.maybe);
    return el('div', { class: 'alert' },
      el('p', {}, el('b', {}, 'Unknown device: '), d.name, d.ip ? ` (${d.ip})` : '', `, first seen ${when(d.firstSeen)}.`,
        d.private ? ' It uses a private Wi-Fi address, so it may be a phone or tablet you already know.' : ''),
      twin && el('button', { onclick: act(d, { linkTo: twin.mac }) }, `It's ${twin.name}`),
      el('button', { onclick: async () => { await act(d, { status: 'known' })(); openEdit(d.mac); } }, 'I know this one'),
      el('button', { onclick: act(d, { status: 'watch' }) }, 'Keep watching'));
  }));
}

const matches = (d, q) => !q || [d.name, d.hubName, d.ip, d.mac, d.type].some((s) => s?.toLowerCase().includes(q));
const sorts = {
  name: (a, b) => a.name.localeCompare(b.name), usage: (a, b) => b.rx + b.tx - a.rx - a.tx,
  signal: (a, b) => (a.signal ?? 0) - (b.signal ?? 0),
  speed: (a, b) => (b.down ?? 0) + (b.up ?? 0) - (a.down ?? 0) - (a.up ?? 0),
};
function renderNow() {
  const on = state.devices.filter((d) => d.online);
  const tile = (n, t) => el('div', { class: 'tile' }, el('b', {}, String(n)), el('span', {}, t));
  const busy = on.filter((d) => (d.down ?? 0) + (d.up ?? 0) >= ACTIVE()).length;
  $('tiles').replaceChildren(tile(on.length, 'devices online'),
    tile(speed(on.reduce((s, d) => s + (d.down ?? 0), 0)), `downloading now · ${busy} active`),
    tile(bytes(state.devices.reduce((s, d) => s + d.rx + d.tx, 0)), 'used today'));

  const q = $('search').value.trim().toLowerCase();
  const list = state.devices.filter((d) => matches(d, q) && COLUMNS.every((c) => !c.filter || !filters[c.key] || c.value(d) === filters[c.key]));
  const row = (d) => el('tr', { class: `click${d.online ? '' : ' off'}`, onclick: () => openEdit(d.mac) },
    el('td', {}, el('button', { class: 'linkish', 'data-focus': d.mac }, d.name),
      el('small', {}, [d.type, d.ip, d.status === 'new' && 'unknown'].filter(Boolean).join(' · '))),
    el('td', { class: 'watch' }, d.status === 'watch' ? el('span', { title: 'Watching: you get an alert when it comes back online', 'aria-label': 'Watching' }, '👁') : ''),
    el('td', {}, el('span', { class: 'dot' }), d.online ? 'Online' : 'Offline'),
    el('td', {}, d.online ? d.link || 'Unknown' : ''),
    el('td', {}, d.online ? d.via : ''),
    el('td', {}, d.online && d.signal != null ? [band(d.signal), el('small', {}, `${d.signal} dBm`)] : ''),
    el('td', { class: 'num' }, d.down == null ? '' : (d.down ?? 0) + (d.up ?? 0) < ACTIVE() ? el('span', { class: 'muted' }, 'Idle')
      : [speed(d.down + d.up), el('small', {}, `↓ ${speed(d.down)}  ↑ ${speed(d.up)}`)]),
    el('td', { class: 'num' }, d.usage === 'ok' || d.rx + d.tx ? [bytes(d.rx + d.tx), el('small', {}, `↓ ${bytes(d.rx)}  ↑ ${bytes(d.tx)}`)]
      : el('span', { class: 'muted' }, d.usage === 'faulty' ? 'Hub figure faulty' : 'Not reported')));
  $('groups').replaceChildren(el('div', { class: 'card group' },
    el('table', { class: 'devices' }, colgroup(),
      el('thead', { class: 'sr' }, el('tr', {}, COLUMNS.map((c) => el('th', {}, c.label)))),
      el('tbody', {}, list.sort((a, b) => b.online - a.online || sorts[$('sort').value](a, b)).map(row)))));
  const filtered = q || Object.entries(filters).some(([k, v]) => v && !(k === 'status' && v === 'Online'));
  if (!list.length) {
    $('groups').replaceChildren(el('div', { class: 'card empty' }, filtered ? 'No devices match these filters. ' : 'No devices online. ',
      filtered && el('button', { 'data-focus': 'clear-filters', onclick: resetFilters }, 'Clear filters')));
  }
}

// Column headers with a filter menu. Built once, so the 5-second refresh never closes an open menu.
const band = (s) => s >= -60 ? 'Strong' : s >= -70 ? 'Good' : s >= -78 ? 'Fair' : 'Weak';
const COLUMNS = [
  { label: 'Device', width: '23%' },
  { label: 'Watching', key: 'watch', width: '8%', filter: ['Watching', 'Not watching'], value: (d) => (d.status === 'watch' ? 'Watching' : 'Not watching') },
  { label: 'Status', key: 'status', width: '10%', filter: ['Online', 'Offline'], value: (d) => (d.online ? 'Online' : 'Offline'), initial: 'Online' },
  { label: 'Connection', key: 'link', width: '11%', filter: ['5 GHz', '2.4 GHz', 'Cable', 'Unknown'], value: (d) => (d.online ? d.link || 'Unknown' : '') },
  { label: 'Via', key: 'via', width: '8%', filter: ['Hub', 'Disc'], value: (d) => (d.online ? d.via : '') },
  { label: 'Signal', key: 'signal', width: '11%', filter: ['Strong', 'Good', 'Fair', 'Weak'], value: (d) => (d.online && d.signal != null ? band(d.signal) : '') },
  { label: 'Speed now', key: 'speed', width: '14%', num: true, filter: ['Active', 'Idle'], value: (d) => (d.down == null ? '' : (d.down ?? 0) + (d.up ?? 0) >= ACTIVE() ? 'Active' : 'Idle') },
  { label: 'Data today', width: '15%', num: true },
];
// Filter choices are kept in this browser. Storage can be blocked, so it is optional.
const saved = (() => { try { return JSON.parse(localStorage.getItem('filters')) ?? {}; } catch { return {}; } })();
const filters = Object.fromEntries(COLUMNS.filter((c) => c.filter).map((c) =>
  [c.key, saved[c.key] === '' || c.filter.includes(saved[c.key]) ? saved[c.key] : c.initial ?? '']));
const colgroup = () => el('colgroup', {}, COLUMNS.map((c) => el('col', { style: `width:${c.width}` })));
$('filters').append(colgroup(), el('thead', {}, el('tr', {}, COLUMNS.map((c) => el('th', { class: c.num ? 'num' : '' }, c.filter
  ? el('label', {}, c.label, el('select', { 'data-key': c.key, onchange: (e) => { filters[c.key] = e.target.value; markFilters(); render(); } },
    el('option', { value: '' }, 'All'), c.filter.map((v) => el('option', { value: v }, v))))
  : c.label)))));
function markFilters() {
  for (const s of document.querySelectorAll('#filters select')) { s.value = filters[s.dataset.key]; s.classList.toggle('on', s.value !== (s.dataset.key === 'status' ? 'Online' : '')); }
  try { localStorage.setItem('filters', JSON.stringify(filters)); } catch { /* not saved; still works */ }
}
function resetFilters() {
  for (const c of COLUMNS) if (c.filter) filters[c.key] = c.initial ?? '';
  $('search').value = ''; markFilters(); render();
}
markFilters();

// History comes from the hub's own event log, so it covers times this PC was off.
// One table, newest first, with a filter menu on every column (like the Now page).
let historyShown = 300;
const longDate = (t) => `${dayName(t)} ${time(t)}`;
const hName = (e) => byMac(e.mac)?.name || e.name || e.mac || '';
const daysAgo = (t) => { const a = new Date(t), b = new Date(); a.setHours(0, 0, 0, 0); b.setHours(0, 0, 0, 0); return Math.round((b - a) / 864e5); };
const partOfDay = (t) => { const h = new Date(t).getHours(); return h < 6 ? 'Night (00–06)' : h < 12 ? 'Morning (06–12)' : h < 18 ? 'Afternoon (12–18)' : 'Evening (18–24)'; };
const EVENTS = { joined: '→ Joined', left: '← Left', restart: '⟳ Hub restarted', broadband: '⚠ Broadband down', admin: '🔑 Admin login', gap: 'Gap in log', start: 'Log starts' };
const ipOrder = (ip) => ip.split('.').map((n) => n.padStart(3, '0')).join('.');
// Each column: how to show it, and which filter choices it offers. Device and IP choices come from the log.
const HCOLUMNS = [
  { label: 'Date', key: 'date', width: '13%', filter: ['Today', 'Yesterday', 'Last 7 days', 'Last 30 days'],
    test: (e, v) => { const d = daysAgo(e.t); return v === 'Today' ? d === 0 : v === 'Yesterday' ? d === 1 : v === 'Last 7 days' ? d < 7 : d < 30; } },
  { label: 'Time', key: 'time', width: '11%', filter: ['Night (00–06)', 'Morning (06–12)', 'Afternoon (12–18)', 'Evening (18–24)'], test: (e, v) => partOfDay(e.t) === v },
  { label: 'Event', key: 'event', width: '15%', filter: ['Joined', 'Left', 'Hub restarted', 'Broadband down', 'Admin login'],
    test: (e, v) => ({ Joined: 'joined', Left: 'left', 'Hub restarted': 'restart', 'Broadband down': 'broadband', 'Admin login': 'admin' })[v] === e.kind },
  { label: 'Device', key: 'device', width: '27%', dynamic: true, test: (e, v) => e.mac === v },
  { label: 'Via', key: 'via', width: '9%', filter: ['Hub', 'Disc', 'Not shown'], test: (e, v) => (v === 'Not shown' ? !e.via : e.via === v) },
  { label: 'Connection', key: 'band', width: '11%', filter: ['5 GHz', '2.4 GHz', 'Not shown'], test: (e, v) => (v === 'Not shown' ? !e.band : e.band === v) },
  { label: 'IP', key: 'ip', width: '14%', dynamic: true, test: (e, v) => e.ip === v },
];
const hsaved = (() => { try { return JSON.parse(localStorage.getItem('historyColumns')) ?? {}; } catch { return {}; } })();
const hfilters = Object.fromEntries(HCOLUMNS.map((c) => [c.key, typeof hsaved[c.key] === 'string' && (c.dynamic || !hsaved[c.key] || c.filter.includes(hsaved[c.key])) ? hsaved[c.key] : '']));
const hcolgroup = () => el('colgroup', {}, HCOLUMNS.map((c) => el('col', { style: `width:${c.width}` })));
$('hfilters').append(hcolgroup(), el('thead', {}, el('tr', {}, HCOLUMNS.map((c) => el('th', {}, el('label', {}, c.label,
  el('select', { 'data-key': c.key, onchange: (e) => { hfilters[c.key] = e.target.value; markHistoryFilters(); historyShown = 300; render(); } },
    el('option', { value: '' }, 'All'), (c.filter ?? []).map((v) => el('option', { value: v }, v)))))))));
function markHistoryFilters() {
  for (const s of document.querySelectorAll('#hfilters select')) s.classList.toggle('on', !!s.value);
  try { localStorage.setItem('historyColumns', JSON.stringify(hfilters)); } catch { /* not saved; still works */ }
}
function resetHistoryFilters() {
  for (const k in hfilters) hfilters[k] = '';
  for (const s of document.querySelectorAll('#hfilters select')) s.value = '';
  $('hsearch').value = ''; markHistoryFilters(); historyShown = 300; render();
}
// Device and IP menus list what the log mentions; rebuilt only when that list changes, keeping the choice.
function fillMenu(key, opts) {
  const sel = document.querySelector(`#hfilters select[data-key="${key}"]`), sig = JSON.stringify(opts);
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  sel.replaceChildren(el('option', { value: '' }, 'All'), ...opts.map(([v, t]) => el('option', { value: v }, t)));
  sel.value = hfilters[key];
  if (sel.value !== hfilters[key]) { sel.value = ''; hfilters[key] = ''; }
}

function renderHistory() {
  const st = log.log ?? {};
  $('hunlock').hidden = !!st.unlocked;
  $('hlock').hidden = !st.unlocked;
  $('hstatus').className = st.unlocked || st.state !== 'error' ? 'muted' : 'error';
  $('hstatus').textContent = st.unlocked ? `Read from the hub's log at ${time(st.at)}. Refreshes every ${state.settings?.logMinutes} minutes; logs out after ${state.settings?.logForgetMinutes} minutes away from History.`
    : st.state === 'error' && !$('hunlockerr').textContent ? st.message
      : `Showing saved history${st.at ? `, last read from the hub at ${time(st.at)}` : ''}. Enter the password to fetch anything newer.`;
  const items = log.items ?? [];

  const macs = [...new Map(items.filter((e) => e.mac).map((e) => [e.mac, hName(e)])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  fillMenu('device', macs);
  fillMenu('ip', [...new Set(items.map((e) => e.ip).filter(Boolean))].sort((a, b) => ipOrder(a).localeCompare(ipOrder(b))).map((ip) => [ip, ip]));
  markHistoryFilters();

  const q = $('hsearch').value.trim().toLowerCase();
  const active = HCOLUMNS.filter((c) => hfilters[c.key]);
  const rows = items.filter((e) => {
    // Gap and start markers only make sense in the unfiltered timeline (a date filter is fine).
    if (e.kind === 'gap' || e.kind === 'start') return !q && active.every((c) => c.key === 'date' && c.test(e, hfilters.date));
    if (!active.every((c) => c.test(e, hfilters[c.key]))) return false;
    if (q) { const d = byMac(e.mac); return [hName(e), e.ip, e.mac, d?.hubName, d?.type].some((s) => s?.toLowerCase().includes(q)); }
    return true;
  });
  if (!rows.length) {
    return $('log').replaceChildren(el('div', { class: 'card empty' }, !items.length ? 'Nothing yet. Enter the password to read the hub log.'
      : 'Nothing matches these filters. ', items.length && el('button', { 'data-focus': 'clear-hfilters', onclick: resetHistoryFilters }, 'Clear filters')));
  }
  const shown = rows.slice(0, historyShown);
  const what = (e) => {
    if (e.kind === 'joined' || e.kind === 'left') return hName(e);
    if (e.kind === 'restart') return `The hub restarted${e.detail ? ` (${e.detail})` : ''}`;
    if (e.kind === 'broadband') return e.count > 1 ? `The hub kept trying to reconnect until ${time(e.end)}` : 'The hub tried to reconnect';
    if (e.kind === 'admin') { const d = state.devices.find((x) => x.ip === e.ip); return d ? `From ${d.name}` : 'From another device'; }
    if (e.kind === 'gap') return `Events between ${longDate(e.start)} and ${longDate(e.t)} are missing: the hub's log filled up before it was read`;
    return 'The hub’s log starts here. Nothing earlier is available.';
  };
  const row = (e) => el('tr', { class: e.kind === 'gap' || e.kind === 'start' ? 'gap' : e.mac ? '' : 'hubev' },
    el('td', {}, dayName(e.t)),
    el('td', { title: e.exact ? '' : 'Approximate: the hub clock was resetting' }, (e.exact ? '' : '~') + time(e.t)),
    el('td', { title: e.approx ? 'The hub only noticed when the device’s address expired, so it may have left earlier' : '' },
      EVENTS[e.kind] + (e.approx ? ' (around)' : '')),
    el('td', {}, what(e)),
    el('td', {}, e.via ?? ''), el('td', {}, e.band ?? ''), el('td', {}, e.ip ?? ''));
  $('log').replaceChildren(el('div', { class: 'card group' }, el('table', { class: 'devices history' }, hcolgroup(),
    el('thead', { class: 'sr' }, el('tr', {}, HCOLUMNS.map((c) => el('th', {}, c.label)))),
    el('tbody', {}, shown.map(row)))),
  rows.length > shown.length ? el('p', { class: 'empty' }, el('button', { 'data-focus': 'older', onclick: () => { historyShown += 300; render(); } },
    `Show older (${rows.length - shown.length} more)`)) : '');
}

function range() {
  const n = new Date(), p = $('period').value, at = (y, m, d) => new Date(y, m, d), [y, m, d] = [n.getFullYear(), n.getMonth(), n.getDate()];
  const [from, to] = p === 'today' ? [n, n] : p === 'month' ? [at(y, m, 1), n] : p === 'lastmonth' ? [at(y, m - 1, 1), at(y, m, 0)] : [at(y, m, d - p + 1), n];
  return { start: from, from: key(from), to: key(to) };
}

function renderUsage() {
  const sel = $('who'), cur = sel.value;
  const devs = [...state.devices].sort(sorts.name);
  const sig = JSON.stringify(devs.map((d) => [d.mac, d.name]));
  if (sel.dataset.sig !== sig) {   // only rebuild on change, so an open menu isn't closed
    sel.dataset.sig = sig;
    sel.replaceChildren(el('option', { value: '' }, 'Everything'),
      ...devs.map((d) => el('option', { value: d.mac }, d.name)));
    sel.value = cur; if (sel.selectedIndex < 0) sel.value = '';
  }
  const w = sel.value, r = range();
  const rows = usage.map((u) => ({ ...u, d: byMac(u.mac) })).filter((u) => u.d && u.day >= r.from && u.day <= r.to
    && (!w || u.mac === w));
  const sum = (f) => { const m = new Map(); for (const u of rows) { const k = f(u), t = m.get(k) ?? { rx: 0, tx: 0 }; t.rx += u.rx; t.tx += u.tx; m.set(k, t); } return m; };
  const tot = (t) => t ? t.rx + t.tx : 0;

  const daily = sum((u) => u.day), days = [];
  for (const d = new Date(r.start); key(d) <= r.to; d.setDate(d.getDate() + 1)) days.push(new Date(d));
  const max = Math.max(1, ...days.map((d) => tot(daily.get(key(d))))), step = Math.ceil(days.length / 10);
  $('charttitle').textContent = `Data per day: ${bytes(rows.reduce((s, u) => s + u.rx + u.tx, 0))} in total`;
  $('chart').replaceChildren(...days.map((d, i) => {
    const t = daily.get(key(d)), text = `${dayName(d)}\n${bytes(tot(t))} (↓ ${bytes(t?.rx)}  ↑ ${bytes(t?.tx)})`;
    const show = (e) => { const b = e.currentTarget.getBoundingClientRect(); $('tip').textContent = text; $('tip').hidden = false;
      $('tip').style.left = `${Math.max(8, Math.min(innerWidth - $('tip').offsetWidth - 8, b.left + b.width / 2 - $('tip').offsetWidth / 2))}px`; $('tip').style.top = `${b.top - 12}px`; };
    const hide = () => { $('tip').hidden = true; };
    return el('div', { class: 'col', tabindex: 0, role: 'img', 'aria-label': text, 'data-focus': `c${key(d)}`, onmouseenter: show, onfocus: show, onmouseleave: hide, onblur: hide },
      tot(t) ? el('i', { style: `height:${Math.max(2, tot(t) / max * 150)}px` }) : '', el('span', {}, i % step ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })));
  }));
  const table = (title, m, name) => el('div', { class: 'card' }, el('h2', {}, title), m.size ? el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, ''), el('th', { class: 'num' }, 'Download'), el('th', { class: 'num' }, 'Upload'), el('th', { class: 'num' }, 'Total'))),
    el('tbody', {}, [...m].sort((a, b) => tot(b[1]) - tot(a[1])).map(([k, t]) => el('tr', {}, el('td', {}, name(k)), el('td', { class: 'num' }, bytes(t.rx)), el('td', { class: 'num' }, bytes(t.tx)), el('td', { class: 'num' }, el('b', {}, bytes(tot(t)))))))) : el('p', { class: 'empty' }, 'No usage recorded yet.'));
  $('usagetables').replaceChildren(table('By device', sum((u) => u.mac), (k) => byMac(k).name));
  const bad = state.devices.filter((d) => d.usage === 'faulty').map((d) => d.name);
  $('usagenote').textContent = `${state.started ? `Counted since ${when(state.started)}. ` : ''}${bad.length ? `The hub's totals are faulty for: ${bad.join(', ')}. Their data isn't counted.` : ''}`;
}

// Network tab: internet health measured from this PC, where devices connect, and a tidy-up list.
const dur = (ms) => {
  const m = Math.round(ms / 60_000);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
};
const ms = (v) => (v == null ? '–' : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
// Hover or focus a chart bar to see its figures.
const tipFor = (text) => {
  const show = (e) => { const b = e.currentTarget.getBoundingClientRect(); $('tip').textContent = text; $('tip').hidden = false;
    $('tip').style.left = `${Math.max(8, Math.min(innerWidth - $('tip').offsetWidth - 8, b.left + b.width / 2 - $('tip').offsetWidth / 2))}px`; $('tip').style.top = `${b.top - 12}px`; };
  const hide = () => { $('tip').hidden = true; };
  return { onmouseenter: show, onfocus: show, onmouseleave: hide, onblur: hide };
};
try { const p = localStorage.getItem('networkDays'); if (['1', '7', '30'].includes(p)) $('nperiod').value = p; } catch { /* optional */ }
$('nperiod').onchange = () => { try { localStorage.setItem('networkDays', $('nperiod').value); } catch { /* optional */ } netFetched = 0; refresh(); };

function renderNetwork() {
  const h = net ?? {}, s = h.summary ?? {}, live = state.health;
  const tile = (big, small, cls = '') => el('div', { class: `tile ${cls}` }, el('b', {}, big), el('span', {}, small));
  const netNow = !live ? tile('…', 'Checking the internet') : live.net == null
    ? tile(live.hub == null ? 'No network' : 'Down', live.hub == null ? 'This PC can’t reach the hub' : 'The hub is up, but the internet isn’t answering', 'badtile')
    : tile(ms(live.net), 'internet response now');
  const period = { 1: 'in the last 24 hours', 7: 'in the last 7 days', 30: 'in the last 30 days' }[$('nperiod').value];
  $('ntiles').replaceChildren(netNow,
    tile(live ? ms(live.hub) : '…', 'hub response now'),
    tile(s.upPct == null ? '–' : `${s.upPct >= 99.95 ? '100' : s.upPct.toFixed(s.upPct >= 99 ? 2 : 1)}%`, `internet reachable ${period}`),
    tile(String(s.problems ?? 0), s.problems ? `dropouts ${period}, ${dur(s.downtime)} in total` : `dropouts ${period}`, s.problems ? 'warntile' : ''));

  // Chart: average internet response per bar; red where checks failed, nothing where it wasn't measured.
  const chart = h.chart ?? [], vals = chart.map((b) => b.net).filter((v) => v != null).sort((a, b) => a - b);
  const top = Math.max(20, (vals[Math.floor(vals.length * 0.98)] ?? 20) * 1.15);
  const span = { 1: 3 * 3_600_000, 7: 864e5, 30: 5 * 864e5 }[$('nperiod').value];
  const fmt = (t) => ($('nperiod').value === '1' ? time(t) : new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }));
  $('ncharttitle').textContent = `Internet response time${s.netAvg != null ? `: ${ms(s.netAvg)} on average, ${ms(s.netP95)} at the slowest 5%` : ''}`;
  $('nchart').replaceChildren(...chart.map((b) => {
    const label = b.t % span < h.size ? fmt(b.t) : '';
    const text = !b.n ? `${longDate(b.t)}\nNot measured: this PC or the dashboard was off`
      : `${longDate(b.t)} to ${time(b.t + h.size)}\nInternet ${ms(b.net)} · hub ${ms(b.hub)}${b.netFail ? `\n${b.netFail} of ${b.n} checks got no answer` : ''}`;
    const bar = !b.n ? el('i', { class: 'none' }) : b.net == null ? el('i', { class: 'fail', style: 'height:150px' })
      : el('i', { class: b.netFail ? 'fail' : '', style: `height:${Math.max(2, Math.min(1, b.net / top) * 150)}px` });
    return el('div', { class: 'col', tabindex: 0, role: 'img', 'aria-label': text, ...tipFor(text) }, bar, el('span', {}, label));
  }));

  const what = { internet: 'Broadband down', hub: 'Couldn’t reach the hub', off: 'Not measured' };
  const why = { internet: 'The hub answered, but the internet didn’t', hub: 'This PC lost its connection to the hub, or the hub was restarting',
    off: 'This PC or the dashboard was off' };
  const evs = (h.events ?? []);
  $('nevents').replaceChildren(evs.length ? el('table', {}, el('thead', {}, el('tr', {}, ['When', 'How long', 'What', ''].map((t) => el('th', {}, t)))),
    el('tbody', {}, evs.map((e) => el('tr', { class: e.kind === 'off' ? 'off' : '' },
      el('td', {}, longDate(e.start)), el('td', {}, `${dur(e.end - e.start)}${e.open ? (e.kind === 'off' ? ' so far' : '+') : ''}`),
      el('td', {}, e.kind === 'off' ? what.off : el('b', {}, what[e.kind])), el('td', { class: 'muted' }, why[e.kind])))))
    : el('p', { class: 'empty' }, h.chart ? `No dropouts ${period}.` : 'Loading…'));
  $('nnote').textContent = `Checked from this PC every 15 seconds while the dashboard runs, by timing a connection to the hub and to two public servers (Cloudflare and Google). `
    + `Times this PC was off aren’t dropouts. The hub’s own record of broadband drops is on History.`;

  // Where devices connect: online devices by Hub or Disc and by band.
  const on = state.devices.filter((d) => d.online && d.type !== 'BT Wi-Fi equipment');
  const links = ['5 GHz', '2.4 GHz', 'Cable'];
  const row = (via) => {
    const ds = on.filter((d) => d.via === via);
    return el('tr', {}, el('td', {}, el('b', {}, via)), ...links.map((l) => el('td', { class: 'num' }, String(ds.filter((d) => d.link === l).length))),
      el('td', { class: 'num' }, String(ds.filter((d) => d.signal != null && d.signal < -70).length)),
      el('td', { class: 'num' }, speed(ds.reduce((x, d) => x + (d.down ?? 0) + (d.up ?? 0), 0))), el('td', { class: 'num' }, el('b', {}, String(ds.length))));
  };
  const other = on.filter((d) => !['Hub', 'Disc'].includes(d.via)).length;
  const slow = on.filter((d) => d.link === '2.4 GHz').sort(sorts.name);
  $('nmesh').replaceChildren(el('h2', {}, 'Where devices connect'),
    el('table', {}, el('thead', {}, el('tr', {}, ['', ...links, 'Weak signal', 'Speed now', 'Total'].map((t, i) => el('th', { class: i ? 'num' : '' }, t)))),
      el('tbody', {}, row('Hub'), row('Disc'))),
    el('p', { class: 'muted pad' }, [other && `${other} online device${other > 1 ? 's' : ''} not reported as on the Hub or Disc. `,
      slow.length ? `On 2.4 GHz: ${slow.map((d) => d.name).join(', ')}. 2.4 GHz reaches further but is slower; many smart devices only support it.` : ''].filter(Boolean).join('')));

  // Tidy-up: new arrivals and devices not seen for a month.
  const now = Date.now(), dayMs = 864e5;
  const fresh = state.devices.filter((d) => d.firstSeen && now - d.firstSeen < 7 * dayMs).sort((a, b) => b.firstSeen - a.firstSeen);
  const stale = state.devices.filter((d) => !d.online && (!d.lastSeen || now - d.lastSeen > 30 * dayMs)).sort((a, b) => (a.lastSeen ?? 0) - (b.lastSeen ?? 0));
  const list = (title, ds, note, empty) => el('div', {}, el('h3', {}, title, el('span', { class: 'muted' }, ` (${ds.length})`)),
    ds.length ? el('table', {}, el('tbody', {}, ds.map((d) => el('tr', { class: 'click', onclick: () => openEdit(d.mac) },
      el('td', {}, el('button', { class: 'linkish' }, d.name), el('small', {}, [d.type, d.status === 'watch' && 'watching'].filter(Boolean).join(' · '))),
      el('td', { class: 'num muted' }, note(d)))))) : el('p', { class: 'muted pad' }, empty));
  $('ntidy').replaceChildren(el('h2', {}, 'Tidy up'),
    list('New in the last 7 days', fresh, (d) => `first seen ${when(d.firstSeen)}`, 'No new devices this week.'),
    list('Not seen for 30 days or more', stale, (d) => (d.lastSeen ? `last seen ${when(d.lastSeen)}` : 'never seen online'), 'Every device has been online in the last 30 days.'),
    el('p', { class: 'muted pad' }, 'Click a device to rename it, set its type or change its alerts. The hub keeps its own list, so devices can’t be removed from here.'));
}

// Suggestions for the Type field, alongside every type already in use.
const TYPES = ['Smartphone', 'Tablet', 'Laptop', 'PC', 'TV', 'Smart speaker', 'Camera', 'Games console', 'Printer', 'Smart plug', 'Streaming stick', 'Watch', 'Server', 'Powerline'];

function openEdit(mac) {
  const d = byMac(mac); if (!d) return;
  editing = mac;
  $('etitle').textContent = d.name; $('eerror').textContent = '';
  const facts = { 'Name on hub': d.hubName || 'None', "Hub's type guess": d.hubType || 'None', 'IP address': d.ip, Address: mac + (d.private ? ' (private)' : ''), 'First seen': when(d.firstSeen), 'Last seen': when(d.lastSeen), 'Linked to': d.linkedTo && byMac(d.linkedTo)?.name };
  $('efacts').replaceChildren(...Object.entries(facts).filter(([, v]) => v).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
  $('elabel').value = d.label; $('elabel').placeholder = d.hubName || 'e.g. Kitchen speaker';
  $('etype').value = d.myType; $('etype').placeholder = d.hubType ? `Hub's guess: ${d.hubType}` : 'e.g. Smart speaker';
  $('types').replaceChildren(...[...new Set([...TYPES, ...state.devices.map((x) => x.type).filter(Boolean)])].sort().map((v) => el('option', { value: v })));
  $('elink').replaceChildren(el('option', { value: '' }, 'No change'), ...state.devices.filter((x) => x.mac !== mac && x.status === 'known').sort(sorts.name).map((x) => el('option', { value: x.mac }, x.name)));
  $('estatus').value = d.status === 'watch' ? 'watch' : 'known';
  $('edit').showModal(); $('elabel').focus();
}
$('elink').onchange = () => { const o = byMac($('elink').value); if (o) { $('elabel').value = o.label || o.hubName || ''; $('etype').value = o.type || ''; } };
$('ecancel').onclick = () => $('edit').close();
$('eform').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('/api/device', { mac: editing, label: $('elabel').value, type: $('etype').value, status: $('estatus').value, linkTo: $('elink').value || undefined });
    $('edit').close(); refresh();
  } catch (err) { $('eerror').textContent = `Not saved: ${err.message}`; }
};

// The password lives only in the dashboard's memory: until Log out, or logForgetMinutes after History was last open.
$('hunlock').onsubmit = async (e) => {
  e.preventDefault();
  $('hunlockerr').textContent = ''; $('hgo').disabled = true; $('hgo').textContent = 'Updating…';
  try {
    await api('/api/history/unlock', { password: $('hpass').value });
    $('hpass').value = ''; logFetched = 0; await refresh();
  } catch (err) {
    $('hunlockerr').textContent = err.message;
    $('hpass').select();
  } finally { $('hgo').disabled = false; $('hgo').textContent = 'Update Logs'; }
};
const lockHistory = () => {
  if (window.transport) return api('/api/history/lock', {}).catch(() => { /* the dashboard forgets it anyway */ });
  try { navigator.sendBeacon('/api/history/lock'); } catch { /* the server forgets it anyway */ }
};
$('hlock').onclick = async () => { lockHistory(); log.log = { ...log.log, unlocked: false }; logFetched = 0; render(); };

function show(v) {
  view = ['now', 'history', 'network', 'usage'].includes(v) ? v : 'now';
  for (const b of document.querySelectorAll('nav button')) b.dataset.view === view ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  for (const s of ['now', 'history', 'network', 'usage']) $(s).hidden = s !== view;
  $('tip').hidden = true; logFetched = 0; refresh();
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => { location.hash = b.dataset.view; };
addEventListener('hashchange', () => show(location.hash.slice(1)));
$('search').oninput = $('sort').onchange = render;
$('hsearch').oninput = () => { historyShown = 300; render(); };
$('who').onchange = render;
$('period').onchange = refresh;
show(location.hash.slice(1));
// Re-reads every refreshSeconds (config.json). Until the dashboard first answers with its settings, it retries every 5 seconds.
let timer = null;
const tick = async () => { await refresh(); clearTimeout(timer); timer = setTimeout(tick, (state.settings?.refreshSeconds ?? 5) * 1000); };
timer = setTimeout(tick, 5000);
addEventListener('bridgeready', refresh);   // the desktop app's dashboard has just started
