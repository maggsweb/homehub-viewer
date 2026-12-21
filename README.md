# Router dashboard

Shows who and what is on the home network, read from the BT Smart Hub 2. No hub password is needed, except for History.

It shows only what it can read from the hub right now, or what the hub itself recorded. Nothing is worked out from readings this PC happened to take, so there are no patchy charts or totals when the dashboard wasn't running. While the hub can't be read, Now and Network show nothing rather than out-of-date figures.

It runs in one of two ways.

## In a browser

Double-click `start.cmd`, then use http://localhost:4180/ (the port is `port` in `config.json`). Keep its window open.

## As a desktop app

The same page is published as a Claude artifact, which installs as a Windows app with its own window and a tray icon. It looks and works the same as the browser version.

### Setting it up

You need:

- Node.js installed, so `node` works in a command prompt.
- This folder on the PC, with `config.json` filled in.
- The Claude desktop app, signed in to the account that owns the artifact.

Then:

1. Open the artifact in the Claude desktop app: https://claude.ai/artifact/2P9XhjcP5ERoMtKcu5yYP9 (private to its owner). In an ordinary browser tab it only offers to install the app, because a web page can't run Node.
2. Install it as an app when Claude offers to.
3. On first run, click **Allow and start**. The app needs full access to run Node on this PC, and the menu bar for its tray icon.
4. If the app asks where the folder is, enter this folder's full path (the one holding `bridge.js`). It only asks if the folder has moved since the app was last published. It remembers the answer.

### Using it

- Closing the window leaves the app in the tray. **Show Home network** opens it again.
- The app runs `node bridge.js` from this folder and talks to it over stdin/stdout. If `start.cmd` is already running, the bridge passes requests on to it. Otherwise the bridge runs the dashboard itself, and http://localhost:4180/ works too while the app is open. Either way, only one process reads the hub.
- Alerts for unknown and watched devices work only while the app or `start.cmd` is running.
- After changing anything in `lib/` or `config.json`, restart whichever is running the dashboard: the `start.cmd` window if it's open, otherwise quit the app from the tray and open it again. A reload isn't enough, because the old code keeps running. Changes to `public/` need the app republishing (below).
- If the dashboard the app was using goes away (say the `start.cmd` window is closed), the app restarts the bridge by itself. It shows an error only if Node keeps failing to start.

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
- `refreshSeconds`: how often the page updates. It also updates as soon as a new hub reading is due; the line under "Updated" fills up until then.
- `idleBelowKbps`: below this speed a device counts as idle.
- `trafficMinutes`: how many minutes of readings the download and upload bar charts show.
- `appTimeoutSeconds`: how long the desktop app waits for an answer from the dashboard.

## How it works

- **Now** reads the hub's status pages every `pollSeconds`: which devices are online, how they connect and their signal. Speed now is how fast the hub's data totals grew over the last minute. The download now and upload now tiles add these up across all devices. They count all traffic through the hub, including traffic between devices at home, because the hub doesn't publish its broadband line's own totals without a login. They show … until there are two readings to compare. Their bar charts have one bar per hub reading over the last `trafficMinutes`. These are kept in memory only, so the charts start empty when the dashboard starts (labelled "since" that time), and any reading it missed is left blank.
- **History** comes from the hub's own event log, read when you enter the hub password on the History tab. The password is kept in memory only, never saved. It's re-read every `logMinutes` while History is open, and forgotten `logForgetMinutes` after History was last open. Read-only: it logs out after each read. Because it's the hub's own record, it covers times this PC was off. The hub's log only holds so much, so if it fills up before it's next read, the missing stretch is shown as a gap.
- **Network** shows the internet and hub response right now, timed from this PC (no login, no data sent, nothing kept), and a diagram of where every online device connects. The Hub is drawn as a router and the Disc as a round Wi-Fi disc, with a branch for each Hub Ethernet socket in use (by the hub's own name, such as eth2), each Hub or Disc Wi-Fi band, and the Disc's Ethernet. Solid lines are cables and dashed lines Wi-Fi. Each device's ring colour shows how it got its IP address: purple for **dynamic** (handed out by the hub; hover for the lease time), orange for **reserved** (handed out by the hub, which always gives that device the same address) or blue for **static** (set on the device: online with an address but no lease from the hub). A green dot means it is busy now. Reservations come from the same public hub data as the device list. The list can hold more devices than were reserved by hand, so many may show as reserved. Without a login the hub doesn't report empty sockets or link speeds, so those aren't shown. Click a device to rename it.
- **Removed devices:** a device removed in the hub's own settings drops out of Now and Network at the next reading. Its name, type and alerts are kept in `history.db`, so History still names it, and it comes back as it was if it rejoins the network.

## Files

- `start.cmd`, `server.js`: run the dashboard in a console window.
- `bridge.js`: connects the desktop app to the dashboard.
- `artifact.js`: builds the files to publish as the desktop app.
- `lib/`: the dashboard itself (`server.js`), its settings (`config.js`), and reading the hub, its log, health checks, storage and notifications.
- `public/`: the page, used by both the browser and the app.
- `data/history.db`: device names, types and alerts, and the hub log events read so far. Back this up to keep them.

## Troubleshooting

- **`ECONNREFUSED` to the hub while a VPN is connected:** the VPN may route the hub's address range (such as 192.168.1.x) through its tunnel, so requests reach a different router. Disconnect the VPN, and the dashboard reconnects at its next reading.
