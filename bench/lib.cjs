// bench/lib.cjs - shared helpers (read-only benchmark harness)
const { execFileSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function pickFreePort(lo, hi) {
  lo = lo || 47000; hi = hi || 57000;
  for (let i = 0; i < 200; i++) {
    const port = lo + Math.floor(Math.random() * (hi - lo));
    const ok = await new Promise((res) => {
      const s = net.createServer();
      s.once('error', () => res(false));
      s.once('listening', () => s.close(() => res(true)));
      s.listen(port, '127.0.0.1');
    });
    if (ok) return port;
  }
  throw new Error('no free port found');
}

const PS_SAMPLE = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$ps = @(Get-Process | Select-Object Id,ProcessName,WorkingSet64,PrivateMemorySize64)',
  '$cim = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name)',
  '[pscustomobject]@{ ps=$ps; cim=$cim } | ConvertTo-Json -Depth 4 -Compress'
].join('; ');

function psSampleAll() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_SAMPLE], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, windowsHide: true,
  });
  const txt = out.replace(/^\uFEFF/, '').trim();
  const data = JSON.parse(txt);
  const ps = Array.isArray(data.ps) ? data.ps : [data.ps];
  const cim = Array.isArray(data.cim) ? data.cim : [data.cim];
  const byPid = new Map();
  for (const p of ps) byPid.set(p.Id, { ws: p.WorkingSet64 || 0, priv: p.PrivateMemorySize64 || 0, name: p.ProcessName || '' });
  return { ps: ps, cim: cim, byPid: byPid };
}

// Walk descendants of rootPid using the Win32_Process parent chain, then join memory.
function sampleTree(rootPid, snapshot) {
  const snap = snapshot || psSampleAll();
  const kids = new Map();
  for (const c of snap.cim) {
    const pp = c.ParentProcessId;
    if (!kids.has(pp)) kids.set(pp, []);
    kids.get(pp).push(c);
  }
  const seen = new Set();
  const queue = [rootPid];
  const procs = [];
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const mem = snap.byPid.get(pid);
    const cimEntry = snap.cim.find((c) => c.ProcessId === pid);
    procs.push({
      pid: pid,
      name: cimEntry ? cimEntry.Name : (mem ? mem.name : 'unknown'),
      ws: mem ? mem.ws : 0,
      priv: mem ? mem.priv : 0,
    });
    for (const k of kids.get(pid) || []) queue.push(k.ProcessId);
  }
  let totalWS = 0, totalPriv = 0;
  for (const p of procs) { totalWS += p.ws; totalPriv += p.priv; }
  const nodeProc = procs.find((p) => p.pid === rootPid) || { ws: 0, priv: 0, name: '?' };
  return { rootPid: rootPid, procs: procs, count: procs.length, totalWS: totalWS, totalPriv: totalPriv, rootWS: nodeProc.ws, rootPriv: nodeProc.priv };
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function stats(nums) {
  const s = nums.slice().sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0],
    median: pct(s, 50),
    p95: pct(s, 95),
    max: s[s.length - 1],
    mean: sum / s.length,
    values: nums,
  };

};

function mb(bytes) { return Math.round((bytes / 1048576) * 10) / 10; }

function saveJSON(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 1), 'utf8');
}

module.exports = { sleep, pickFreePort, psSampleAll, sampleTree, stats, mb, saveJSON };
