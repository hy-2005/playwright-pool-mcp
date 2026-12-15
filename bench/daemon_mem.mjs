import { spawn, execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const exe = process.argv[2];
function client(env) {
  const child = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } });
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
    return response.result || {};
  };
  return { child, rpc, tool };
}
function treeMemory(rootPid) {
  const list = JSON.parse(execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress"', { encoding: 'utf8', maxBuffer: 33554432 }));
  const children = new Map();
  for (const proc of list) {
    if (!children.has(proc.ParentProcessId)) children.set(proc.ParentProcessId, []);
    children.get(proc.ParentProcessId).push(proc.ProcessId);
  }
  let total = 0; let count = 0; const byName = {};
  const stack = [rootPid];
  while (stack.length) {
    const current = stack.pop();
    for (const pid of children.get(current) || []) {
      const proc = list.find((entry) => entry.ProcessId === pid);
      if (proc) { total += proc.WorkingSetSize; count += 1; const key = (proc.Name || '?').toLowerCase(); byName[key] = (byName[key] || 0) + proc.WorkingSetSize; }
      stack.push(pid);
    }
  }
  const rounded = {};
  for (const [key, value] of Object.entries(byName)) rounded[key] = Math.round(value / 1048576);
  return { totalMB: Math.round(total / 1048576), procs: count, byName: rounded };
}
const daemonPid = () => {
  const file = path.join(process.env.LOCALAPPDATA, 'browserd', 'daemon.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).pid;
};
const report = {};
{
  const a = client({});
  await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'A', version: '0' } });
  await a.tool('browser_navigate', { url: 'example.com' });
  const b = client({});
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'B', version: '0' } });
  await b.tool('browser_navigate', { url: 'https://example.com/?from=b' });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const pid = daemonPid();
  report.shared = treeMemory(pid);
  report.sharedShimMB = Math.round((treeMemory(a.child.pid).totalMB + treeMemory(b.child.pid).totalMB) / 2);
  a.child.stdin.end();
  b.child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  execSync('"' + exe + '" stop', { encoding: 'utf8' });
  await new Promise((resolve) => setTimeout(resolve, 1500));
}
{
  const a = client({ BROWSERD_NO_DAEMON: '1' });
  await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'A2', version: '0' } });
  await a.tool('browser_navigate', { url: 'example.com' });
  const b = client({ BROWSERD_NO_DAEMON: '1' });
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'B2', version: '0' } });
  await b.tool('browser_navigate', { url: 'https://example.com/?from=b' });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const treeA = treeMemory(a.child.pid);
  const treeB = treeMemory(b.child.pid);
  report.independent = { totalMB: treeA.totalMB + treeB.totalMB, procs: treeA.procs + treeB.procs, each: [treeA.totalMB, treeB.totalMB] };
  a.child.stdin.end();
  b.child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
console.log(JSON.stringify(report, null, 1));
setTimeout(() => process.exit(0), 500);
