// A/B harness: runs the same browser tasks against the legacy pool MCP and browserd.
// Usage: node bench/mcp_ab.mjs --target browserd --exe <path to browserd.exe>
//        node bench/mcp_ab.mjs --target pool --exe <path to playwright-pool-script.js>
import { spawn, execSync } from 'child_process';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const index = argv.indexOf('--' + name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
const target = arg('target', 'browserd');
const exe = arg('exe');
const outJson = arg('out', null);

const isPool = target === 'pool';
const command = isPool ? process.execPath : exe;
const args = isPool ? [exe] : ['mcp'];
const env = {
  ...process.env,
  BROWSERD_PLAYWRIGHT_PATHS: 'C:\\Users\\zktt\\.claude\\mcp\\playwright-pool-mcp\\node_modules',
  BROWSER_POOL_BASE_PORT: '9600',
  BROWSER_POOL_DEBUG: '0',
};
const cwd = isPool ? 'C:\\Users\\zktt\\.claude\\mcp\\playwright-pool-mcp' : process.cwd();

const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], env, cwd });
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
    try {
      message = JSON.parse(line);
    } catch (error) {
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

function rpc(method, params, timeoutMs) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('rpc timeout: ' + method));
    }, timeoutMs || 120000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message || 'rpc error'));
      else resolve(message.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

function memoryOfTree(rootPid) {
  const cmd =
    'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress"';
  const list = JSON.parse(execSync(cmd, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  const children = new Map();
  for (const proc of list) {
    if (!children.has(proc.ParentProcessId)) children.set(proc.ParentProcessId, []);
    children.get(proc.ParentProcessId).push(proc.ProcessId);
  }
  let total = 0;
  let count = 0;
  const stack = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const pid of children.get(current) || []) {
      const proc = list.find((p) => p.ProcessId === pid);
      if (proc) {
        total += proc.WorkingSetSize;
        count += 1;
      }
      stack.push(pid);
    }
  }
  return { mb: Math.round(total / 1048576), procs: count };
}

const tasks = [
  { name: 'navigate example.com', pool: ['browser_navigate', { url: 'example.com' }], browserd: ['browser_navigate', { url: 'example.com' }] },
  { name: 'navigate github trending', pool: ['browser_navigate', { url: 'https://github.com/trending' }], browserd: ['browser_navigate', { url: 'https://github.com/trending' }] },
  { name: 'snapshot', pool: ['browser_snapshot', {}], browserd: ['browser_snapshot', {}] },
  { name: 'click repo link', pool: ['browser_click', { target: 'h2 a >> nth=0', element: 'repo title link' }], browserd: ['browser_click', { target: 'h2 a >> nth=0' }] },
  { name: 'evaluate', pool: ['browser_evaluate', { function: '() => ({ title: document.title })' }], browserd: ['browser_evaluate', { expression: '() => ({ title: document.title })' }] },
  { name: 'screenshot jpeg', pool: ['browser_take_screenshot', { type: 'jpeg' }], browserd: ['browser_screenshot', { format: 'jpeg', quality: 60 }] },
  { name: 'snapshot after actions', pool: ['browser_snapshot', {}], browserd: ['browser_snapshot', {}] },
];

function payloadOf(result) {
  if (!result || !Array.isArray(result.content)) return { bytes: 0, isError: Boolean(result && result.isError) };
  let bytes = 0;
  for (const item of result.content) {
    if (item.type === 'text') bytes += (item.text || '').length;
    else if (item.type === 'image') bytes += Math.round(((item.data || '').length * 3) / 4);
  }
  return { bytes, isError: Boolean(result.isError) };
}

const report = { target, tasks: [], memory: null, coldStartMs: null, tools: null };
const bootStart = Date.now();
const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'ab-harness', version: '0' },
});
notify('notifications/initialized', {});
report.handshakeMs = Date.now() - bootStart;
const listing = await rpc('tools/list', {});
report.tools = listing.tools.map((tool) => ({
  name: tool.name,
  params: Object.keys((tool.inputSchema && tool.inputSchema.properties) || {}).length,
}));
report.toolsCount = listing.tools.length;
report.paramCount = report.tools.reduce((sum, tool) => sum + tool.params, 0);

const firstStart = Date.now();
for (const task of tasks) {
  const spec = isPool ? task.pool : task.browserd;
  const started = Date.now();
  let result = null;
  let error = null;
  try {
    result = await rpc('tools/call', { name: spec[0], arguments: spec[1] });
  } catch (caught) {
    error = String(caught.message || caught);
  }
  const wall = Date.now() - started;
  const payload = payloadOf(result);
  if (task.name === 'navigate example.com' && report.coldStartMs === null) {
    report.coldStartMs = Date.now() - firstStart;
  }
  report.tasks.push({ name: task.name, wallMs: wall, bytes: payload.bytes, isError: payload.isError, error });
}
report.memory = memoryOfTree(child.pid);
report.totalWallMs = report.tasks.reduce((sum, task) => sum + task.wallMs, 0);
report.totalBytes = report.tasks.reduce((sum, task) => sum + task.bytes, 0);

const closeTool = isPool ? ['browser_close', {}] : ['browser_lease', { action: 'close' }];
try {
  await rpc('tools/call', { name: closeTool[0], arguments: closeTool[1] }, 30000);
} catch (error) {
  // ignore
}
child.stdin.end();
setTimeout(() => process.exit(0), 800);

if (outJson) {
  const fs = await import('fs');
  fs.writeFileSync(outJson, JSON.stringify(report, null, 1));
}
