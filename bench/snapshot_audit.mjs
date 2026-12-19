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
const lines = yaml.split('\n');
const urlLines = lines.filter((l) => l.includes('/url:'));
const urlBytes = urlLines.reduce((s, l) => s + l.length + 1, 0);
console.log('TOTAL', yaml.length, 'LINES', lines.length, 'URL_LINES', urlLines.length, 'URL_BYTES', urlBytes, 'pct', ((urlBytes / yaml.length) * 100).toFixed(1));
console.log('TEXT_DIGEST_BYTES', snap.text.length);
console.log('SAMPLE_URL_LINES', JSON.stringify(urlLines.slice(0, 5)));
const kinds = {};
for (const l of lines) {
  const m = l.trim().match(/^- ([a-zA-Z]+)/);
  const key = m ? m[1] : 'other';
  kinds[key] = (kinds[key] || 0) + 1;
}
console.log('KINDS', JSON.stringify(kinds));
console.log('HEAD');
console.log(lines.slice(0, 20).join('\n'));
child.stdin.end();
await new Promise((r) => setTimeout(r, 500));
execSync('"' + exe + '" stop', { encoding: 'utf8' });
setTimeout(() => process.exit(0), 300);
