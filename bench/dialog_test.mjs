import { spawn, execSync } from 'child_process';
import http from 'http';
const exe = process.argv[2];
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>Dialog Test</title></head><body><h1>Dialog Test</h1><button id="alert">Alert</button><button id="confirm">Confirm</button><button id="prompt">Prompt</button><div id="out">none</div><script>document.getElementById("alert").onclick=()=>{alert("hello alert");};document.getElementById("confirm").onclick=()=>{document.getElementById("out").textContent="confirm:"+confirm("sure?");};document.getElementById("prompt").onclick=()=>{document.getElementById("out").textContent="prompt:"+prompt("name?","def");};</script></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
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
  const started = Date.now();
  const response = await rpc('tools/call', { name, arguments: args || {} });
  const result = response.result || {};
  return { ms: Date.now() - started, isError: Boolean(result.isError), text: (result.content || []).filter((i) => i.type === 'text').map((i) => i.text).join('') };
};
const report = {};
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dialog2', version: '0' } });
await call('browser_navigate', { url: 'http://127.0.0.1:' + port + '/' });
const click = await call('browser_click', { target: '#alert' });
report.alertClick = { ms: click.ms, isError: click.isError, hasDialog: click.text.includes('DIALOG alert: "hello alert"') };
const snap = await call('browser_snapshot', {});
report.snapshotWhileDialog = { ms: snap.ms, isError: snap.isError, head: snap.text.slice(0, 160) };
const accept = await call('browser_modal', { action: 'accept' });
report.accept = { ms: accept.ms, isError: accept.isError };
const confirm = await call('browser_click', { target: '#confirm' });
report.confirmClick = { ms: confirm.ms, isError: confirm.isError, hasDialog: confirm.text.includes('DIALOG confirm') };
const accept2 = await call('browser_modal', { action: 'accept' });
report.accept2 = { ms: accept2.ms, isError: accept2.isError };
const out1 = await call('browser_evaluate', { expression: '() => document.getElementById("out").textContent' });
report.outAfterConfirm = out1.text.trim().split('\n').slice(-1)[0];
const prompt = await call('browser_click', { target: '#prompt' });
report.promptClick = { hasDialog: prompt.text.includes('DIALOG prompt') };
const accept3 = await call('browser_modal', { action: 'accept', prompt_text: 'Alice' });
report.accept3 = { isError: accept3.isError };
const out2 = await call('browser_evaluate', { expression: '() => document.getElementById("out").textContent' });
report.outAfterPrompt = out2.text.trim().split('\n').slice(-1)[0];
const dismiss = await call('browser_click', { target: '#confirm' });
const dis = await call('browser_modal', { action: 'dismiss' });
report.dismiss = { isError: dis.isError };
const out3 = await call('browser_evaluate', { expression: '() => document.getElementById("out").textContent' });
report.outAfterDismiss = out3.text.trim().split('\n').slice(-1)[0];
console.log(JSON.stringify(report, null, 1));
child.stdin.end();
await new Promise((r) => setTimeout(r, 400));
execSync('"' + exe + '" stop', { encoding: 'utf8' });
server.close();
setTimeout(() => process.exit(0), 300);