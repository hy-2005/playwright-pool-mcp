import { spawn, execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const exe = process.argv[2];
const report = {};
function client(env) {
  const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } });
  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch (error) { continue; }
      const resolve = pending.get(message.id);
      if (resolve) { pending.delete(message.id); resolve(message); }
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const response = await rpc('tools/call', { name, arguments: args || {} });
    const result = response.result || {};
    return { isError: Boolean(result.isError), text: (result.content || []).filter((i) => i.type === 'text').map((i) => i.text).join(''), structured: result.structuredContent || {} };
  };
  return { child, rpc, tool };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusJson = () => JSON.parse(execSync('"' + exe + '" status --json', { encoding: 'utf8' }));
const daemonPid = () => JSON.parse(fs.readFileSync(path.join(process.env.LOCALAPPDATA, 'browserd', 'daemon.json'), 'utf8')).pid;

// --- Part 1: max leases eviction ---
const a = client({ BROWSERD_MAX_LEASES: '2' });
await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'A', version: '0' } });
const navA = await a.tool('browser_navigate', { url: 'example.com', lease: 'a' });
report.navA = navA.isError ? navA.text.slice(0, 120) : navA.text.split('\n')[1];
const b = client({});
await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'B', version: '0' } });
await b.tool('browser_navigate', { url: 'https://example.com/?b', lease: 'b' });
await sleep(2600);
const c = client({});
await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'C', version: '0' } });
const navC = await c.tool('browser_navigate', { url: 'https://example.com/?c', lease: 'c' });
report.navC = navC.isError ? navC.text.slice(0, 200) : navC.text.split('\n').slice(0, 2).join(' | ');
report.navC_evictedLine = navC.text.split('\n').filter((l) => l.includes('evicted')).join(' ');
const afterCap = statusJson();
report.afterCap = {
  maxLeases: afterCap.maxLeases,
  leases: afterCap.leases.map((l) => ({ name: l.name, state: l.state, url: l.url })),
  statsOps: Object.keys((afterCap.stats || {}).ops || {}),
  requests: afterCap.stats && afterCap.stats.requests,
};
await sleep(2500);
const d = client({});
await d.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'D', version: '0' } });
const navD = await d.tool('browser_navigate', { url: 'https://example.com/?d', lease: 'd' });
report.navD_evictedLine = navD.text.split('\n').filter((l) => l.includes('evicted')).join(' ');
const afterCap2 = statusJson();
report.afterCap2 = afterCap2.leases.map((l) => ({ name: l.name, state: l.state }));

// --- Part 2: engine crash recovery ---
const enginePid = (() => {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const daemon = daemonPid();
  const nodeChild = list.find((p) => p.ParentProcessId === daemon && (p.Name || '').toLowerCase() === 'node.exe');
  return nodeChild && nodeChild.ProcessId;
})();
report.enginePid = enginePid;
try { process.kill(enginePid); } catch (error) { report.killError = String(error); }
await sleep(800);
const afterCrash = await c.tool('browser_snapshot', { lease: 'c' });
report.afterCrash = { isError: afterCrash.isError, head: afterCrash.text.split('\n').slice(0, 3).join(' | '), hasNotice: afterCrash.text.includes('restarted') };
report.afterCrashStatus = statusJson().stats && { requests: statusJson().stats.requests };

// --- Part 3: daemon restart while shim stays connected ---
execSync('"' + exe + '" stop', { encoding: 'utf8' });
await sleep(600);
const afterRestart = await c.tool('browser_navigate', { url: 'example.com', lease: 'c' });
report.afterDaemonRestart = { isError: afterRestart.isError, head: afterRestart.text.split('\n').slice(0, 3).join(' | '), hasNotice: afterRestart.text.includes('restarted') };

for (const handle of [a, b, c, d]) { try { handle.child.stdin.end(); } catch (error) {} }
await sleep(800);
execSync('"' + exe + '" stop', { encoding: 'utf8' });
await sleep(800);
report.final = { browserd: (execSync('powershell -NoProfile -Command "(Get-Process browserd -ErrorAction SilentlyContinue).Count"', { encoding: 'utf8' }) || '').trim() };
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 400);
