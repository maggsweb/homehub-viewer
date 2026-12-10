// Settings from config.json, next to start.cmd. Every setting must be there: a missing one stops
// the dashboard with its name, rather than quietly using a value written somewhere in the code.
import fs from 'node:fs';
import path from 'node:path';

const file = path.join(path.dirname(import.meta.dirname), 'config.json');
// Notepad and PowerShell can save it with a byte-order mark, which JSON.parse refuses.
export const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

const NUMBERS = ['hubPort', 'port', 'pollSeconds', 'checkTimeoutSeconds', 'hubTimeoutSeconds', 'hubLogTimeoutSeconds', 'trafficMinutes',
  'logMinutes', 'logForgetMinutes', 'refreshSeconds', 'idleBelowKbps', 'appTimeoutSeconds'];
const missing = [
  ...['hubHost'].filter((k) => typeof config[k] !== 'string' || !config[k]),
  ...NUMBERS.filter((k) => !(config[k] > 0)),
  ...['notifications'].filter((k) => typeof config[k] !== 'boolean'),
  ...['internetServers'].filter((k) => !Array.isArray(config[k]) || !config[k].length
    || !config[k].every((s) => /^[^:\s]+:\d+$/.test(s))),
];
if (missing.length) throw new Error(`config.json is missing or has a wrong value for: ${missing.join(', ')}`);

// What the page needs to know. Sent with every /api/state answer.
export const pageSettings = { pollSeconds: config.pollSeconds, trafficMinutes: config.trafficMinutes, refreshSeconds: config.refreshSeconds, idleBelowKbps: config.idleBelowKbps,
  logMinutes: config.logMinutes, logForgetMinutes: config.logForgetMinutes };

// The hub's web address, as its pages expect to see it in Referer.
export const hubOrigin = `https://${config.hubHost}${config.hubPort === 443 ? '' : `:${config.hubPort}`}`;
