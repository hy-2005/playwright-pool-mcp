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
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '0' } });
const listing = await rpc('tools/list', {});
const rows = [];
function walk(value, path) {
  if (!value || typeof value !== 'object') return;
  if (typeof value.description === 'string') rows.push([value.description.length, path + '.description', value.description.slice(0, 200)]);
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'description') continue;
    walk(inner, path + '.' + key);
  }
}
for (const tool of listing.result.tools) walk(tool, tool.name);
rows.sort((a, b) => b[0] - a[0]);
console.log('TOTAL_DESC_CHARS', rows.reduce((s, r) => s + r[0], 0), 'COUNT', rows.length);
for (const row of rows.slice(0, 40)) console.log(row[0], row[1], '::', row[2].replace(/\n/g, ' '));
child.stdin.end();
setTimeout(() => process.exit(0), 300);
