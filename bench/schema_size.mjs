import { spawn } from 'child_process';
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
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'size', version: '0' } });
const listing = await rpc('tools/list', {});
const json = JSON.stringify(listing.result);
console.log('TOOLS_JSON_BYTES', json.length, 'TOOLS', listing.result.tools.length);
const sizes = listing.result.tools.map((tool) => ({ name: tool.name, desc: tool.description.length, schema: JSON.stringify(tool.inputSchema).length }));
sizes.sort((a, b) => (b.desc + b.schema) - (a.desc + a.schema));
console.log('TOP', JSON.stringify(sizes.slice(0, 6)));
console.log('TOTAL_DESC', sizes.reduce((s, x) => s + x.desc, 0), 'TOTAL_SCHEMA', sizes.reduce((s, x) => s + x.schema, 0));
child.stdin.end();
setTimeout(() => process.exit(0), 500);
