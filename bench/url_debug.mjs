import { spawn } from 'child_process';
const exe = process.argv[2];
const env = { ...process.env };
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'inherit'], env });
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
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
const nav = await tool('browser_navigate', { url: 'example.com' });
console.log('NAV', nav.isError, nav.text.split('\n').slice(0, 4).join('\n'));
const status = await tool('browser_status', {});
console.log('STATUS', status.text.split('\n').slice(0, 4).join('\n'));
const ev = await tool('browser_evaluate', { expression: '() => document.title' });
console.log('EVAL', ev.isError, ev.text.split('\n').slice(0, 3).join('\n'));
const after = await tool('browser_status', {});
console.log('AFTER', after.text.split('\n').slice(0, 4).join('\n'));
child.stdin.end();
setTimeout(() => process.exit(0), 600);
