import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const env = { ...process.env, BROWSERD_MAX_LEASES: '2' };
const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env });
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'S', version: '0' } });
await tool('browser_navigate', { url: 'example.com', lease: 'one' });
await tool('browser_navigate', { url: 'https://example.com/?two', lease: 'two' });
await sleep(2600);
const third = await tool('browser_navigate', { url: 'https://example.com/?three', lease: 'three' });
console.log('--- third call text ---');
console.log(third.text.split('\n').slice(0, 8).join('\n'));
console.log('--- status text ---');
console.log(execSync('"' + exe + '" status', { encoding: 'utf8' }));
child.stdin.end();
await sleep(600);
execSync('"' + exe + '" stop', { encoding: 'utf8' });
setTimeout(() => process.exit(0), 500);
