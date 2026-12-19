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
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'snap', version: '0' } });
await call('browser_navigate', { url: 'https://github.com/trending', snapshot: 'none' });
const snap = await call('browser_snapshot', {});
const yaml = (snap.structured.snapshot && snap.structured.snapshot.yaml) || '';
const patterns = ['\\[cursor=pointer\\]', '\\[level=\\d+\\]', '\\[active\\]', '\\[disabled\\]', '\\[checked\\]', '\\[pressed\\]', '\\[expanded\\]', '\\[selected\\]', '\\[ref=e\\d+\\]'];
for (const p of patterns) {
  const matches = yaml.match(new RegExp(p, 'g')) || [];
  const bytes = matches.reduce((s, m) => s + m.length, 0);
  console.log(p, matches.length, bytes);
}
const indent = yaml.split('\n').reduce((s, l) => s + (l.length - l.trimStart().length), 0);
console.log('INDENT_BYTES', indent, 'of', yaml.length);
const generic = (yaml.match(/^- +generic /gm) || []).length;
console.log('GENERIC_LINES', generic);
console.log('UNIQUE_LINES', new Set(yaml.split('\n').map((l) => l.trim())).size);
child.stdin.end();
await new Promise((r) => setTimeout(r, 500));
execSync('"' + exe + '" stop', { encoding: 'utf8' });
setTimeout(() => process.exit(0), 300);
