import { spawn } from 'node:child_process';

// Device names come from the devices themselves, so they are passed as environment
// values and inserted as text nodes, never placed in the script.
const SCRIPT = `
[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]
$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$t=$x.GetElementsByTagName('text')
[void]$t.Item(0).AppendChild($x.CreateTextNode($env:RD_TITLE))
[void]$t.Item(1).AppendChild($x.CreateTextNode($env:RD_BODY))
$id='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))
`;

export function notify(title, body) {
  const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(SCRIPT, 'utf16le').toString('base64')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, RD_TITLE: title, RD_BODY: body } });
  let err = '';
  p.stderr.on('data', (c) => { err += c; });
  p.on('error', (e) => console.error('Notification failed:', e.message));
  p.on('close', (code) => { if (code) console.error('Notification failed:', err.slice(0, 300)); });
}
