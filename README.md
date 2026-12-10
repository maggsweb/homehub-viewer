# Router dashboard

Shows who and what is on the home network, read from the BT Smart Hub 2. No hub password is needed.

Double-click `start.cmd`, then use http://localhost:4180/. Keep its window open: history is only recorded while it runs.

- `config.json`: hub address, port, seconds between readings, Windows notifications on/off. If you change the port, change it in `start.cmd` too.
- History comes from the hub's own event log, read when you enter the hub password on the History tab. The password is kept in memory only while History is open (it re-reads every 10 minutes), never saved. Read-only: it logs out after each read.
- `data/history.db`: names, history and usage. Back this up to keep them.
- The Network tab times a connection from this PC to the hub and to two public servers every 15 seconds (no login, no data sent), keeps 31 days of results, and lists dropouts. It also shows where devices connect and a tidy-up list.
- Speed now is worked out from the hub's running data totals, averaged over the last minute.
