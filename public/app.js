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

let state = { hub: {}, devices: [] }, log = {}, logFetched = 0, view = 'now', editing = null;
// Every device the dashboard knows, including ones removed from the hub: History still names them.
let everyone = [];
const byMac = (mac) => everyone.find((d) => d.mac === mac);

async function refresh() {
  try {
    state = await api('/api/state');
    // The lists only show devices the hub still lists.
    everyone = state.devices;
    state.devices = everyone.filter((d) => d.listed);
    // The hub log only changes every logMinutes, so History is fetched once a minute at most.
    if (view === 'history' && Date.now() - logFetched > 60_000) { log = await api('/api/history'); logFetched = Date.now(); }
    render();
  } catch (e) {
    // No answer from the dashboard: hide what the last answer showed, rather than leave it looking current.
    state = { ...state, hub: { ok: false, stopped: true }, health: null };
    countdown();
    if (view !== 'history') { hubDown(view); if (view === 'network') renderNetwork(); }
    $('hub').className = 'bad'; $('hub').textContent = e.stopped ?? 'The dashboard has stopped. Run start.cmd to restart it.';
  }
}

function render() {
  const h = state.hub;
  $('hub').className = h.ok ? '' : 'bad';
  $('hub').textContent = h.ok ? `Updated ${new Date(h.at).toLocaleTimeString('en-GB')}` : h.at ? `Can't reach the hub since ${when(h.at)}` : h.failed ? "Can't reach the hub" : 'Connecting to the hub…';
  $('hub').title = h.error ?? '';
  const focus = document.activeElement?.dataset?.focus;
  // Padlock on the History tab: open while the hub password is held, closed otherwise.
  const open = view === 'history' && log.log ? !!log.log.unlocked : !!state.historyUnlocked;
  $('hicon').textContent = open ? '🔓' : '🔒';
  $('hicon').title = open ? 'Unlocked: the hub password is entered' : 'Locked: enter the hub password on this tab to fetch new events';
  $('hicon').setAttribute('aria-label', open ? '(unlocked)' : '(locked)');
  renderAlerts();
  countdown();
  ({ now: renderNow, history: renderHistory, network: renderNetwork })[view]();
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
  name: (a, b) => a.name.localeCompare(b.name),
  signal: (a, b) => (a.signal ?? 0) - (b.signal ?? 0),
  speed: (a, b) => (b.down ?? 0) + (b.up ?? 0) - (a.down ?? 0) - (a.up ?? 0),
};
// While the hub can't be read, the last reading is out of date, so the device views show nothing rather than old figures.
function hubDown(view) {
  const down = !state.hub.ok;
  for (const e of $(view).children) e.hidden = e.classList.contains('hubdown') ? !down : down && !e.classList.contains('keep');
  if (down) {
    $(view).querySelector('.hubdown').textContent = state.hub.stopped ? 'Nothing to show: the dashboard isn’t running.'
      : state.hub.at || state.hub.failed ? `Nothing to show: the dashboard can’t read the hub (${state.hub.error ?? 'no answer'}). It tries again every few seconds.`
        : 'Connecting to the hub…';
  }
  return down;
}

// A tile with a bar for each hub reading over the last trafficMinutes. The dashboard keeps these in
// memory only, so the chart starts empty when it starts, and a reading it missed is a blank slot.
const SVG = 'http://www.w3.org/2000/svg';
function trafficTile(value, label, key) {
  const box = el('div', { class: 'tile traffic' }, el('b', {}, value), el('span', {}, label));
  const s = state.settings, list = state.traffic ?? [];
  if (!s?.trafficMinutes || !list.length) return box;
  const win = s.trafficMinutes * 60_000, slot = s.pollSeconds * 1000, end = state.hub.at;
  const W = 300, H = 36, barW = Math.max(1, W * slot / win - 1);
  // Scaled to the busiest reading, but never so far that an idle network fills the chart.
  const peak = Math.max(...list.map((x) => x[key]));
  const top = Math.max(peak, ACTIVE());
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  for (const x of list) {
    const h = Math.max(1, (x[key] / top) * H);
    const r = document.createElementNS(SVG, 'rect');
    for (const [k, v] of Object.entries({ x: W - ((end - x.t) / win) * W - barW, y: H - h, width: barW, height: h })) r.setAttribute(k, v);
    r.append(Object.assign(document.createElementNS(SVG, 'title'), { textContent: `${new Date(x.t).toLocaleTimeString('en-GB')}  ${speed(x[key])}` }));
    svg.append(r);
  }
  const since = end - list[0].t < win - slot * 1.5 ? `since ${new Date(list[0].t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : `last ${s.trafficMinutes} min`;
  box.append(svg, el('small', { class: 'muted' }, `${since} · peak ${speed(peak)}`));
  return box;
}

function renderNow() {
  if (hubDown('now')) return;
  const on = state.devices.filter((d) => d.online);
  const tile = (n, t) => el('div', { class: 'tile' }, el('b', {}, String(n)), el('span', {}, t));
  const busy = on.filter((d) => (d.down ?? 0) + (d.up ?? 0) >= ACTIVE()).length;
  // Totals of every device's traffic through the hub, so they include traffic between devices at home.
  // Speed needs two readings, so just after the dashboard starts there is nothing to show yet.
  const measured = on.some((d) => d.down != null);
  const total = (k) => (measured ? speed(on.reduce((s, d) => s + (d[k] ?? 0), 0)) : '…');
  $('tiles').replaceChildren(tile(on.length, `devices online · ${busy} active`),
    trafficTile(`↓ ${total('down')}`, 'download now', 'down'), trafficTile(`↑ ${total('up')}`, 'upload now', 'up'));
  $('tiles').title = 'Averaged over the last minute, and updated with each hub reading';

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
      : [speed(d.down + d.up), el('small', {}, `↓ ${speed(d.down)}  ↑ ${speed(d.up)}`)]));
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
  { label: 'Device', width: '30%' },
  { label: 'Watching', key: 'watch', width: '8%', filter: ['Watching', 'Not watching'], value: (d) => (d.status === 'watch' ? 'Watching' : 'Not watching') },
  { label: 'Status', key: 'status', width: '10%', filter: ['Online', 'Offline'], value: (d) => (d.online ? 'Online' : 'Offline'), initial: 'Online' },
  { label: 'Connection', key: 'link', width: '11%', filter: ['5 GHz', '2.4 GHz', 'Cable', 'Unknown'], value: (d) => (d.online ? d.link || 'Unknown' : '') },
  { label: 'Via', key: 'via', width: '8%', filter: ['Hub', 'Disc'], value: (d) => (d.online ? d.via : '') },
  { label: 'Signal', key: 'signal', width: '11%', filter: ['Strong', 'Good', 'Fair', 'Weak'], value: (d) => (d.online && d.signal != null ? band(d.signal) : '') },
  { label: 'Speed now', key: 'speed', width: '22%', num: true, filter: ['Active', 'Idle'], value: (d) => (d.down == null ? '' : (d.down ?? 0) + (d.up ?? 0) >= ACTIVE() ? 'Active' : 'Idle') },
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

// Network tab: live internet and hub response times, then a diagram of where every online device
// connects. The response times are timed from this PC and still show while the hub can't be read.
const ms = (v) => (v == null ? '–' : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);

function renderNetwork() {
  const live = state.health;
  const tile = (big, small, cls = '') => el('div', { class: `tile ${cls}` }, el('b', {}, big), el('span', {}, small));
  const devs = state.hub.ok ? state.devices.filter((d) => d.online && d.type !== 'BT Wi-Fi equipment') : null;
  $('ntiles').replaceChildren(...[!live ? tile('…', 'Checking the internet') : live.net == null
    ? tile(live.hub == null ? 'No network' : 'Down', live.hub == null ? 'This PC can’t reach the hub' : 'The hub is up, but the internet isn’t answering', 'badtile')
    : tile(ms(live.net), 'internet response now'),
  tile(live ? ms(live.hub) : '…', 'hub response now'),
  devs && tile(String(devs.filter((d) => d.link === 'Cable' || d.port).length), 'devices wired'),
  devs && tile(String(devs.filter((d) => d.link && d.link !== 'Cable' && !d.port).length), 'devices on Wi-Fi')].filter(Boolean));
  if (hubDown('network')) return;
  renderDiagram();
}

// The Network tab's diagram: the Hub and Disc (circle), with what is plugged into or
// connected to each Ethernet socket and Wi-Fi band hanging off them. Only what the hub publishes
// without a login: it doesn't list empty sockets, or link speeds.
const hours = (s) => (s == null ? '' : s % 3600 === 0 ? `${s / 3600} h` : `${(s / 3600).toFixed(1)} h`);
const ICONS = [[/phone/i, '📱'], [/tablet|ipad/i, '📲'], [/laptop|macbook|notebook/i, '💻'], [/\bpc\b|desktop|computer|imac/i, '🖥️'],
  [/tv|television/i, '📺'], [/speaker|echo|sonos|alexa|nest/i, '🔊'], [/camera|cam\b|cctv|tapo|doorbell|ring/i, '📷'], [/console|xbox|playstation|ps\d|switch/i, '🎮'],
  [/printer/i, '🖨️'], [/plug|socket|bulb|light/i, '💡'], [/stream|stick|chromecast|roku|fire/i, '📡'], [/watch/i, '⌚'],
  [/server|nas/i, '🗄️'], [/powerline/i, '🔌'], [/bt wi-fi/i, '📶']];
const icon = (d) => ICONS.find(([r]) => r.test(`${d.type} ${d.name}`))?.[1] ?? null;
// Signal as four bars: -50 dBm or better is full, below -80 is one.
const bars = (dbm) => { const n = dbm >= -50 ? 4 : dbm >= -60 ? 3 : dbm >= -70 ? 2 : 1;
  return el('span', { class: `bars${n < 2 ? ' weak' : ''}`, title: `Signal ${dbm} dBm`, 'aria-label': `signal ${n} of 4` },
    [1, 2, 3, 4].map((i) => el('i', { class: i <= n ? 'on' : '' }))); };

function devBubble(d) {
  const busy = (d.down ?? 0) + (d.up ?? 0) >= ACTIVE() && ACTIVE() > 0;
  const tip = [d.name, d.type, d.ip && `IP ${d.ip}`, d.address && `${d.address} address${d.leaseSeconds != null ? `, lease ${hours(d.leaseSeconds)}` : ''}`,
    d.signal != null && `Signal ${d.signal} dBm`, busy && `Using ${speed((d.down ?? 0) + (d.up ?? 0))} now`].filter(Boolean).join('\n');
  return el('button', { class: `dev ${(d.address || 'unknown').toLowerCase()}`, title: tip, 'data-focus': `p-${d.mac}`, onclick: () => openEdit(d.mac) },
    el('span', { class: 'face' }, icon(d) ?? el('b', {}, (d.name || '?').slice(0, 1).toUpperCase()), busy ? el('i', { class: 'busy', title: 'Busy now' }) : null),
    el('span', { class: 'dname' }, d.name || d.mac),
    el('small', {}, d.ip || 'no IP', d.signal != null ? bars(d.signal) : null));
}

const wires = () => { const s = document.createElementNS(SVG, 'svg'); s.setAttribute('class', 'wires'); s.setAttribute('aria-hidden', 'true'); return s; };
function renderDiagram() {
  const on = state.devices.filter((d) => d.online);
  const discs = on.filter((d) => d.type === 'BT Wi-Fi equipment');
  const devs = on.filter((d) => d.type !== 'BT Wi-Fi equipment').sort(sorts.name);

  // Each device goes on one branch: a Hub Ethernet socket, or a Hub or Disc band or Ethernet.
  const branchOf = (d) => d.port ? ['Hub', `sock:${d.port}`] : ['Hub', 'Disc'].includes(d.via) && d.link ? [d.via, d.link] : null;
  const byVia = { Hub: new Map(), Disc: new Map() }, lost = [];
  for (const d of devs) {
    const b = branchOf(d);
    if (!b) { lost.push(d); continue; }
    const m = byVia[b[0]]; if (!m.has(b[1])) m.set(b[1], []); m.get(b[1]).push(d);
  }
  const rank = (k) => (k.startsWith('sock:') ? 0 : ['Cable', '5 GHz', '2.4 GHz'].indexOf(k) + 1);
  const label = (via, k) => k.startsWith('sock:') ? [`Socket ${k.slice(5)}`, `${via} Ethernet socket ${k.slice(5)}`]
    : k === 'Cable' ? ['Ethernet', `${via} Ethernet (the hub doesn’t say which socket)`] : [k, `${via} ${k} Wi-Fi`];
  const branches = (via) => [...byVia[via].keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { numeric: true })).map((k) => {
    const ds = byVia[via].get(k), air = k !== 'Cable' && !k.startsWith('sock:'), [t, sub] = label(via, k);
    return el('div', { class: 'branch', 'data-up': via, 'data-air': air || null },
      el('span', { class: `plabel${air ? ' air' : ''}`, title: sub }, air ? '📶 ' : '🔌 ', el('b', {}, t), el('span', { class: 'n' }, String(ds.length))),
      el('div', { class: `tray${air ? ' air' : ''}` }, ds.map(devBubble)));
  });

  const hubBranches = branches('Hub');
  const hasDisc = discs.length || byVia.Disc.size;
  if (hasDisc) {
    // How the Disc reaches the Hub: its own entry in the hub's list says cable or Wi-Fi.
    const back = discs.find((d) => d.link)?.link;
    const air = back && back !== 'Cable';
    hubBranches.push(el('div', { class: 'branch discwrap', 'data-up': 'Hub', 'data-air': air || null },
      el('div', { class: 'disc', 'data-node': 'Disc', title: discs.map((d) => `${d.name} ${d.ip}`).join('\n') || null },
        el('span', { class: 'waves', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
        el('i', { class: 'ring' }), el('i', { class: 'led' }),
        el('b', {}, discs.length > 1 ? `Discs (${discs.length})` : 'Disc'),
        el('small', {}, discs.length === 1 ? discs[0].ip : ''),
        el('small', {}, back ? (air ? `${back} to Hub` : 'cabled to Hub') : '')),
      el('div', { class: 'branches' }, branches('Disc'))));
  }
  const wired = devs.filter((d) => branchOf(d)?.[0] === 'Hub').length;
  $('pdiagram').replaceChildren(
    wires(),
    el('div', { class: 'ptree' },
      el('div', { class: 'hubbox', 'data-node': 'Hub' },
        el('span', { class: 'waves', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
        el('i', { class: 'led', title: 'Hub is answering' }),
        el('b', {}, 'Hub'), el('small', {}, `${wired} device${wired === 1 ? '' : 's'} direct`),
        // One lit socket for each Ethernet socket in use: the hub doesn't report empty ones.
        el('span', { class: 'sockets' }, [...byVia.Hub.keys()].filter((k) => k.startsWith('sock:')).sort().map((k) =>
          el('i', { title: `Socket ${k.slice(5)} in use` })))),
      el('div', { class: 'branches' }, hubBranches)),
    lost.length ? el('div', { class: 'branch lost' }, el('span', { class: 'plabel', title: 'Online, but the hub doesn’t say where it connects' }, el('b', {}, 'Not placed'), el('span', { class: 'n' }, String(lost.length))),
      el('div', { class: 'tray' }, lost.map(devBubble))) : '');
  requestAnimationFrame(drawWires);
}

// Joins each branch to the Hub or Disc above it: solid for cable, dashed for Wi-Fi.
function drawWires() {
  const box = $('pdiagram'), svg = box.querySelector('svg.wires');
  if (!svg || box.closest('[hidden]')) return;
  const at = box.getBoundingClientRect();
  svg.replaceChildren(...[...box.querySelectorAll('[data-up]')].map((b) => {
    const from = box.querySelector(`[data-node="${b.dataset.up}"]`).getBoundingClientRect();
    const to = (b.querySelector('.plabel, .disc')).getBoundingClientRect();
    const x1 = from.right - at.left + box.scrollLeft, y1 = from.top + from.height / 2 - at.top;
    const x2 = to.left - at.left + box.scrollLeft, y2 = to.top + to.height / 2 - at.top, mid = (x1 + x2) / 2;
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`);
    if (b.dataset.air != null) p.setAttribute('class', 'air');
    return p;
  }));
}
new ResizeObserver(() => drawWires()).observe(document.body);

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
  if (v === 'ports') v = 'network';   // Ports and Network were one tab each before
  view = ['now', 'history', 'network'].includes(v) ? v : 'now';
  for (const b of document.querySelectorAll('nav button')) b.dataset.view === view ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  for (const s of ['now', 'history', 'network']) $(s).hidden = s !== view;
  logFetched = 0; refresh();
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => { location.hash = b.dataset.view; };
addEventListener('hashchange', () => show(location.hash.slice(1)));
$('search').oninput = $('sort').onchange = render;
$('hsearch').oninput = () => { historyShown = 300; render(); };
show(location.hash.slice(1));
// The underline under "Updated …" fills once per hub reading: from that reading's time to when
// the next one is due (pollSeconds). It's hidden while the hub can't be read. The width is worked
// out from the clock, so it is right even after the window has been minimised.
function countdown() {
  const h = state.hub, secs = state.settings?.pollSeconds, bar = $('countdown');
  bar.hidden = !h.ok || !secs;
  if (bar.hidden) return;
  const part = Math.min(1, Math.max(0, (Date.now() - h.at) / (secs * 1000)));
  const fill = bar.firstElementChild;
  // Jumps straight back to empty for a new reading, rather than sliding back.
  fill.style.transition = part < 0.1 ? 'none' : '';
  fill.style.width = `${part * 100}%`;
  bar.title = `The hub is read every ${secs} seconds`;
}
setInterval(countdown, 250);

// Re-reads every refreshSeconds (config.json), and sooner when the next hub reading is due, so a new
// reading shows as soon as the underline fills. Until the dashboard first answers, it retries every 5 seconds.
let timer = null;
async function tick() {
  await refresh();
  const s = state.settings, due = state.hub.ok && s ? state.hub.at + s.pollSeconds * 1000 : null;
  let wait = (s?.refreshSeconds ?? 5) * 1000;
  if (due && due - Date.now() < wait) wait = Math.max(due - Date.now() + 300, 1000);
  clearTimeout(timer);
  timer = setTimeout(tick, wait);
}
timer = setTimeout(tick, 5000);
addEventListener('bridgeready', refresh);   // the desktop app's dashboard has just started
