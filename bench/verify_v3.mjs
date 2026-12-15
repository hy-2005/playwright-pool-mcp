import { spawn, execSync } from 'child_process';

const exe = process.argv[2];
const extraEnv = process.argv[3] ? JSON.parse(process.argv[3]) : {};
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...extraEnv } });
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
  for (const item of content) if (item.type === 'text') bytes += (item.text || '').length;
  const text = content.filter((item) => item.type === 'text').map((item) => item.text).join('');
  return { wallMs: Date.now() - started, bytes, isError: Boolean(result.isError), text, structured: result.structuredContent || {} };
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
      if (proc) { total += proc.WorkingSetSize; const key = (proc.Name || '?').toLowerCase(); byName[key] = (byName[key] || 0) + proc.WorkingSetSize; }
      stack.push(pid);
    }
  }
  const rounded = {};
  for (const [key, value] of Object.entries(byName)) rounded[key] = Math.round(value / 1048576);
  return { totalMB: Math.round(total / 1048576), byName: rounded };
}

const report = { env: extraEnv };
const hs = Date.now();
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v3', version: '0' } });
report.handshakeMs = Date.now() - hs;
const first = await tool('browser_status', {});
report.firstToolMs = first.wallMs;

const nav = await tool('browser_navigate', { url: 'https://github.com/trending' });
report.navigate = { wallMs: nav.wallMs, bytes: nav.bytes, timings: nav.structured.timings, snapshot: nav.structured.snapshot && { mode: nav.structured.snapshot.mode, lines: nav.structured.snapshot.lines, refs: nav.structured.snapshot.refs, ms: nav.structured.snapshot.ms } };

// 8 no-op steps: measure per-action overhead of act with auto snapshot (fast unchanged path)
const overhead = [];
for (let index = 0; index < 8; index += 1) {
  const step = await tool('browser_act', { actions: [{ type: 'evaluate', expression: '() => window.scrollY' }] });
  overhead.push({ wallMs: step.wallMs, bytes: step.bytes, unchanged: Boolean(step.structured.snapshot && step.structured.snapshot.unchanged), fast: Boolean(step.structured.snapshot && step.structured.snapshot.fast) });
}
report.noopSteps = overhead;

// explicit snapshot repeated
const repeat = [];
for (let index = 0; index < 4; index += 1) {
  const step = await tool('browser_snapshot', {});
  repeat.push({ wallMs: step.wallMs, bytes: step.bytes, unchanged: Boolean(step.structured.snapshot && step.structured.snapshot.unchanged) });
}
report.repeatSnapshot = repeat;

// hidden element click should fail fast
const hiddenStart = Date.now();
const hidden = await tool('browser_act', { actions: [{ type: 'click', target: 'a[href="/login"]' }] });
report.hiddenClick = { wallMs: hidden.wallMs, text: hidden.text.split('\n').slice(0, 6).join('\n') };

// DOM change then diff snapshot
await tool('browser_act', { actions: [{ type: 'evaluate', expression: '() => { const d = document.createElement("div"); d.setAttribute("role","button"); d.setAttribute("aria-label","browserd probe"); d.textContent = "probe"; document.body.appendChild(d); return true; }' }] });
const diff = await tool('browser_snapshot', { mode: 'diff' });
report.diffSnapshot = { wallMs: diff.wallMs, bytes: diff.bytes, text: diff.text.split('\n').slice(0, 12).join('\n') };

report.memory = memory();
await tool('browser_lease', { action: 'close' });
child.stdin.end();
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 800);
