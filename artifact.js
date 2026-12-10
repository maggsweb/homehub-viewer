// Builds the files to publish as the desktop app's artifact: everything in public/, plus app.json,
// which tells the app which folder on this PC holds the dashboard (this one). The installed app
// runs from Claude, not from here, so it can't find this folder by itself.
//   node artifact.js [output folder]     (default: dist/artifact)
import fs from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
const out = path.resolve(process.argv[2] ?? path.join(root, 'dist', 'artifact'));
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'public'))) fs.copyFileSync(path.join(root, 'public', f), path.join(out, f));
fs.writeFileSync(path.join(out, 'app.json'), `${JSON.stringify({ folder: root }, null, 2)}\n`);
console.log(`Ready to publish: ${out}`);
