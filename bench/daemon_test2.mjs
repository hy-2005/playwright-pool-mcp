import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const results = {};
function client() {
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
  return { child, rpc, tool };
}
const procs = () => {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object Name | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const count = {};
  for (const proc of list) { const key = (proc.Name || '?').toLowerCase(); count[key] = (count[key] || 0) + 1; }
  return { browserd: count['browserd.exe'] || 0, chrome: (count['chrome-headless-shell.exe'] || 0) + (count['chrome.exe'] || 0) };
};
const a = client();
let started = Date.now();
await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'A', version: '0' } });
results.aHandshake = Date.now() - started;
started = Date.now();
results.aNav = (await a.tool('browser_navigate', { url: 'example.com' })).text.split('\n')[1];
results.aFirstCall = Date.now() - started;
results.afterA = procs();
const b = client();
await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'B', version: '0' } });
started = Date.now();
results.bNav = (await b.tool('browser_navigate', { url: 'https://example.com/?from=b' })).text.split('\n')[1];
results.bFirstCall = Date.now() - started;
results.afterB = procs();
results.listA = (await a.tool('browser_lease', { action: 'list' })).text;
results.status = execSync('"' + exe + '" status', { encoding: 'utf8' }).trim();
a.child.stdin.end();
b.child.stdin.end();
await new Promise((resolve) => setTimeout(resolve, 1500));
results.afterClose = procs();
results.stop = execSync('"' + exe + '" stop', { encoding: 'utf8' }).trim();
await new Promise((resolve) => setTimeout(resolve, 2000));
results.afterStop = procs();
console.log(JSON.stringify(results, null, 1));
setTimeout(() => process.exit(0), 400);
