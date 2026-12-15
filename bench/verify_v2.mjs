import { spawn, execSync } from 'child_process';

const exe = process.argv[2];
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env } });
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
  const content = Array.isArray(result.content) ? result.content : [];
  let bytes = 0;
  for (const item of content) {
    if (item.type === 'text') bytes += (item.text || '').length;
    else if (item.type === 'image') bytes += Math.round(((item.data || '').length * 3) / 4);
  }
  const text = content.filter((item) => item.type === 'text').map((item) => item.text).join('');
  const structured = result.structuredContent || {};
  return {
    wallMs: Date.now() - started,
    bytes,
    isError: Boolean(result.isError),
    text,
    structured,
  };
}
function memory() {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const children = new Map();
  for (const proc of list) {
    if (!children.has(proc.ParentProcessId)) children.set(proc.ParentProcessId, []);
    children.get(proc.ParentProcessId).push(proc.ProcessId);
  }
  const byName = {};
  let total = 0;
  const stack = [child.pid];
  while (stack.length) {
    const current = stack.pop();
    for (const pid of children.get(current) || []) {
      const proc = list.find((entry) => entry.ProcessId === pid);
      if (proc) {
        total += proc.WorkingSetSize;
        const key = (proc.Name || 'unknown').toLowerCase();
        byName[key] = (byName[key] || 0) + proc.WorkingSetSize;
      }
      stack.push(pid);
    }
  }
  const rounded = {};
  for (const [key, value] of Object.entries(byName)) rounded[key] = Math.round(value / 1048576);
  return { totalMB: Math.round(total / 1048576), byName: rounded };
}

const report = {};
const handshakeStart = Date.now();
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '0' } });
report.handshakeMs = Date.now() - handshakeStart;

const first = await tool('browser_status', {});
report.firstToolMs = first.wallMs;

const nav = await tool('browser_navigate', { url: 'https://github.com/trending' });
report.navigate = { wallMs: nav.wallMs, bytes: nav.bytes, snapshotMode: nav.structured.snapshot && nav.structured.snapshot.mode, refs: nav.structured.snapshot && nav.structured.snapshot.refs, lines: nav.structured.snapshot && nav.structured.snapshot.lines };

const again = await tool('browser_snapshot', {});
report.snapshotUnchanged = { wallMs: again.wallMs, bytes: again.bytes, unchanged: Boolean(again.structured.snapshot && again.structured.snapshot.unchanged) };

// batch: 3 actions in one call
const batch = await tool('browser_act', {
  actions: [
    { type: 'scroll', direction: 'down', pages: 2 },
    { type: 'wait', ms: 150 },
    { type: 'evaluate', expression: '() => window.scrollY' },
  ],
});
report.batchAct = {
  wallMs: batch.wallMs,
  bytes: batch.bytes,
  steps: (batch.structured.steps || []).map((step) => step.type + ':' + (step.ok ? 'ok' : 'fail') + ':' + step.ms),
  snapshotMode: batch.structured.snapshot && batch.structured.snapshot.mode,
  snapshotBytes: batch.structured.snapshot && batch.structured.snapshot.bytes,
  unchanged: Boolean(batch.structured.snapshot && batch.structured.snapshot.unchanged),
};

// same 3 actions as separate calls for comparison
const separate = [];
separate.push(await tool('browser_act', { actions: [{ type: 'scroll', direction: 'down', pages: 2 }], snapshot: 'none' }));
separate.push(await tool('browser_act', { actions: [{ type: 'wait', ms: 150 }], snapshot: 'none' }));
separate.push(await tool('browser_act', { actions: [{ type: 'evaluate', expression: '() => window.scrollY' }], snapshot: 'none' }));
report.separateAct = { wallMs: separate.reduce((sum, item) => sum + item.wallMs, 0), bytes: separate.reduce((sum, item) => sum + item.bytes, 0) };

// in-page click then auto diff
const click = await tool('browser_act', { actions: [{ type: 'click', target: 'a[href="/login"]', snapshot: 'none' }] });
report.clickLogin = { wallMs: click.wallMs, isError: click.isError, steps: (click.structured.steps || []).map((step) => step.ok) };

// click a filter chip that changes the list in place (diff candidate)
const chip = await tool('browser_act', { actions: [{ type: 'click', target: 'a[href*="since=daily"]' }] });
report.clickChip = {
  wallMs: chip.wallMs,
  isError: chip.isError,
  snapshotMode: chip.structured.snapshot && chip.structured.snapshot.mode,
  snapshotBytes: chip.structured.snapshot && chip.structured.snapshot.bytes,
  snapshotLines: chip.structured.snapshot && chip.structured.snapshot.lines,
};

report.memory = memory();
const status = await tool('browser_status', {});
report.statusText = status.text.slice(0, 400);
await tool('browser_lease', { action: 'close' });
child.stdin.end();
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 800);
