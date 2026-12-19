import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const env = { ...process.env, BROWSERD_ENGINE_IDLE_MS: '2000', BROWSERD_DAEMON_IDLE_MS: '600000' };
function counts() {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object Name,CommandLine | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  let engine = 0; let chrome = 0;
  for (const p of list) {
    const name = (p.Name || '').toLowerCase();
    if (name === 'node.exe' && (p.CommandLine || '').includes('browserd-engine')) engine += 1;
    if (name.includes('chrome')) chrome += 1;
  }
  return { engine, chrome };
}
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env });
let buffer = ''; const pending = new Map(); let nextId = 1;
child.stdout.on('data', (chunk) => { buffer += chunk.toString(); let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch (e) { continue; } const r = pending.get(m.id); if (r) { pending.delete(m.id); r(m); } } });
const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args || {} }); const result = r.result || {}; return { isError: Boolean(result.isError), text: (result.content || []).filter((i) => i.type === 'text').map((i) => i.text).join('') }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {};
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fleet', version: '0' } });
await sleep(1500);
report.afterInit = counts();
let stopped = false;
for (let i = 0; i < 30; i += 1) { await sleep(1000); const c = counts(); if (c.engine === 0) { stopped = true; report.idleStopAfterMs = (i + 1) * 1000 + 1500; break; } }
report.idleStopWhileConnected = stopped;
const start = Date.now();
const nav = await call('browser_navigate', { url: 'example.com' });
report.navigateAfterIdleStop = { ms: Date.now() - start, isError: nav.isError, ok: nav.text.includes('Example Domain') };
report.afterNavigate = counts();
await call('browser_lease', { action: 'close', lease: 'main' });
let stopped2 = false;
for (let i = 0; i < 30; i += 1) { await sleep(1000); const c = counts(); if (c.engine === 0) { stopped2 = true; report.idleAfterCloseMs = (i + 1) * 1000; break; } }
report.idleStopAfterLeaseClose = stopped2;
child.stdin.end();
await sleep(300);
execSync('"' + exe + '" stop', { encoding: 'utf8' });
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 300);
