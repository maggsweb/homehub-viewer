# Router dashboard

Shows who and what is on the home network, read from the BT Smart Hub 2. No hub password is needed, except for History.

It shows only what it can read from the hub right now, or what the hub itself recorded. Nothing is worked out from readings this PC happened to take, so there are no patchy charts or totals when the dashboard wasn't running. While the hub can't be read, Now and Network show nothing rather than out-of-date figures.

It runs in one of two ways.

## In a browser

Double-click `start.cmd`, then use http://localhost:4180/ (the port is `port` in `config.json`). Keep its window open.

## As a desktop app

The same page is published as a Claude artifact that can be installed as a Windows app from the Claude desktop app, with its own window and a tray icon.

- On first run, click **Allow and start**: the app needs full access to run Node on this PC. Node.js must be installed.
- The app runs `node bridge.js` from this folder and talks to it over stdin/stdout. If `start.cmd` is already running, the bridge passes requests on to it. Otherwise the bridge runs the dashboard itself, and http://localhost:4180/ works too while the app is open.
- Alerts for unknown and watched devices work only while the app or `start.cmd` is running.

### Publishing the app

The installed app runs from Claude, not from this folder, so it can't find this folder by itself.

1. Run `node artifact.js`. It copies `public/` to `dist/artifact/` and adds `app.json`, which records this folder's path.
2. Publish everything in `dist/artifact/` to the artifact, which declares the `desktop` capability.

Do this again after changing anything in `public/`, or after moving this folder. Until then, the app asks where the folder is.

## Settings

Everything is in `config.json`. Every setting is required: the dashboard stops and names any that is missing.

- `hubHost`, `hubPort`: the hub's address and HTTPS port.
- `port`: the dashboard's own port on this PC. `start.cmd` reads it too.
- `pollSeconds`: seconds between hub readings and live internet checks.
- `notifications`: Windows notifications for unknown and watched devices.
- `internetServers`: public `host:port` servers timed for the Network tab's live reading. The internet counts as down only if none answers.
- `checkTimeoutSeconds`, `hubTimeoutSeconds`, `hubLogTimeoutSeconds`: how long to wait for an internet check, a hub reading and a hub log read.
- `logMinutes`, `logForgetMinutes`: how often History re-reads the hub log, and how long after History was last open the password is forgotten.
- `refreshSeconds`: how often the page updates.
- `idleBelowKbps`: below this speed a device counts as idle.
- `appTimeoutSeconds`: how long the desktop app waits for an answer from the dashboard.

## How it works

- **Now** reads the hub's status pages every `pollSeconds`: which devices are online, how they connect and their signal. Speed now is how fast the hub's data totals grew over the last minute.
- **History** comes from the hub's own event log, read when you enter the hub password on the History tab. The password is kept in memory only, never saved. It's re-read every `logMinutes` while History is open, and forgotten `logForgetMinutes` after History was last open. Read-only: it logs out after each read. Because it's the hub's own record, it covers times this PC was off. The hub's log only holds so much, so if it fills up before it's next read, the missing stretch is shown as a gap.
- **Network** shows the internet and hub response right now, timed from this PC (no login, no data sent, nothing kept), where devices connect, and a tidy-up list.

## Files

- `start.cmd`, `server.js`: run the dashboard in a console window.
- `bridge.js`: connects the desktop app to the dashboard.
- `artifact.js`: builds the files to publish as the desktop app.
- `lib/`: the dashboard itself (`server.js`), its settings (`config.js`), and reading the hub, its log, health checks, storage and notifications.
- `public/`: the page, used by both the browser and the app.
- `data/history.db`: device names, types and alerts, and the hub log events read so far. Back this up to keep them.

## Troubleshooting

- **`ECONNREFUSED` to the hub while a VPN is connected:** the VPN may route the hub's address range (such as 192.168.1.x) through its tunnel, so requests reach a different router. Disconnect the VPN, and the dashboard reconnects at its next reading.
