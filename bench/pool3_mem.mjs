import { spawn, execSync } from 'child_process';

const wrapper = 'C:\\Users\\zktt\\.claude\\mcp\\playwright-pool-mcp\\playwright-pool-script.js';
const cwd = 'C:\\Users\\zktt\\.claude\\mcp\\playwright-pool-mcp';
const env = { ...process.env, BROWSER_POOL_BASE_PORT: '9700', BROWSER_POOL_DEBUG: '0' };
const child = spawn(process.execPath, [wrapper], { stdio: ['pipe', 'pipe', 'ignore'], env, cwd });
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
  let total = 0; let count = 0;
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
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pool3', version: '0' } });
console.log('handshake', Date.now() - start, 'ms');
const agents = ['a', 'b', 'c'];
const started = Date.now();
const results = await Promise.all(agents.map((agent) => call('browser_navigate', { url: 'about:blank', _agent_id: agent })));
console.log('3 agents first browse:', Date.now() - started, 'ms', results.map((r) => (r.result && r.result.isError ? 'ERR' : 'ok')).join(','));
await new Promise((resolve) => setTimeout(resolve, 3000));
const mem = memory();
console.log('POOL 3-agent memory:', JSON.stringify(mem));
await Promise.all(agents.map((agent) => call('browser_close', { _agent_id: agent })).map((p) => p.catch(() => {})));
child.stdin.end();
setTimeout(() => process.exit(0), 1200);
