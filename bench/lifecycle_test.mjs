import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
// In-process engine mode: the lifecycle env must belong to the process under test and
// memory() walks the shim's own process tree.
const env = { ...process.env, BROWSERD_NO_DAEMON: '1', BROWSERD_IDLE_FREEZE_MS: '1500', BROWSERD_IDLE_HIBERNATE_MS: '4000', BROWSERD_LIFECYCLE_TICK_MS: '400' };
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
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function tool(name, args) {
  const started = Date.now();
  const response = await rpc('tools/call', { name, arguments: args || {} });
  const result = response.result || {};
  const text = (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('');
  return { wallMs: Date.now() - started, text, structured: result.structuredContent || {}, isError: Boolean(result.isError) };
}
function memory() {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const children = new Map();
  for (const proc of list) {
    if (!children.has(proc.ParentProcessId)) children.set(proc.ParentProcessId, []);
    children.get(proc.ParentProcessId).push(proc.ProcessId);
  }
  let total = 0;
  const stack = [child.pid];
  while (stack.length) {
    const current = stack.pop();
    for (const pid of children.get(current) || []) {
      const proc = list.find((entry) => entry.ProcessId === pid);
      if (proc) total += proc.WorkingSetSize;
      stack.push(pid);
    }
  }
  return Math.round(total / 1048576);
}
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lifecycle', version: '0' } });
const report = {};
const nav = await tool('browser_navigate', { url: 'example.com' });
report.navigateMs = nav.wallMs;
await tool('browser_evaluate', { expression: '() => { console.error("probe error 42"); console.warn("probe warn"); fetch("https://example.com/__missing__").catch(() => {}); throw new Error("probe page error"); }' });
const observeConsole = await tool('browser_observe', { kind: 'console', level: 'warning' });
report.console = observeConsole.text.slice(0, 500);
const observeErrors = await tool('browser_observe', { kind: 'pageerror' });
report.pageErrors = observeErrors.text.slice(0, 300);
const observeNetwork = await tool('browser_observe', { kind: 'network' });
report.network = observeNetwork.text.slice(0, 400);
await new Promise((resolve) => setTimeout(resolve, 2600));
const frozenStatus = await tool('browser_status', {});
report.frozenStatus = frozenStatus.text.split('\n').slice(0, 6).join('\n');
report.memoryFrozen = memory();
await new Promise((resolve) => setTimeout(resolve, 4200));
const hibernatedStatus = await tool('browser_status', {});
report.hibernatedStatus = hibernatedStatus.text.split('\n').slice(0, 6).join('\n');
report.memoryHibernated = memory();
const wakeStart = Date.now();
const wake = await tool('browser_navigate', { url: 'about:blank' });
report.wakeMs = Date.now() - wakeStart;
report.wakeIsError = wake.isError;
report.afterWakeStatus = (await tool('browser_status', {})).text.split('\n').slice(0, 5).join('\n');
console.log(JSON.stringify(report, null, 1));
child.stdin.end();
setTimeout(() => process.exit(0), 900);
