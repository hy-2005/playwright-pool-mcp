import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env });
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
const call = async (name, args) => {
  const response = await rpc('tools/call', { name, arguments: args || {} });
  const result = response.result || {};
  return { text: (result.content || []).filter((i) => i.type === 'text').map((i) => i.text).join(''), structured: result.structuredContent || {} };
};
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'modes', version: '0' } });
const nav = await call('browser_navigate', { url: 'https://github.com/trending' });
console.log('navigate text bytes', nav.text.length, 'snapshot mode', nav.structured.snapshot && nav.structured.snapshot.mode, 'lines', nav.structured.snapshot && nav.structured.snapshot.lines);
const page1 = await call('browser_snapshot', { mode: 'page' });
console.log('page1 bytes', page1.text.length, 'mode', page1.structured.snapshot && page1.structured.snapshot.mode, 'lines', page1.structured.snapshot && page1.structured.snapshot.lines, 'unchanged', page1.structured.snapshot && page1.structured.snapshot.unchanged);
const page2 = await call('browser_snapshot', { mode: 'page' });
console.log('page2 bytes', page2.text.length, 'unchanged', page2.structured.snapshot && page2.structured.snapshot.unchanged, 'fast', page2.structured.snapshot && page2.structured.snapshot.fast);
const compact = await call('browser_snapshot', { mode: 'compact' });
console.log('compact bytes', compact.text.length, 'mode', compact.structured.snapshot && compact.structured.snapshot.mode, 'unchanged', compact.structured.snapshot && compact.structured.snapshot.unchanged);
const auto = await call('browser_click', { target: 'e1' }).catch(() => ({}));
console.log('click text bytes', auto.text ? auto.text.length : 0);
child.stdin.end();
await new Promise((r) => setTimeout(r, 500));
execSync('"' + exe + '" stop', { encoding: 'utf8' });
setTimeout(() => process.exit(0), 300);
