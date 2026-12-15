const path = require('node:path');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const lib = require('./lib.cjs');
const INSTALL = 'C:/Users/zktt/.claude/mcp/playwright-pool-mcp';
const req = createRequire(path.join(INSTALL, 'package.json'));
const { chromium } = req('playwright-core');
const OUT = path.join(__dirname, 'out', process.argv[2] || 'c-fast.json');
function mb(b) { return Math.round(b / 1048576 * 10) / 10; }
function now() { return performance.now(); }
(async () => {
  const res = { viewport: { width: 1280, height: 800 }, url: 'https://example.com', samples: [] };
  console.log('step: launch');
  const t0 = now();
  const browser = await chromium.launch({ headless: true });
  res.launchMs = Math.round((now() - t0) * 10) / 10;
  res.version = browser.version();
  const m0 = lib.sampleTree(process.pid);
  res.exe = Array.from(new Set(m0.procs.map((p) => p.name)));
  res.samples.push({ contexts: 0, names: m0.procs.map((p) => p.name), totalWSMB: mb(m0.totalWS), totalPrivMB: mb(m0.totalPriv), rootWSMB: mb(m0.rootWS), chromeWSMB: 0, chromePrivMB: 0, procs: m0.count });
  console.log('step: mem0 ' + mb(m0.totalWS) + 'MB');
  for (let n = 1; n <= 5; n++) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const tg = now();
    let status = null, err = null;
    try { const r = await page.goto('https://example.com', { waitUntil: 'load', timeout: 30000 }); status = r ? r.status() : null; } catch (e) { err = e.message.split('\n')[0]; }
    const gotoMs = Math.round((now() - tg) * 10) / 10;
    await lib.sleep(500);
    const m = lib.sampleTree(process.pid);
    const ch = m.procs.filter((p) => /chrome/i.test(p.name));
    res.samples.push({ contexts: n, gotoMs: gotoMs, status: status, gotoError: err, names: m.procs.map((p) => p.name), totalWSMB: mb(m.totalWS), totalPrivMB: mb(m.totalPriv), rootWSMB: mb(m.rootWS), chromeWSMB: mb(ch.reduce((s, p) => s + p.ws, 0)), chromePrivMB: mb(ch.reduce((s, p) => s + p.priv, 0)), chromeCount: ch.length, procs: m.count });
    console.log('ctx ' + n + ' goto=' + gotoMs + ' status=' + status + ' totalWS=' + mb(m.totalWS) + 'MB priv=' + mb(m.totalPriv) + 'MB chrome#' + ch.length);
  }
  const pids = lib.sampleTree(process.pid).procs.map((p) => p.pid);
  await browser.close();
  await lib.sleep(700);
  const after = lib.psSampleAll();
  const alive = pids.filter((pid) => pid !== process.pid && after.byPid.has(pid));
  for (const pid of alive) { try { process.kill(pid); } catch (e) {} }
  res.cleanup = { killed: alive, stillAlive: [] };
  lib.saveJSON(OUT, res);
  console.log('saved ' + OUT);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exitCode = 2; });
