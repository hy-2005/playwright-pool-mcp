import { spawn } from 'child_process';
const child = spawn(process.execPath, ['C:\\Users\\zktt\\.claude\\mcp\\playwright-pool-mcp\\playwright-pool-script.js'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, BROWSER_POOL_BASE_PORT: '9900' } });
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
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'size', version: '0' } });
const listing = await rpc('tools/list', {});
const json = JSON.stringify(listing.result);
console.log('OLD_TOOLS_JSON_BYTES', json.length, 'TOOLS', listing.result.tools.length);
const totalDesc = listing.result.tools.reduce((s, t) => s + (t.description || '').length, 0);
const totalSchema = listing.result.tools.reduce((s, t) => s + JSON.stringify(t.inputSchema || {}).length, 0);
console.log('OLD_TOTAL_DESC', totalDesc, 'OLD_TOTAL_SCHEMA', totalSchema);
child.stdin.end();
setTimeout(() => process.exit(0), 300);
