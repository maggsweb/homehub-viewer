# Router dashboard

Shows who and what is on the home network, read from the BT Smart Hub 2. No hub password is needed, except for History.

It runs in one of two ways. History is recorded only while one of them is running.

## In a browser

Double-click `start.cmd`, then use http://localhost:4180/ (the port is `port` in `config.json`). Keep its window open.

## As a desktop app

The same page is published as a Claude artifact that can be installed as a Windows app from the Claude desktop app, with its own window and a tray icon.

- On first run, click **Allow and start**: the app needs full access to run Node on this PC. Node.js must be installed.
- The app runs `node bridge.js` from this folder and talks to it over stdin/stdout. If `start.cmd` is already running, the bridge passes requests on to it. Otherwise the bridge runs the dashboard itself, and http://localhost:4180/ works too while the app is open.
- Recording stops when the app closes.

### Publishing the app

The installed app runs from Claude, not from this folder, so it can't find this folder by itself.

1. Run `node artifact.js`. It copies `public/` to `dist/artifact/` and adds `app.json`, which records this folder's path.
2. Publish everything in `dist/artifact/` to the artifact, which declares the `desktop` capability.

Do this again after changing anything in `public/`, or after moving this folder. Until then, the app asks where the folder is.

## Settings

Everything is in `config.json`. Every setting is required: the dashboard stops and names any that is missing.

- `hubHost`, `hubPort`: the hub's address and HTTPS port.
- `port`: the dashboard's own port on this PC. `start.cmd` reads it too.
- `pollSeconds`: seconds between hub readings and internet checks.
- `notifications`: Windows notifications for unknown and watched devices.
- `internetServers`: public `host:port` servers timed by the Network tab. The internet counts as down only if none answers.
- `checkTimeoutSeconds`, `hubTimeoutSeconds`, `hubLogTimeoutSeconds`: how long to wait for an internet check, a hub reading and a hub log read.
- `logMinutes`, `logForgetMinutes`: how often History re-reads the hub log, and how long after History was last open the password is forgotten.
- `refreshSeconds`: how often the page updates.
- `idleBelowKbps`: below this speed a device counts as idle.
- `appTimeoutSeconds`: how long the desktop app waits for an answer from the dashboard.

## How it works

- **Now** reads the hub's status pages every `pollSeconds`. Speed now is worked out from the hub's running data totals, averaged over the last minute.
- **History** comes from the hub's own event log, read when you enter the hub password on the History tab. The password is kept in memory only, never saved. It's re-read every `logMinutes` while History is open, and forgotten `logForgetMinutes` after History was last open. Read-only: it logs out after each read.
- **Network** times a connection from this PC to the hub and to `internetServers` every `pollSeconds` (no login, no data sent), keeps 31 days of results, and lists dropouts. It also shows where devices connect and a tidy-up list.
- **Usage** shows data per day and per device.

## Files

- `start.cmd`, `server.js`: run the dashboard in a console window.
- `bridge.js`: connects the desktop app to the dashboard.
- `artifact.js`: builds the files to publish as the desktop app.
- `lib/`: the dashboard itself (`server.js`), its settings (`config.js`), and reading the hub, its log, health checks, storage and notifications.
- `public/`: the page, used by both the browser and the app.
- `data/history.db`: names, history and usage. Back this up to keep them.

## Troubleshooting

- **`ECONNREFUSED` to the hub while a VPN is connected:** the VPN may route the hub's address range (such as 192.168.1.x) through its tunnel, so requests reach a different router. Disconnect the VPN, and the dashboard reconnects at its next reading.
