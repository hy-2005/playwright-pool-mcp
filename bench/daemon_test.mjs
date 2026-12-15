import { spawn, execSync } from 'child_process';

const exe = process.argv[2];
const results = {};

function mcpClient(label) {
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
  return { child, rpc, tool, label };
}

function processCounts() {
  const script = 'Get-CimInstance Win32_Process | Select-Object Name,ProcessId,ParentProcessId | ConvertTo-Json -Compress';
  const list = JSON.parse(execSync('powershell -NoProfile -Command "' + script + '"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const names = {};
  for (const proc of list) {
    const key = (proc.Name || '?').toLowerCase();
    names[key] = (names[key] || 0) + 1;
  }
  return {
    browserd: names['browserd.exe'] || 0,
    node: names['node.exe'] || 0,
    chrome: names['chrome-headless-shell.exe'] || 0,
  };
}

const a = mcpClient('A');
let started = Date.now();
await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'A', version: '0' } });
results.aHandshakeMs = Date.now() - started;
started = Date.now();
const navA = await a.tool('browser_navigate', { url: 'example.com' });
results.aFirstCallMs = Date.now() - started;
results.aNav = navA.text.split('\n').slice(0, 3).join(' | ');
results.afterA = processCounts();

const b = mcpClient('B');
started = Date.now();
await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'B', version: '0' } });
results.bHandshakeMs = Date.now() - started;
started = Date.now();
const navB = await b.tool('browser_navigate', { url: 'https://github.com/trending' });
results.bFirstCallMs = Date.now() - started;
results.bNav = navB.text.split('\n').slice(0, 3).join(' | ');
results.afterB = processCounts();

const leaseA = await a.tool('browser_lease', { action: 'list' });
const leaseB = await b.tool('browser_lease', { action: 'list' });
results.leaseA = leaseA.text.split('\n').slice(0, 3).join(' | ');
results.leaseB = leaseB.text.split('\n').slice(0, 3).join(' | ');

results.statusCli = execSync('"' + exe + '" status', { encoding: 'utf8' }).trim();

a.child.stdin.end();
await new Promise((resolve) => setTimeout(resolve, 1500));
results.afterAClose = processCounts();
b.child.stdin.end();
await new Promise((resolve) => setTimeout(resolve, 1500));
results.afterBClose = processCounts();
results.stopCli = execSync('"' + exe + '" stop', { encoding: 'utf8' }).trim();
await new Promise((resolve) => setTimeout(resolve, 1500));
results.afterStop = processCounts();
console.log(JSON.stringify(results, null, 1));
setTimeout(() => process.exit(0), 500);
