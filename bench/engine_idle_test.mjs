import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const env = { ...process.env, BROWSERD_ENGINE_IDLE_MS: '2000', BROWSERD_DAEMON_IDLE_MS: '120000' };
function procCounts() {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object Name,CommandLine | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const count = { browserd: 0, engine: 0, chrome: 0 };
  for (const p of list) {
    const name = (p.Name || '').toLowerCase();
    if (name === 'browserd.exe') count.browserd += 1;
    if (name === 'node.exe' && (p.CommandLine || '').includes('browserd-engine')) count.engine += 1;
    if (name.includes('chrome')) count.chrome += 1;
  }
  return count;
}
function client() {
  const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env });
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
    return { isError: Boolean(result.isError), text: (result.content || []).filter((i) => i.type === 'text').map((i) => i.text).join('') };
  };
  return { child, rpc, tool };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {};
const a = client();
await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle-engine-1', version: '0' } });
await a.tool('browser_navigate', { url: 'example.com' });
report.afterUse = procCounts();
a.child.stdin.end();
await sleep(1500);
report.afterDisconnect = procCounts();
let stopped = false;
for (let i = 0; i < 30; i += 1) {
  await sleep(1000);
  const counts = procCounts();
  if (counts.engine === 0 && counts.chrome === 0 && counts.browserd === 1) { stopped = true; report.stoppedAfterMs = (i + 1) * 1000 + 1500; report.afterIdle = counts; break; }
}
report.engineStopped = stopped;
if (!stopped) report.afterIdle = procCounts();
const b = client();
await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle-engine-2', version: '0' } });
const start = Date.now();
const nav = await b.tool('browser_navigate', { url: 'example.com' });
report.wakeAfterEngineStopMs = Date.now() - start;
report.afterWakeOk = !nav.isError && nav.text.includes('Example Domain');
report.afterWakeCounts = procCounts();
b.child.stdin.end();
await sleep(500);
execSync('"' + exe + '" stop', { encoding: 'utf8' });
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 400);
