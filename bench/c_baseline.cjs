// bench/c_baseline.cjs - playwright-core direct chromium baseline: 1/3/5 isolated contexts memory
// usage: node c_baseline.cjs --reps 3 --out <file> [--full]
const path = require('node:path');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const lib = require('./lib.cjs');

const INSTALL = 'C:/Users/zktt/.claude/mcp/playwright-pool-mcp';
const req = createRequire(path.join(INSTALL, 'package.json'));
const { chromium } = req('playwright-core');

const args = process.argv.slice(2);
function argOf(name, dflt) { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; }
const REPS = parseInt(argOf('reps', '3'), 10);
const USE_FULL = args.includes('--full');
const OUT = argOf('out', path.join(__dirname, 'out', 'c-baseline.json'));
const VIEWPORT = { width: 1280, height: 800 };
const URL = argOf('url', 'http://example.com');

function now() { return performance.now(); }
function ms(x) { return Math.round(x * 10) / 10; }

async function rep(i) {
  const launchOpts = { headless: true };
  if (USE_FULL) launchOpts.channel = 'chromium';
  const tL = now();
  const browser = await chromium.launch(launchOpts);
  const launchMs = now() - tL;
  const version = browser.version();

  const samples = [];
  const mem0 = lib.sampleTree(process.pid);
  const exeNames = Array.from(new Set(mem0.procs.map((p) => p.name)));
  samples.push({ contexts: 0, totalWS: mem0.totalWS, totalPriv: mem0.totalPriv, rootWS: mem0.rootWS, rootPriv: mem0.rootPriv, chromeWS: 0, chromePriv: 0, chromeCount: 0, procs: mem0.procs.length });

  for (let n = 1; n <= 5; n++) {
    const tC = now();
    const ctx = await browser.newContext({ viewport: VIEWPORT });
    const ctxMs = now() - tC;
    const tP = now();
    const page = await ctx.newPage();
    const pageMs = now() - tP;
    const tG = now();
    let resp = null;
    let gotoError = null;
    try { resp = await page.goto(URL, { waitUntil: 'load', timeout: 30000 }); } catch (e) { gotoError = e.message.split('\n')[0]; }
    const gotoMs = now() - tG;
    await lib.sleep(400);
    const mem = lib.sampleTree(process.pid);
    const chromeProcs = mem.procs.filter((p) => /chrome/i.test(p.name));
    samples.push({
      contexts: n,
      ctxCreateMs: ms(ctxMs),
      newPageMs: ms(pageMs),
      gotoMs: ms(gotoMs),
      status: resp ? resp.status() : null,
      gotoError: gotoError,
      totalWS: mem.totalWS, totalPriv: mem.totalPriv,
      rootWS: mem.rootWS, rootPriv: mem.rootPriv,
      chromeWS: chromeProcs.reduce((s, p) => s + p.ws, 0),
      chromePriv: chromeProcs.reduce((s, p) => s + p.priv, 0),
      chromeCount: chromeProcs.length,
      procs: mem.procs.map((p) => ({ pid: p.pid, name: p.name, wsMB: lib.mb(p.ws), privMB: lib.mb(p.priv) })),
    });
  }

  const lastPids = samples[samples.length - 1].procs.map((p) => p.pid);
  await browser.close();
  await lib.sleep(700);
  const after = lib.psSampleAll();
  const alive = lastPids.filter((pid) => after.byPid.has(pid));
  const killed = [];
  for (const pid of alive) { try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch (e) { /* gone */ } }
  if (killed.length) await lib.sleep(600);
  const finalSnap = lib.psSampleAll();
  const stillAlive = lastPids.filter((pid) => finalSnap.byPid.has(pid));

  return { rep: i, variant: USE_FULL ? 'full-chromium-headless' : 'default-headless', launchMs: ms(launchMs), version: version, exeNames: exeNames, samples: samples, cleanup: { leftoversKilled: killed, stillAlive: stillAlive } };
}

(async () => {
  const reps = [];
  for (let i = 1; i <= REPS; i++) {
    try {
      const r = await rep(i);
      reps.push(r);
      const m1 = r.samples.find((s) => s.contexts === 1);
      const m5 = r.samples.find((s) => s.contexts === 5);
      console.log('rep ' + i + ' ' + r.variant + ' exe=[' + r.exeNames.join(',') + '] launch=' + r.launchMs + 'ms WS@1=' + lib.mb(m1.totalWS) + ' WS@5=' + lib.mb(m5.totalWS) + ' priv@1=' + lib.mb(m1.totalPriv) + ' priv@5=' + lib.mb(m5.totalPriv) + ' chrome#' + m5.chromeCount);
    } catch (e) {
      console.log('rep ' + i + ' FAILED: ' + (e && e.stack || e));
      reps.push({ rep: i, error: String(e && e.stack || e) });
    }
  }
  const agg = {
    variant: USE_FULL ? 'full-chromium-headless' : 'default-headless',
    viewport: VIEWPORT,
    url: URL,
    reps: reps,
  };
  lib.saveJSON(OUT, agg);
  console.log('saved ' + OUT);
})();
