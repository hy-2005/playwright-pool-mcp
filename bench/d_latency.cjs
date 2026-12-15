// bench/d_latency.cjs - CDP round-trip, page.goto, ariaSnapshot, screenshot, CSS dims on direct chromium
// usage: node d_latency.cjs --out <file>
const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const lib = require('./lib.cjs');

const INSTALL = 'C:/Users/zktt/.claude/mcp/playwright-pool-mcp';
const req = createRequire(path.join(INSTALL, 'package.json'));
const { chromium } = req('playwright-core');

const args = process.argv.slice(2);
function argOf(name, dflt) { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; }
const OUT = argOf('out', path.join(__dirname, 'out', 'd-latency.json'));
const LOG = OUT.replace(/\.json$/, '.log');
const VIEWPORT = { width: 1280, height: 800 };
const URLS = ['http://example.com', 'https://github.com'];

function now() { return performance.now(); }
function ms(x) { return Math.round(x * 10) / 10; }
const result = { viewport: VIEWPORT, urls: URLS, startedAt: new Date().toISOString() };
function log(m) { const line = new Date().toISOString() + ' ' + m; fs.appendFileSync(LOG, line + '\n'); console.log(line); }
function save() { lib.saveJSON(OUT, result); }

async function cdpLatency(ctx, page) {
  const session = await ctx.newCDPSession(page);
  for (let i = 0; i < 5; i++) await session.send('Runtime.evaluate', { expression: '1', returnByValue: true });
  const times = [];
  for (let i = 0; i < 100; i++) {
    const t = now();
    const r = await session.send('Runtime.evaluate', { expression: '1', returnByValue: true });
    times.push(now() - t);
    if (r.result && r.result.value !== 1) throw new Error('CDP evaluate unexpected result');
  }
  await session.detach();
  return lib.stats(times.map(ms));
}

async function textMetrics(page, label, doFullPage) {
  const out = { label: label };
  out.locatorAriaSnapshotType = await (async () => { try { return typeof page.locator('body').ariaSnapshot; } catch (e) { return 'error:' + e.message; } })();
  out.pageAriaSnapshotType = await (async () => { try { return typeof page.ariaSnapshot; } catch (e) { return 'error:' + e.message; } })();
  const snaps = [];
  if (out.locatorAriaSnapshotType === 'function') {
    for (let i = 0; i < 3; i++) {
      const t = now();
      const text = await page.locator('body').ariaSnapshot();
      snaps.push({ ms: ms(now() - t), bytes: Buffer.byteLength(text, 'utf8'), chars: text.length });
    }
  }
  out.ariaSnapshot = snaps;
  const shots = [];
  for (let i = 0; i < 3; i++) {
    const t = now();
    const buf = await page.screenshot({ type: 'png' });
    shots.push({ ms: ms(now() - t), bytes: buf.length });
  }
  out.screenshot = shots;
  if (doFullPage) {
    const tF = now();
    const fullBuf = await page.screenshot({ type: 'png', fullPage: true });
    out.screenshotFullPage = { ms: ms(now() - tF), bytes: fullBuf.length };
  }
  out.css = await page.evaluate(() => {
    const de = document.documentElement;
    return {
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      clientWidth: de.clientWidth, clientHeight: de.clientHeight,
      scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight,
      dpr: window.devicePixelRatio,
      vvWidth: window.visualViewport ? window.visualViewport.width : null,
      vvHeight: window.visualViewport ? window.visualViewport.height : null,
      bodyClientWidth: document.body ? document.body.clientWidth : null,
    };
  });
  out.title = await page.title();
  return out;
}

async function safeGoto(page, url, timeoutMs) {
  const t = now();
  try {
    const resp = await page.goto(url, { waitUntil: 'load', timeout: timeoutMs || 30000 });
    return { ms: ms(now() - t), status: resp ? resp.status() : null };
  } catch (e) {
    return { ms: ms(now() - t), error: e.message.split('\n')[0] };
  }
}

(async () => {
  let browser = null;
  const tStart = now();
  try {
    const tL = now();
    browser = await chromium.launch({ headless: true });
    result.launchMs = ms(now() - tL);
    result.browserVersion = browser.version();
    const memAtStart = lib.sampleTree(process.pid);
    result.exeNames = Array.from(new Set(memAtStart.procs.map((p) => p.name)));
    result.launchExe = memAtStart.procs.map((p) => p.name).join(',');
    log('launch ' + result.launchMs + 'ms exe=' + result.exeNames.join('|'));
    save();

    const ctx = await browser.newContext({ viewport: VIEWPORT });
    const page = await ctx.newPage();
    result.initialGoto = await safeGoto(page, 'http://example.com');
    log('initial goto ' + JSON.stringify(result.initialGoto));
    save();

    result.cdp = await cdpLatency(ctx, page);
    log('cdp median=' + result.cdp.median + ' p95=' + result.cdp.p95 + ' max=' + result.cdp.max + ' mean=' + Math.round(result.cdp.mean * 100) / 100);
    save();

    result.gotoCold = {};
    result.gotoWarm = {};
    result.aria = {};
    for (const url of URLS) {
      const cold = [];
      for (let i = 0; i < 3; i++) {
        const c2 = await browser.newContext({ viewport: VIEWPORT });
        const p2 = await c2.newPage();
        const g = await safeGoto(p2, url);
        cold.push(g);
        await c2.close();
      }
      result.gotoCold[url] = cold;
      log('cold goto ' + url + ' ' + JSON.stringify(cold));
      save();
      const warm = [];
      for (let i = 0; i < 5; i++) {
        await page.goto('about:blank');
        warm.push(await safeGoto(page, url));
      }
      result.gotoWarm[url] = warm;
      log('warm goto ' + url + ' ' + JSON.stringify(warm));
      save();
      await page.goto('about:blank');
      await safeGoto(page, url);
      result.aria[url] = await textMetrics(page, url, url === 'http://example.com');
      log('metrics ' + url + ' ' + JSON.stringify({ aria: result.aria[url].ariaSnapshot, shots: result.aria[url].screenshot, css: result.aria[url].css }));
      save();
    }
    const memAfter = lib.sampleTree(process.pid);
    result.mem = { totalWSMB: lib.mb(memAfter.totalWS), totalPrivMB: lib.mb(memAfter.totalPriv), procs: memAfter.procs.length, exe: Array.from(new Set(memAfter.procs.map((p) => p.name))) };
    result.totalElapsedMs = ms(now() - tStart);
    log('done in ' + result.totalElapsedMs + 'ms');
  } catch (e) {
    result.fatal = String((e && e.stack) || e);
    log('FATAL ' + result.fatal);
  } finally {
    try {
      const before = lib.sampleTree(process.pid);
      const pids = before.procs.map((p) => p.pid);
      if (browser) await browser.close();
      await lib.sleep(700);
      const after = lib.psSampleAll();
      const alive = pids.filter((pid) => after.byPid.has(pid) && pid !== process.pid);
      const killed = [];
      for (const pid of alive) { try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch (e) { /* gone */ } }
      if (killed.length) await lib.sleep(600);
      const fin = lib.psSampleAll();
      result.cleanup = { leftoversKilled: killed, stillAlive: pids.filter((pid) => fin.byPid.has(pid) && pid !== process.pid) };
    } catch (e2) {
      result.cleanup = { error: String(e2) };
    }
    result.finishedAt = new Date().toISOString();
    save();
    console.log('saved ' + OUT);
  }
})();
