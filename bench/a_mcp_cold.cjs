// bench/a_mcp_cold.cjs - cold start of @playwright/mcp (exact wrapper command), instance memory, MCP snapshot latency
// usage: node a_mcp_cold.cjs --mode headed|headless --runs N --out <file>
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const lib = require('./lib.cjs');

const INSTALL = 'C:/Users/zktt/.claude/mcp/playwright-pool-mcp';
const req = createRequire(path.join(INSTALL, 'package.json'));
const { Client } = req('@modelcontextprotocol/sdk/client/index.js');
const { SSEClientTransport } = req('@modelcontextprotocol/sdk/client/sse.js');

const args = process.argv.slice(2);
function argOf(name, dflt) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : dflt;
}
const MODE = argOf('mode', 'headed');
const RUNS = parseInt(argOf('runs', '3'), 10);
const OUT = argOf('out', path.join(__dirname, 'out', 'a-' + MODE + '.json'));

function now() { return performance.now(); }

function probeOnce(port, timeoutMs) {
  return new Promise((resolve) => {
    const started = now();
    const reqq = http.request({ hostname: 'localhost', port: port, path: '/sse', method: 'GET', timeout: timeoutMs || 2000 }, (res) => {
      res.destroy();
      resolve({ ok: true, at: now(), reqMs: now() - started });
    });
    reqq.on('error', () => resolve({ ok: false, at: now() }));
    reqq.on('timeout', () => { reqq.destroy(); resolve({ ok: false, at: now() }); });
    reqq.end();
  });
}

async function ssePoll50(port, t0) {
  let attempts = 0;
  while (true) {
    attempts++;
    const r = await probeOnce(port, 2000);
    if (r.ok) return { ms: r.at - t0, attempts: attempts, reqMs: r.reqMs };
    await lib.sleep(50);
  }
}

// Exact algorithm of playwright-pool-script.js waitForServer(), re-implemented for measurement.
function wrapperWaitForServer(port, t0, timeout) {
  timeout = timeout || 60000;
  return new Promise((resolve, reject) => {
    const start = now();
    let attempts = 0;
    const check = () => {
      attempts++;
      const reqq = http.request({ hostname: 'localhost', port: port, path: '/sse', method: 'GET', timeout: 2000 }, (res) => {
        res.destroy();
        resolve({ ms: now() - t0, attempts: attempts });
      });
      reqq.on('error', () => {
        if (now() - start > timeout) reject(new Error('Timeout waiting on port ' + port));
        else setTimeout(check, 1000);
      });
      reqq.on('timeout', () => { reqq.destroy(); });
      reqq.end();
    };
    setTimeout(check, 5000);
  });
}

function withTimeout(promise, ms, label) {
  return Promise.race([promise, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('timeout: ' + label)), ms); if (t.unref) t.unref(); })]);
}

function killPids(pids) {
  const killed = [];
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch (e) { /* gone */ }
  }
  return killed;
}

async function runOnce(i) {
  const port = await lib.pickFreePort(47000, 57000);
  const cliPath = path.join(INSTALL, 'node_modules', '@playwright', 'mcp', 'cli.js');
  const spawnArgs = [cliPath, '--port', String(port), '--isolated', '--caps', 'vision'];
  if (MODE === 'headless') spawnArgs.push('--headless');

  let stdout = '', stderr = '';
  const t0 = now();
  const t0Wall = Date.now();
  const proc = spawn(process.execPath, spawnArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });
  proc.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 8000) stdout = stdout.slice(-8000); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
  const spawnPid = proc.pid;

  const wrapperP = wrapperWaitForServer(port, t0);
  const fineP = ssePoll50(port, t0);
  const tSseInfo = await withTimeout(fineP, 60000, 'sse');
  const tWrapperInfo = await withTimeout(wrapperP, 65000, 'wrapperWait');

  const tClientStart = now();
  const client = new Client({ name: 'bench-client', version: '1.0.0' });
  const transport = new SSEClientTransport(new URL('http://localhost:' + port + '/sse'), { requestTimeout: 30000 });
  await withTimeout(client.connect(transport), 30000, 'connect');
  const tConnectMs = now() - tClientStart;
  const tClientReady = now() - t0;

  const navStart = now();
  const navRes = await withTimeout(client.callTool({ name: 'browser_navigate', arguments: { url: 'http://example.com' } }), 90000, 'navigate');
  const tNavMs = now() - navStart;
  const tNavAbs = now() - t0;
  const navText = (navRes && navRes.content && navRes.content[0] && navRes.content[0].text) || '';

  // Memory after example.com finished (+ settle).
  await lib.sleep(400);
  const mem = lib.sampleTree(spawnPid);
  const chromeProcs = mem.procs.filter((p) => /chrome/i.test(p.name));
  const browserRoots = chromeProcs.filter((p) => p.pid !== spawnPid);

  // E: end-to-end browser_snapshot latency through a real MCP client.
  const snaps = [];
  for (let k = 0; k < 8; k++) {
    const s = now();
    const r = await withTimeout(client.callTool({ name: 'browser_snapshot', arguments: {} }), 60000, 'snapshot');
    const ms = now() - s;
    const txt = (r && r.content && r.content[0] && r.content[0].text) || '';
    snaps.push({ ms: Math.round(ms * 10) / 10, bytes: Buffer.byteLength(txt, 'utf8'), isError: !!r.isError });
  }

  // Cleanup: close MCP client, then terminate the node process by recorded pid, then verify.
  try { await withTimeout(client.close(), 8000, 'clientClose'); } catch (e) { /* ignore */ }
  const memPids = mem.procs.map((p) => p.pid);
  try { proc.kill(); } catch (e) { /* ignore */ }
  await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.once('exit', r); setTimeout(r, 8000); });
  await lib.sleep(600);
  const snapAfter = lib.psSampleAll();
  const alive = memPids.filter((pid) => snapAfter.byPid.has(pid));
  const leftoversKilled = killPids(alive);
  if (leftoversKilled.length) await lib.sleep(800);
  const snapFinal = lib.psSampleAll();
  const stillAlive = memPids.filter((pid) => snapFinal.byPid.has(pid));

  return {
    run: i,
    mode: MODE,
    port: port,
    spawnPid: spawnPid,
    t0Wall: t0Wall,
    sseReadyMs: Math.round(tSseInfo.ms * 10) / 10,
    ssePollAttempts: tSseInfo.attempts,
    wrapperWaitMs: Math.round(tWrapperInfo.ms * 10) / 10,
    wrapperOverheadMs: Math.round((tWrapperInfo.ms - tSseInfo.ms) * 10) / 10,
    wrapperFirstCheckMs: 5000,
    connectMs: Math.round(tConnectMs * 10) / 10,
    clientReadyMs: Math.round(tClientReady * 10) / 10,
    navigateMs: Math.round(tNavMs * 10) / 10,
    navigateAbsMs: Math.round(tNavAbs * 10) / 10,
    navigateIsError: !!navRes.isError,
    navigateTextLen: Buffer.byteLength(navText, 'utf8'),
    mem: {
      totalWS: mem.totalWS, totalPriv: mem.totalPriv, count: mem.count,
      rootWS: mem.rootWS, rootPriv: mem.rootPriv,
      chromeCount: chromeProcs.length,
      chromeWS: chromeProcs.reduce((s, p) => s + p.ws, 0),
      chromePriv: chromeProcs.reduce((s, p) => s + p.priv, 0),
      procs: mem.procs.map((p) => ({ pid: p.pid, name: p.name, wsMB: lib.mb(p.ws), privMB: lib.mb(p.priv) })),
    },
    snapshots: snaps,
    cleanup: { exitCode: proc.exitCode, leftoversFound: alive.length, leftoversKilled: leftoversKilled, stillAlive: stillAlive },
    stderrTail: stderr.slice(-1500),
    stdoutTail: stdout.slice(-800),
  };
}

(async () => {
  const runs = [];
  for (let i = 1; i <= RUNS; i++) {
    try {
      const r = await runOnce(i);
      runs.push(r);
      console.log('run ' + i + ' OK port=' + r.port + ' sse=' + r.sseReadyMs + ' wrapper=' + r.wrapperWaitMs + ' nav=' + r.navigateMs + ' memWS=' + lib.mb(r.mem.totalWS) + 'MB');
    } catch (e) {
      console.log('run ' + i + ' FAILED: ' + e.message);
      runs.push({ run: i, error: String(e && e.stack || e) });
      await lib.sleep(500);
    }
  }
  const ok = runs.filter((r) => !r.error);
  const agg = {
    mode: MODE, runs: runs,
    summary: {
      okRuns: ok.length,
      sseReadyMs: lib.stats(ok.map((r) => r.sseReadyMs)),
      wrapperWaitMs: lib.stats(ok.map((r) => r.wrapperWaitMs)),
      wrapperOverheadMs: lib.stats(ok.map((r) => r.wrapperOverheadMs)),
      connectMs: lib.stats(ok.map((r) => r.connectMs)),
      navigateMs: lib.stats(ok.map((r) => r.navigateMs)),
      navigateAbsMs: lib.stats(ok.map((r) => r.navigateAbsMs)),
      totalWSMB: lib.stats(ok.map((r) => lib.mb(r.mem.totalWS))),
      totalPrivMB: lib.stats(ok.map((r) => lib.mb(r.mem.totalPriv))),
      nodeWSMB: lib.stats(ok.map((r) => lib.mb(r.mem.rootWS))),
      chromeWSMB: lib.stats(ok.map((r) => lib.mb(r.mem.chromeWS))),
      chromeCount: ok.map((r) => r.mem.chromeCount),
      snapshotMs: lib.stats(ok.flatMap((r) => r.snapshots.map((s) => s.ms))),
      snapshotBytes: lib.stats(ok.flatMap((r) => r.snapshots.map((s) => s.bytes))),
    },
  };
  lib.saveJSON(OUT, agg);
  console.log('saved ' + OUT);
})();
