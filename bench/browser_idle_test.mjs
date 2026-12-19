import { spawn, execSync } from 'child_process';
const exe = process.argv[2];
const env = { ...process.env, BROWSERD_IDLE_FREEZE_MS: '400', BROWSERD_IDLE_HIBERNATE_MS: '800', BROWSERD_LIFECYCLE_TICK_MS: '200', BROWSERD_BROWSER_IDLE_MS: '1000' };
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
const snapshot = () => {
  const value = JSON.parse(execSync('"' + exe + '" status --json', { encoding: 'utf8' }));
  return {
    browser: value.browser ? value.browser.version : null,
    leases: (value.leases || []).map((l) => ({ name: l.name, state: l.state, pages: l.pages })),
  };
};
const report = {};
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle', version: '0' } });
await tool('browser_navigate', { url: 'example.com' });
report.afterNav = snapshot();
await sleep(900);
report.afterFrozen = snapshot();
await sleep(900);
report.afterHibernate = snapshot();
await sleep(1500);
report.afterBrowserIdle = snapshot();
const wakeStart = Date.now();
const nav = await tool('browser_navigate', { url: 'https://example.com/?wake' });
report.wakeMs = Date.now() - wakeStart;
report.afterWake = snapshot();
report.afterWakeOk = !nav.isError && nav.text.includes('example.com/?wake');
child.stdin.end();
await sleep(500);
execSync('"' + exe + '" stop', { encoding: 'utf8' });
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 400);
