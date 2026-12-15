import { spawn, execSync } from 'child_process';

const exe = process.argv[2];
const env = { ...process.env, BROWSERD_STRICT: '1' };
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'inherit'], env });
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
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const call = (name, args) => rpc('tools/call', { name, arguments: args });
function memory() {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const children = new Map();
  for (const proc of list) {
    if (!children.has(proc.ParentProcessId)) children.set(proc.ParentProcessId, []);
    children.get(proc.ParentProcessId).push(proc.ProcessId);
  }
  let total = 0;
  let count = 0;
  const stack = [child.pid];
  while (stack.length) {
    const current = stack.pop();
    for (const pid of children.get(current) || []) {
      const proc = list.find((entry) => entry.ProcessId === pid);
      if (proc) { total += proc.WorkingSetSize; count += 1; }
      stack.push(pid);
    }
  }
  return { mb: Math.round(total / 1048576), procs: count };
}

const start = Date.now();
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'leases', version: '0' } });
console.log('handshake', Date.now() - start, 'ms');
const report = { cold: Date.now() - start, leases: [] };
for (const name of ['w1', 'w2', 'w3']) {
  const openStart = Date.now();
  const opened = await call('browser_navigate', { url: 'about:blank', lease: name, snapshot: 'none' });
  report.leases.push({ name, openMs: Date.now() - openStart, isError: Boolean(opened.result && opened.result.isError) });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  report.leases[report.leases.length - 1].memory = memory();
}
const implicit = await call('browser_snapshot', {});
console.log('STRICT implicit call ->', implicit.result && implicit.result.isError ? 'ERROR (expected)' : 'accepted');
console.log('STRICT message:', (implicit.result && implicit.result.content && implicit.result.content[0] && implicit.result.content[0].text || '').slice(0, 200));
const status = await call('browser_status', {});
console.log('STATUS:', (status.result && status.result.content && status.result.content[0].text || '').slice(0, 600));
await call('browser_lease', { action: 'close', lease: 'w1' });
await call('browser_lease', { action: 'close', lease: 'w2' });
await call('browser_lease', { action: 'close', lease: 'w3' });
console.log(JSON.stringify(report, null, 1));
child.stdin.end();
setTimeout(() => process.exit(0), 800);
