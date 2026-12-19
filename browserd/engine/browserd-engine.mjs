#!/usr/bin/env node
// browserd-engine: one Chrome, one BrowserContext per lease, NDJSON over stdio.
// Protocol: {id, op, lease, args} -> {id, ok, data} | {id, ok:false, error:{code,message}}

import { createRequire } from 'module';
import path from 'path';
import readline from 'readline';

const require = createRequire(import.meta.url);

function log(...parts) {
  const line = parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
  process.stderr.write('[engine] ' + line + '\n');
}

function loadPlaywright() {
  const tried = [];
  const dirs = [];
  if (process.env.BROWSERD_PLAYWRIGHT) dirs.push(process.env.BROWSERD_PLAYWRIGHT);
  const extra = process.env.BROWSERD_PLAYWRIGHT_PATHS || '';
  for (const part of extra.split(path.delimiter)) {
    if (part) dirs.push(part);
  }
  for (const dir of dirs) {
    tried.push(dir);
    try {
      const resolved = require.resolve('playwright-core', {
        paths: [dir, path.join(dir, 'node_modules')],
      });
      return { mod: require(resolved), source: resolved };
    } catch (error) {
      // try the directory itself as a package path
    }
    try {
      return { mod: require(dir), source: dir };
    } catch (error) {
      // next candidate
    }
  }
  try {
    const resolved = require.resolve('playwright-core');
    return { mod: require(resolved), source: resolved };
  } catch (error) {
    // fall through
  }
  throw new Error(
    'playwright-core not found. Set BROWSERD_PLAYWRIGHT to the playwright-core package directory. tried=' +
      tried.join(' | ')
  );
}

const playwright = loadPlaywright();
const chromium = playwright.mod.chromium;
log('loaded playwright-core from ' + playwright.source);

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const headless = process.env.BROWSERD_HEADLESS !== '0';
const channel = process.env.BROWSERD_CHANNEL || undefined;

const leases = new Map();
const queues = new Map();
const pendingOps = new Map();
let browser = null;
let browserInfo = null;
let launching = null;
let shuttingDown = false;
let lastBrowserUse = Date.now();

function now() {
  return Date.now();
}

function serial(lease, fn) {
  const previous = queues.get(lease) || Promise.resolve();
  const run = previous.then(fn, fn);
  queues.set(
    lease,
    run.then(
      () => {},
      () => {}
    )
  );
  return run;
}

async function launchBrowser() {
  const started = now();
  browser = await chromium.launch({
    headless,
    channel,
    timeout: 30000,
    args: [
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--mute-audio',
    ].concat(
      (process.env.BROWSERD_CHROME_ARGS || '')
        .split(' ')
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  });
  browserInfo = {
    version: browser.version(),
    launchMs: now() - started,
    headless,
    channel: channel || 'chromium',
  };
  browser.on('disconnected', () => {
    log('browser disconnected');
    for (const [name, lease] of [...leases]) {
      if (lease.hibernated) continue; // hibernated leases keep their saved state and can wake later
      lease.alive = false;
      leases.delete(name);
    }
    browser = null;
    browserInfo = null;
  });
  log('browser launched ' + JSON.stringify(browserInfo));
  return browser;
}

async function ensureBrowser() {
  if (browser) return browser;
  if (!launching) {
    launching = launchBrowser().finally(() => {
      launching = null;
    });
  }
  return launching;
}

function pushRing(ring, entry, limit) {
  ring.push(entry);
  const max = limit || 300;
  if (ring.length > max) ring.splice(0, ring.length - max);
}

function findNetworkEntry(lease, url) {
  for (let index = lease.network.length - 1; index >= 0; index -= 1) {
    const entry = lease.network[index];
    if (entry.url === url && entry.ms === undefined) return entry;
  }
  return null;
}

function attachPage(lease, page) {
  page.on('dialog', (dialog) => {
    lease.dialog = {
      type: dialog.type(),
      message: dialog.message(),
      defaultValue: dialog.defaultValue(),
    };
    lease.dialogHandle = dialog;
    log('dialog opened ' + lease.name + ' ' + dialog.type() + ' ' + dialog.message());
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') lease.consoleErrors += 1;
    pushRing(lease.console, {
      type: msg.type(),
      text: msg.text(),
      location: msg.location(),
    });
  });
  page.on('pageerror', (error) => {
    pushRing(lease.pageErrors, { message: String((error && error.message) || error) });
  });
  page.on('download', (download) => {
    pushRing(lease.downloads, {
      url: download.url(),
      filename: download.suggestedFilename(),
      at: now(),
    });
  });
  page.on('request', (request) => {
    lease.requests.add(request);
    lease.lastActivity = now();
    pushRing(lease.network, {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
      startedAt: now(),
    });
  });
  page.on('response', (response) => {
    const entry = findNetworkEntry(lease, response.url());
    if (entry) {
      entry.status = response.status();
      entry.ms = now() - entry.startedAt;
    }
  });
  page.on('requestfinished', (request) => {
    lease.requests.delete(request);
    lease.lastActivity = now();
    const entry = findNetworkEntry(lease, request.url());
    if (entry) entry.ms = now() - entry.startedAt;
  });
  page.on('requestfailed', (request) => {
    lease.requests.delete(request);
    lease.lastActivity = now();
    const entry = findNetworkEntry(lease, request.url());
    if (entry) {
      entry.failure = request.failure() ? request.failure().errorText : 'failed';
      entry.ms = now() - entry.startedAt;
    }
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      lease.snapshotCostMs = null;
      lease.consoleErrors = 0;
    }
  });
  page.on('crash', () => {
    lease.crashed = true;
    log('page crashed ' + lease.name);
  });
}

async function ensureLease(name, options) {
  const existing = leases.get(name);
  if (existing && existing.hibernated) {
    return wakeLease(existing);
  }
  if (existing && existing.alive) {
    if (existing.frozen) await unfreezeLease(existing);
    existing.lastActivity = now();
    return existing;
  }
  const activeBrowser = await ensureBrowser();
  const viewport = (options && options.viewport) || DEFAULT_VIEWPORT;
  const context = await activeBrowser.newContext({ viewport, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const lease = {
    name,
    ctx: context,
    page,
    viewport,
    alive: true,
    openedAt: now(),
    snapshotCostMs: null,
    consoleErrors: 0,
    requests: new Set(),
    console: [],
    network: [],
    pageErrors: [],
    downloads: [],
    lastActivity: now(),
    busy: 0,
    frozen: false,
    hibernated: false,
    state: null,
    cdp: null,
    dialog: null,
    dialogHandle: null,
    crashed: false,
  };
  attachPage(lease, page);
  await installObservers(context, page);
  leases.set(name, lease);
  log('lease opened ' + name + ' ' + JSON.stringify(viewport));
  return lease;
}

const FREEZE_AFTER_MS = Number(process.env.BROWSERD_IDLE_FREEZE_MS || 300000);
const HIBERNATE_AFTER_MS = Number(process.env.BROWSERD_IDLE_HIBERNATE_MS || 1800000);
const LIFECYCLE_TICK_MS = Number(process.env.BROWSERD_LIFECYCLE_TICK_MS || 15000);
const BROWSER_IDLE_MS = Number(process.env.BROWSERD_BROWSER_IDLE_MS || 600000);

async function closeIdleBrowser() {
  if (!browser || launching) return false;
  const live = [...leases.values()].some((lease) => lease.alive && !lease.hibernated);
  if (live || now() - lastBrowserUse < BROWSER_IDLE_MS) return false;
  log('browser idle, closing to release memory');
  const current = browser;
  browser = null;
  browserInfo = null;
  try {
    await current.close();
  } catch (error) {
    log('idle browser close failed: ' + String((error && error.message) || error));
  }
  return true;
}

async function freezeLease(lease) {
  if (lease.frozen || lease.hibernated || !lease.page) return false;
  try {
    if (!lease.cdp) lease.cdp = await lease.ctx.newCDPSession(lease.page);
    await lease.cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    lease.frozen = true;
    log('lease frozen ' + lease.name);
    return true;
  } catch (error) {
    log('freeze failed ' + lease.name + ': ' + String((error && error.message) || error));
    return false;
  }
}

async function unfreezeLease(lease) {
  if (!lease.frozen) return;
  try {
    if (!lease.cdp) lease.cdp = await lease.ctx.newCDPSession(lease.page);
    await lease.cdp.send('Page.setWebLifecycleState', { state: 'active' });
  } catch (error) {
    log('unfreeze failed ' + lease.name + ': ' + String((error && error.message) || error));
  }
  lease.frozen = false;
}

async function hibernateLease(lease) {
  if (lease.hibernated || !lease.page) return false;
  const url = lease.page.url();
  let storage = null;
  try {
    storage = await lease.ctx.storageState();
  } catch (error) {
    log('storageState failed ' + lease.name + ': ' + String((error && error.message) || error));
  }
  try {
    await lease.ctx.close();
  } catch (error) {
    log('hibernate close failed ' + lease.name + ': ' + String((error && error.message) || error));
  }
  lease.state = { url, storage };
  lease.hibernated = true;
  lease.frozen = false;
  lease.cdp = null;
  lease.ctx = null;
  lease.page = null;
  lease.requests.clear();
  log('lease hibernated ' + lease.name + ' ' + url);
  return true;
}

async function wakeLease(lease) {
  const activeBrowser = await ensureBrowser();
  const state = lease.state || {};
  const options = { viewport: lease.viewport || DEFAULT_VIEWPORT, ignoreHTTPSErrors: true };
  if (state.storage && state.storage.cookies && state.storage.origins) options.storageState = state.storage;
  const context = await activeBrowser.newContext(options);
  const page = await context.newPage();
  lease.ctx = context;
  lease.page = page;
  lease.hibernated = false;
  lease.alive = true;
  lease.frozen = false;
  lease.cdp = null;
  lease.console = [];
  lease.network = [];
  lease.pageErrors = [];
  lease.requests = new Set();
  lease.lastActivity = now();
  attachPage(lease, page);
  await installObservers(context, page);
  if (state.url && state.url !== 'about:blank') {
    await page.goto(state.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }
  log('lease woken ' + lease.name + ' ' + (state.url || ''));
  return lease;
}

setInterval(() => {
  for (const lease of leases.values()) {
    if (!lease.alive || lease.hibernated) continue;
    if ((pendingOps.get(lease.name) || 0) > 0) continue;
    const idle = now() - lease.lastActivity;
    if (idle >= HIBERNATE_AFTER_MS) {
      hibernateLease(lease).catch(() => {});
    } else if (idle >= FREEZE_AFTER_MS && !lease.frozen) {
      freezeLease(lease).catch(() => {});
    }
  }
  if (browser && !launching) {
    closeIdleBrowser().catch(() => {});
  }
}, LIFECYCLE_TICK_MS).unref();


const OBSERVER_SCRIPT = () => {
  if (typeof window.__browserdDirty === 'number') return;
  window.__browserdDirty = 0;
  try {
    const observer = new MutationObserver(() => {
      window.__browserdDirty += 1;
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch (error) {
    window.__browserdDirty = -1;
  }
};

async function installObservers(context, page) {
  try {
    await context.addInitScript(OBSERVER_SCRIPT);
  } catch (error) {
    log('addInitScript failed: ' + String((error && error.message) || error));
  }
  try {
    await page.evaluate(OBSERVER_SCRIPT);
  } catch (error) {
    // about:blank may not be ready yet; the init script covers navigations
  }
}

async function pageSnapshotState(lease) {
  try {
    const state = await lease.page.evaluate(() => ({
      dirty: typeof window.__browserdDirty === 'number' ? window.__browserdDirty : -1,
      href: location.href,
      frames: document.querySelectorAll('iframe').length,
      ready: document.readyState,
    }));
    return state;
  } catch (error) {
    return { dirty: -1, href: '' };
  }
}

function gate(lease) {
  if (lease.dialog) {
    throw new Error(
      'a javascript ' + lease.dialog.type + ' dialog is open: call browser_modal first'
    );
  }
}

function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return raw;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:|$|\/)/.test(raw)) return 'http://' + raw;
  return 'https://' + raw;
}

function resolveLocator(lease, target) {
  const value = String(target);
  if (/^(f\d+)?e\d+$/.test(value)) return lease.page.locator('aria-ref=' + value);
  return lease.page.locator(value);
}

async function settle(lease, budgetMs) {
  const deadline = now() + (budgetMs || 400);
  while (now() < deadline) {
    if (lease.dialog !== null) return false;
    if (now() - lease.lastActivity >= 120) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

async function pageState(lease) {
  const pages = lease.ctx.pages();
  let active = pages.indexOf(lease.page);
  if (active < 0) {
    active = 0;
    if (pages[0]) lease.page = pages[0];
  }
  const tabs = pages.map((page, index) => ({ index, url: page.url() }));
  const info = await withTimeout(
    lease.page.evaluate(() => ({
      title: document.title,
      sx: window.scrollX,
      sy: window.scrollY,
      ready: document.readyState,
    })),
    lease.dialog ? 250 : 1000,
    null
  );
  const title = info && info.title ? info.title : '';
  const scroll = info ? [info.sx, info.sy] : [0, 0];
  const viewport = lease.page.viewportSize() || DEFAULT_VIEWPORT;
  const ready = info && info.ready ? info.ready : 'unknown';
  return {
    page: {
      url: lease.page.url(),
      title,
      tabs,
      active,
      viewport,
      scroll,
      dialog: lease.dialog,
      consoleErrors: lease.consoleErrors,
      inflight: lease.requests.size,
      ready,
      loading: ready !== 'complete' || lease.requests.size > 0,
    },
  };
}

function indentOf(line) {
  let index = 0;
  while (index < line.length && line.charAt(index) === ' ') index += 1;
  return index;
}

const BOX_PATTERN = / \[box=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]/;

function parseBox(line) {
  const match = line.match(BOX_PATTERN);
  if (!match) return null;
  return { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) };
}

function stripBox(line) {
  return line.replace(BOX_PATTERN, '');
}

// Upside-only styling hints from Playwright's ai snapshot: they carry no semantic
// information for an agent and cost ~13% of a compact snapshot's bytes.
function cleanYaml(text) {
  return text.replace(/ \[box=[^\]]+\]/g, '').replace(/ \[cursor=pointer\]/g, '');
}

function compactSnapshot(yaml, maxLines, viewport) {
  const lines = yaml.split('\n');
  const keep = new Array(lines.length).fill(false);
  const margin = viewport ? 240 : 0;
  let hiddenRefs = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.indexOf('[ref=') < 0) continue;
    if (viewport) {
      const box = parseBox(line);
      if (box) {
        const visible =
          box.x + box.width >= -margin &&
          box.y + box.height >= -margin &&
          box.x <= viewport.width + margin &&
          box.y <= viewport.height + margin;
        if (!visible) {
          hiddenRefs += 1;
          continue;
        }
      }
    }
    keep[index] = true;
    let indent = indentOf(line);
    for (let parent = index - 1; parent >= 0 && indent > 0; parent -= 1) {
      if (lines[parent].trim().length === 0) continue;
      const parentIndent = indentOf(lines[parent]);
      if (parentIndent < indent) {
        keep[parent] = true;
        indent = parentIndent;
      }
    }
  }
  const limit = maxLines && maxLines > 0 ? Number(maxLines) : 120;
  const out = [];
  let skipped = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (!keep[index]) continue;
    out.push(stripBox(lines[index]));
    if (out.length >= limit) {
      skipped = lines.length - index - 1;
      break;
    }
  }
  if (out.length === 0) {
    return { text: lines.slice(0, limit).map(stripBox).join('\n'), hiddenRefs };
  }
  if (skipped > 0) out.push('... ' + skipped + ' more lines (mode=page or mode=full)');
  if (hiddenRefs > 0) out.push('... ' + hiddenRefs + ' interactive nodes outside the viewport (scroll, or mode=page)');
  return { text: out.join('\n'), hiddenRefs };
}

function diffLines(previous, next, context) {
  if (previous === undefined || previous === null) return null;
  const a = previous.split('\n');
  const b = next.split('\n');
  if (a.length > 900 || b.length > 900) return null;
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[row + j] =
        a[i] === b[j]
          ? dp[nextRow + j + 1] + 1
          : Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ kind: '-', line: a[i] });
      i += 1;
    } else {
      ops.push({ kind: '+', line: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: '-', line: a[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: '+', line: b[j] });
    j += 1;
  }
  const keep = new Array(ops.length).fill(false);
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind === ' ') continue;
    const from = Math.max(0, index - context);
    const to = Math.min(ops.length - 1, index + context);
    for (let k = from; k <= to; k += 1) keep[k] = true;
  }
  const out = [];
  let gapPending = false;
  for (let index = 0; index < ops.length; index += 1) {
    if (!keep[index]) {
      gapPending = out.length > 0;
      continue;
    }
    if (gapPending) {
      out.push('...');
      gapPending = false;
    }
    const op = ops[index];
    out.push(op.kind === ' ' ? '  ' + op.line : op.kind + ' ' + op.line);
  }
  return out.join('\n');
}

async function takeSnapshot(lease, options) {
  const opts = options || {};
  const requestedMode = opts.mode || 'compact';
  const sameView =
    requestedMode === 'diff' ||
    lease.lastSnapshotMode === undefined ||
    lease.lastSnapshotMode === requestedMode;
  if (opts.skipIfUnchanged && lease.lastSnapshotAt !== undefined && sameView) {
    const state = await pageSnapshotState(lease);
    if (
      state.dirty >= 0 &&
      state.dirty === lease.lastDirty &&
      state.href === lease.lastHref &&
      state.frames === 0 &&
      state.ready === 'complete'
    ) {
      return { yaml: '', bytes: 0, lines: 0, refs: lease.lastRefs || 0, ms: 0, mode: opts.mode || 'compact', unchanged: true, fast: true };
    }
  }
  const started = now();
  const compactMode = opts.mode !== 'full';
  const yaml = await lease.page.ariaSnapshot({
    mode: 'ai',
    boxes: compactMode,
    timeout: 8000,
  });
  const ms = now() - started;
  lease.snapshotCostMs = ms;
  const refs = (yaml.match(/\[ref=/g) || []).length;
  const previous = lease.lastSnapshotYaml;
  const previousPlain = previous === undefined ? undefined : cleanYaml(previous);
  const yamlPlain = cleanYaml(yaml);
  lease.lastSnapshotYaml = yaml;
  const state = await pageSnapshotState(lease);
  lease.lastDirty = state.dirty;
  lease.lastHref = state.href;
  lease.lastRefs = refs;
  lease.lastSnapshotAt = now();
  const mode = opts.mode === 'full' ? 'full' : opts.mode === 'diff' ? 'diff' : opts.mode === 'page' ? 'page' : 'compact';
  if (mode === 'full') {
    lease.lastSnapshotMode = mode;
    return { yaml: yamlPlain, bytes: yamlPlain.length, lines: yamlPlain.split('\n').length, refs, ms, mode };
  }
  const viewport = mode === 'compact' ? lease.page.viewportSize() || DEFAULT_VIEWPORT : null;
  const unchanged = previousPlain === yamlPlain;
  if (mode === 'diff') {
    if (unchanged) {
      lease.lastSnapshotMode = 'diff';
      return { yaml: '', bytes: 0, lines: 0, refs, ms, mode, unchanged: true };
    }
    const diff = diffLines(previousPlain, yamlPlain, 2);
    if (diff === null) {
      const compacted = compactSnapshot(yamlPlain, opts.maxLines, viewport);
      lease.lastSnapshotMode = 'compact';
      return {
        yaml: compacted.text,
        bytes: compacted.text.length,
        lines: compacted.text.split('\n').length,
        refs,
        hiddenRefs: compacted.hiddenRefs,
        ms,
        mode: 'compact',
      };
    }
    lease.lastSnapshotMode = 'diff';
    return { yaml: diff, bytes: diff.length, lines: diff.split('\n').length, refs, ms, mode, changed: true };
  }
  // "unchanged" only makes sense against the same view: a page-mode request
  // after a compact snapshot must still return the full interactive list.
  if (unchanged && opts.allowUnchanged && lease.lastSnapshotMode === mode) {
    return { yaml: '', bytes: 0, lines: 0, refs, ms, mode, unchanged: true };
  }
  const pageLimit = mode === 'page' ? 600 : opts.maxLines;
  const compacted = compactSnapshot(yamlPlain, pageLimit, viewport);
  lease.lastSnapshotMode = mode;
  return {
    yaml: compacted.text,
    bytes: compacted.text.length,
    lines: compacted.text.split('\n').length,
    refs,
    hiddenRefs: compacted.hiddenRefs,
    ms,
    mode,
  };
}

async function querySnapshot(lease, query, maxLines) {
  const started = now();
  const raw = await lease.page.ariaSnapshot({ mode: 'ai', timeout: 8000 });
  const ms = now() - started;
  lease.snapshotCostMs = ms;
  const yaml = cleanYaml(raw);
  const lines = yaml.split('\n');
  const label = String(query);
  const literal = label.match(/^\/(.*)\/([a-z]*)$/);
  let test;
  if (literal) {
    const re = new RegExp(literal[1], literal[2]);
    test = (line) => re.test(line);
  } else {
    const needle = label.toLowerCase();
    test = (line) => line.toLowerCase().indexOf(needle) >= 0;
  }
  const ranges = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!test(lines[index])) continue;
    const from = Math.max(0, index - 2);
    const to = Math.min(lines.length - 1, index + 2);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to) last.to = to;
    else ranges.push({ from, to });
    if (ranges.length >= 12) break;
  }
  const limit = maxLines && maxLines > 0 ? Number(maxLines) : 120;
  const out = [];
  for (const range of ranges) {
    out.push('---');
    for (let index = range.from; index <= range.to && out.length < limit; index += 1) {
      out.push(lines[index]);
    }
  }
  const text = out.length > 0 ? out.join('\n') : 'no match for ' + label;
  return {
    yaml: text,
    bytes: text.length,
    lines: text.split('\n').length,
    refs: (yaml.match(/\[ref=/g) || []).length,
    ms,
    mode: 'query',
  };
}

const ops = {};

ops.hello = async () => ({
  engine: 'browserd-engine/0.1.0',
  node: process.version,
  resolved: playwright.source,
  browser: browserInfo,
});

ops['lease.open'] = async (name, args) => {
  const lease = await ensureLease(name, args);
  const data = await pageState(lease);
  data.snapshot = await takeSnapshot(lease, { mode: 'compact' });
  return data;
};

ops['lease.close'] = async (name) => {
  const lease = leases.get(name);
  if (!lease) return { closed: false, leases: leases.size };
  try {
    await lease.ctx.close();
  } catch (error) {
    log('lease close failed ' + String((error && error.message) || error));
  }
  lease.alive = false;
  leases.delete(name);
  return { closed: true, leases: leases.size };
};

ops.shutdown = async () => {
  log('shutdown requested');
  try {
    if (browser) await browser.close();
  } catch (error) {
    log('shutdown close failed: ' + String((error && error.message) || error));
  }
  setTimeout(() => process.exit(0), 20);
  return { shuttingDown: true };
};

ops['lease.freeze'] = async (name) => {
  const lease = await ensureLease(name);
  const frozen = await freezeLease(lease);
  const data = await pageState(lease);
  data.lifecycle = frozen ? 'frozen' : 'unchanged';
  return data;
};

ops['lease.hibernate'] = async (name) => {
  const lease = await ensureLease(name);
  const hibernated = await hibernateLease(lease);
  return { hibernated, leases: leases.size, state: lease.state ? { url: lease.state.url } : null };
};

ops['lease.wake'] = async (name) => {
  const existing = leases.get(name);
  if (!existing) throw new Error('unknown lease: ' + name);
  await ensureLease(name);
  const data = await pageState(leases.get(name));
  return data;
};

ops['lease.reset'] = async (name) => {
  const existing = leases.get(name);
  if (existing && existing.ctx) {
    try {
      await existing.ctx.close();
    } catch (error) {
      log('reset close failed: ' + String((error && error.message) || error));
    }
  }
  leases.delete(name);
  const lease = await ensureLease(name);
  const data = await pageState(lease);
  return data;
};

ops['lease.list'] = async () => {
  const out = [];
  for (const lease of leases.values()) {
    out.push({
      name: lease.name,
      url: lease.page ? lease.page.url() : (lease.state && lease.state.url) || '',
      pages: lease.ctx ? lease.ctx.pages().length : 0,
      alive: lease.alive,
      state: lease.hibernated ? 'hibernated' : lease.frozen ? 'frozen' : 'active',
    });
  }
  return { leases: out };
};

ops.status = async () => {
  const out = [];
  for (const lease of leases.values()) {
    const title = lease.page ? await withTimeout(lease.page.title(), 1200, '') : '';
    out.push({
      name: lease.name,
      url: lease.page ? lease.page.url() : (lease.state && lease.state.url) || '',
      title,
      pages: lease.ctx ? lease.ctx.pages().length : 0,
      openedMs: now() - lease.openedAt,
      snapshotCostMs: lease.snapshotCostMs,
      consoleErrors: lease.consoleErrors,
      inflight: lease.requests.size,
      dialog: lease.dialog,
      state: lease.hibernated ? 'hibernated' : lease.frozen ? 'frozen' : 'active',
      console: lease.console.length,
      network: lease.network.length,
    });
  }
  return { browser: browserInfo, leases: out, node: process.version, pid: process.pid };
};

ops.navigate = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  const action = args.action || 'goto';
  const timeout = args.timeout_ms || 45000;
  let gotoMs = 0;
  let loadMs = 0;
  if (action === 'back') {
    await lease.page.goBack({ waitUntil: 'commit', timeout });
  } else if (action === 'forward') {
    await lease.page.goForward({ waitUntil: 'commit', timeout });
  } else if (action === 'reload') {
    await lease.page.reload({ waitUntil: 'commit', timeout });
  } else {
    await lease.page.goto(normalizeUrl(args.url), {
      waitUntil: 'domcontentloaded',
      timeout,
    });
  }
  gotoMs = now() - started;
  const loadStarted = now();
  const waitMode = args.wait || 'auto';
  if (waitMode !== 'none') {
    const loadBudget = waitMode === 'load' ? 10000 : 1200;
    await lease.page.waitForLoadState('load', { timeout: loadBudget }).catch(() => {});
  }
  loadMs = now() - loadStarted;
  lease.consoleErrors = 0;
  lease.dialog = null;
  lease.dialogHandle = null;
  const data = await pageState(lease);
  data.ms = now() - started;
  const snapshotMode = args.snapshot || 'compact';
  data.timings = { goto: gotoMs, load: loadMs, total: now() - started };
  if (snapshotMode !== 'none') {
    data.snapshot = await takeSnapshot(lease, {
      mode: snapshotMode === 'full' ? 'full' : 'compact',
      maxLines: args.max_lines,
    });
  }
  return data;
};

ops.snapshot = async (name, args) => {
  const lease = await ensureLease(name);
  const data = await pageState(lease);
  if (args.query) {
    data.snapshot = await querySnapshot(lease, args.query, args.max_lines);
  } else if (args.mode === 'diff') {
    data.snapshot = await takeSnapshot(lease, { mode: 'diff' });
  } else {
    const mode = args.mode === 'full' ? 'full' : args.mode === 'page' ? 'page' : 'compact';
    data.snapshot = await takeSnapshot(lease, {
      mode,
      maxLines: args.max_lines,
      allowUnchanged: mode !== 'full',
      skipIfUnchanged: mode !== 'full',
    });
  }
  return data;
};

async function maybeSnapshot(lease, requested) {
  const mode = requested || 'auto';
  if (mode === 'none') return null;
  if (mode === 'compact' || mode === 'page' || mode === 'full') {
    return takeSnapshot(lease, {
      mode,
      allowUnchanged: mode !== 'full',
      skipIfUnchanged: mode !== 'full',
    });
  }
  if (mode === 'diff') return takeSnapshot(lease, { mode: 'diff', skipIfUnchanged: true });
  const cost = lease.snapshotCostMs;
  if (cost !== null && cost > 250) return null;
  return takeSnapshot(lease, { mode: 'diff', skipIfUnchanged: true });
}

ops.click = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  const action = args.action || 'click';
  const locator = resolveLocator(lease, args.target);
  const options = { timeout: args.timeout_ms || 8000 };
  if (args.button) options.button = args.button;
  if (args.click_count) options.clickCount = Number(args.click_count);
  if (Array.isArray(args.modifiers) && args.modifiers.length > 0) options.modifiers = args.modifiers;
  try {
    await locator.waitFor({ state: 'visible', timeout: args.wait_visible_ms || 2000 });
  } catch (error) {
    const count = await locator.count().catch(() => -1);
    throw new Error(
      'element is not visible (target=' +
        String(args.target) +
        ', matches=' +
        count +
        '). It may be hidden, inside a collapsed menu, or not rendered yet; try browser_snapshot to get a fresh ref.'
    );
  }
  if (action === 'hover') await locator.hover(options);
  else if (action === 'dblclick') await locator.dblclick(options);
  else if (action === 'right') await locator.click({ ...options, button: 'right' });
  else await locator.click(options);
  await settle(lease, 250);
  const data = await pageState(lease);
  data.ms = now() - started;
  data.target = { target: String(args.target), action };
  const snapshot = await maybeSnapshot(lease, args.snapshot);
  if (snapshot) data.snapshot = snapshot;
  return data;
};

ops.fill = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  const fields = Array.isArray(args.fields) ? args.fields : [];
  if (fields.length === 0) throw new Error('fields is required');
  const applied = [];
  for (const field of fields) {
    if (!field || field.target === undefined) throw new Error('each field needs a target');
    const locator = resolveLocator(lease, field.target);
    const type = field.type || 'textbox';
    const value = field.value === undefined || field.value === null ? '' : field.value;
    if (type === 'checkbox' || type === 'radio') {
      await locator.setChecked(String(value) === 'true', { timeout: 8000 });
    } else if (type === 'combobox') {
      await locator.selectOption({ label: String(value) }, { timeout: 8000 });
    } else {
      await locator.fill(String(value), { timeout: 8000 });
    }
    applied.push({ target: String(field.target), type });
  }
  if (args.submit) await lease.page.keyboard.press('Enter');
  await settle(lease, 400);
  const data = await pageState(lease);
  data.ms = now() - started;
  data.filled = applied;
  const snapshot = await maybeSnapshot(lease, args.snapshot);
  if (snapshot) data.snapshot = snapshot;
  return data;
};

ops.keyboard = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  if ((args.action || 'press') === 'type') {
    await lease.page.keyboard.type(String(args.text || ''));
  } else {
    await lease.page.keyboard.press(String(args.key || ''));
  }
  const data = await pageState(lease);
  data.ms = now() - started;
  return data;
};

ops.evaluate = async (name, args) => {
  const lease = await ensureLease(name);
  const started = now();
  let result;
  const expression = String(args.expression || '');
  const looksLikeFunction = /^\s*(async\s+)?(function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(expression);
  if (args.target) {
    const body = looksLikeFunction ? expression : '(element) => (' + expression + ')';
    result = await resolveLocator(lease, args.target).evaluate(new Function('return (' + body + ')')());
  } else {
    result = await lease.page.evaluate(looksLikeFunction ? '(' + expression + ')()' : expression);
  }
  let serialized;
  try {
    serialized = typeof result === 'string' ? result : JSON.stringify(result, null, 1);
  } catch (error) {
    serialized = String(result);
  }
  if (serialized === undefined) serialized = 'undefined';
  const data = await pageState(lease);
  data.ms = now() - started;
  data.evaluate = { result: serialized, bytes: serialized.length };
  return data;
};

ops.tabs = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  const action = args.action || 'list';
  if (action === 'new') {
    const page = await lease.ctx.newPage();
    attachPage(lease, page);
    lease.page = page;
    if (args.url) {
      await page.goto(normalizeUrl(args.url), { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
  } else if (action === 'close') {
    const pages = lease.ctx.pages();
    const index = args.index === undefined || args.index === null ? pages.indexOf(lease.page) : Number(args.index);
    const target = pages[index];
    if (!target) throw new Error('no tab at index ' + index);
    await target.close();
    const remaining = lease.ctx.pages();
    lease.page = remaining[Math.max(0, index - 1)] || (await lease.ctx.newPage());
    if (!lease.page) throw new Error('failed to keep a tab open');
  } else if (action === 'select') {
    const pages = lease.ctx.pages();
    const index = Number(args.index || 0);
    const target = pages[index];
    if (!target) throw new Error('no tab at index ' + index);
    await target.bringToFront();
    lease.page = target;
  }
  const data = await pageState(lease);
  data.ms = now() - started;
  if (args.snapshot) {
    const snapshot = await maybeSnapshot(lease, args.snapshot);
    if (snapshot) data.snapshot = snapshot;
  }
  return data;
};

ops.modal = async (name, args) => {
  const lease = await ensureLease(name);
  const handle = lease.dialogHandle;
  if (!handle) throw new Error('no dialog is open');
  if ((args.action || 'accept') === 'dismiss') await handle.dismiss();
  else await handle.accept(args.prompt_text === undefined ? undefined : String(args.prompt_text));
  lease.dialog = null;
  lease.dialogHandle = null;
  return pageState(lease);
};

ops.screenshot = async (name, args) => {
  const lease = await ensureLease(name);
  const started = now();
  const format = args.format === 'jpeg' ? 'jpeg' : 'png';
  const options = { type: format, timeout: 20000 };
  if (format === 'jpeg') options.quality = args.quality ? Number(args.quality) : 70;
  if (args.full_page) options.fullPage = true;
  const buffer = args.target
    ? await resolveLocator(lease, args.target).screenshot(options)
    : await lease.page.screenshot(options);
  const data = await pageState(lease);
  data.ms = now() - started;
  data.screenshot = {
    base64: buffer.toString('base64'),
    mime: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    bytes: buffer.length,
    ms: now() - started,
  };
  return data;
};

ops.wait = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  const timeout = args.timeout_ms || 15000;
  if (args.ms) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(Number(args.ms), 30000)));
  }
  if (args.text) {
    await lease.page.getByText(String(args.text)).first().waitFor({ state: 'visible', timeout });
  }
  if (args.text_gone) {
    await lease.page.getByText(String(args.text_gone)).first().waitFor({ state: 'hidden', timeout });
  }
  if (args.target) {
    await resolveLocator(lease, args.target).waitFor({ state: 'visible', timeout });
  }
  if (args.network_idle) {
    await lease.page.waitForLoadState('networkidle', { timeout }).catch(() => {});
  }
  const data = await pageState(lease);
  data.ms = now() - started;
  return data;
};

ops.scroll = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const started = now();
  if (args.target) {
    await resolveLocator(lease, args.target).scrollIntoViewIfNeeded({ timeout: 8000 });
  } else {
    const direction = args.direction || 'down';
    const steps = Math.max(1, Number(args.pages) || 1);
    const amount = Number(args.amount) || 700;
    if (direction === 'top') await lease.page.evaluate(() => window.scrollTo(0, 0));
    else if (direction === 'bottom') await lease.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    else await lease.page.mouse.wheel(0, (direction === 'up' ? -1 : 1) * steps * amount);
  }
  const data = await pageState(lease);
  data.ms = now() - started;
  return data;
};

const ACT_HANDLERS = {
  click: (name, action) => ops.click(name, { ...action, action: 'click', snapshot: 'none' }),
  hover: (name, action) => ops.click(name, { ...action, action: 'hover', snapshot: 'none' }),
  dblclick: (name, action) => ops.click(name, { ...action, action: 'dblclick', snapshot: 'none' }),
  right: (name, action) => ops.click(name, { ...action, action: 'right', snapshot: 'none' }),
  fill: (name, action) => {
    if (Array.isArray(action.fields) && action.fields.length > 0) {
      return ops.fill(name, { ...action, snapshot: 'none' });
    }
    return ops.fill(name, {
      fields: [{ target: action.target, value: action.value, type: action.field_type }],
      snapshot: 'none',
    });
  },
  type: (name, action) =>
    ops.fill(name, { fields: [{ target: action.target, value: action.text, type: action.field_type }], snapshot: 'none' }),
  select: (name, action) =>
    ops.fill(name, { fields: [{ target: action.target, value: action.value, type: 'combobox' }], snapshot: 'none' }),
  check: (name, action) =>
    ops.fill(name, { fields: [{ target: action.target, value: 'true', type: 'checkbox' }], snapshot: 'none' }),
  uncheck: (name, action) =>
    ops.fill(name, { fields: [{ target: action.target, value: 'false', type: 'checkbox' }], snapshot: 'none' }),
  press: (name, action) => ops.keyboard(name, { action: 'press', key: action.key }),
  navigate: (name, action) => ops.navigate(name, { ...action, snapshot: 'none' }),
  wait: (name, action) => ops.wait(name, action),
  evaluate: (name, action) => ops.evaluate(name, action),
  scroll: (name, action) => ops.scroll(name, action),
  modal: (name, action) => ops.modal(name, action),
};

function stepDetail(result) {
  if (!result) return undefined;
  if (result.evaluate) return { result: result.evaluate.result };
  if (result.target) return result.target;
  if (result.filled) return { filled: result.filled.length };
  if (result.steps) return undefined;
  return undefined;
}

ops.act = async (name, args) => {
  const lease = await ensureLease(name);
  gate(lease);
  const actions = Array.isArray(args.actions) ? args.actions : [];
  if (actions.length === 0) throw new Error('actions is required');
  const started = now();
  const steps = [];
  let stopped = false;
  for (const action of actions) {
    if (stopped) break;
    const type = String((action && (action.type || action.action)) || '').toLowerCase();
    const handler = ACT_HANDLERS[type];
    const stepStarted = now();
    if (!handler) {
      steps.push({ index: steps.length + 1, type: type || '?', ok: false, ms: 0, error: 'unknown action type' });
      if (args.stop_on_error !== false) stopped = true;
      continue;
    }
    try {
      const result = await handler(name, action);
      steps.push({ index: steps.length + 1, type, ok: true, ms: now() - stepStarted, detail: stepDetail(result) });
    } catch (error) {
      steps.push({
        index: steps.length + 1,
        type,
        ok: false,
        ms: now() - stepStarted,
        error: String((error && error.message) || error).slice(0, 600),
      });
      if (args.stop_on_error !== false) stopped = true;
    }
  }
  await settle(lease, 400);
  const data = await pageState(lease);
  data.ms = now() - started;
  data.steps = steps;
  const snapshot = await maybeSnapshot(lease, args.snapshot || 'auto');
  if (snapshot) data.snapshot = snapshot;
  return data;
};

const CONSOLE_LEVELS = { debug: 0, info: 1, warning: 2, error: 3 };

ops.observe = async (name, args) => {
  const lease = await ensureLease(name);
  const data = await pageState(lease);
  const kind = args.kind || 'console';
  const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
  if (kind === 'console') {
    const minimum = args.level && CONSOLE_LEVELS[args.level] !== undefined ? CONSOLE_LEVELS[args.level] : 1;
    const items = lease.console
      .filter((entry) => (CONSOLE_LEVELS[entry.type] === undefined ? 1 : CONSOLE_LEVELS[entry.type]) >= minimum)
      .slice(-limit)
      .map((entry) => ({
        type: entry.type,
        text: entry.text,
        url: entry.location && entry.location.url ? entry.location.url : '',
        line: entry.location && entry.location.lineNumber !== undefined ? entry.location.lineNumber : null,
      }));
    data.console = { total: lease.console.length, shown: items.length, items };
  } else if (kind === 'pageerror' || kind === 'errors') {
    const items = lease.pageErrors.slice(-limit);
    data.pageErrors = { total: lease.pageErrors.length, shown: items.length, items };
  } else if (kind === 'network') {
    let items = lease.network;
    if (args.filter) {
      const needle = String(args.filter).toLowerCase();
      items = items.filter((entry) => entry.url.toLowerCase().indexOf(needle) >= 0);
    }
    if (!args.static) {
      items = items.filter(
        (entry) =>
          entry.resourceType === 'xhr' ||
          entry.resourceType === 'fetch' ||
          entry.resourceType === 'document' ||
          (entry.status !== undefined && entry.status >= 400) ||
          entry.failure
      );
    }
    const shown = items.slice(-limit).map((entry) => ({
      method: entry.method,
      url: entry.url,
      status: entry.status === undefined ? null : entry.status,
      ms: entry.ms === undefined ? null : entry.ms,
      resourceType: entry.resourceType,
      failure: entry.failure || null,
    }));
    data.network = { total: lease.network.length, shown: shown.length, items: shown };
  } else if (kind === 'downloads') {
    const items = lease.downloads.slice(-limit);
    data.downloads = { total: lease.downloads.length, shown: items.length, items };
  } else {
    throw new Error('unknown observe kind: ' + kind);
  }
  data.ms = 0;
  return data;
};

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

// Resolve as soon as a JS dialog opens, without waiting for the blocked action to
// time out. The action promise keeps running in the background and is settled by
// the following browser_modal call.
function raceDialog(lease, promise) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      resolve(outcome);
    };
    const timer = setInterval(() => {
      if (lease && lease.dialog) finish({ dialog: true });
    }, 20);
    if (timer.unref) timer.unref();
    promise.then(
      (value) => finish({ value }),
      (error) => finish({ error })
    );
  });
}

function dialogError(lease) {
  if (!lease || !lease.dialog) return null;
  return {
    code: 'dialog_open',
    message:
      'a javascript ' +
      lease.dialog.type +
      ' dialog is open (' +
      JSON.stringify(lease.dialog.message) +
      '); call browser_modal first',
  };
}

async function handle(message) {
  const id = message.id;
  const op = message.op;
  const name = message.lease || 'main';
  const args = message.args || {};
  const handler = ops[op];
  if (!handler) {
    send({ id, ok: false, error: { code: 'unknown_op', message: 'unknown op: ' + op } });
    return;
  }
  const lease = leases.get(name);
  if (lease && lease.dialog && op !== 'modal') {
    send({ id, ok: false, error: dialogError(lease) });
    return;
  }
  pendingOps.set(name, (pendingOps.get(name) || 0) + 1);
  try {
    // browser_modal must not queue behind the action that opened the dialog.
    const bypassQueue = op === 'modal' && lease && lease.dialog;
    const task = bypassQueue ? handler(name, args) : serial(name, () => handler(name, args));
    const outcome = lease ? await raceDialog(lease, task) : { value: await task };
    if (outcome.dialog) {
      const data = await pageState(lease);
      data.dialogOpened = true;
      send({ id, ok: true, data });
      return;
    }
    if (outcome.error) throw outcome.error;
    send({ id, ok: true, data: outcome.value });
  } catch (error) {
    const text = String((error && error.message) || error).slice(0, 2000);
    log('op failed ' + op + ': ' + text);
    send({ id, ok: false, error: dialogError(leases.get(name)) || { code: 'engine_error', message: text } });
  } finally {
    pendingOps.set(name, Math.max(0, (pendingOps.get(name) || 1) - 1));
    lastBrowserUse = now();
    const current = leases.get(name);
    if (current) current.lastActivity = now();
  }
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down: ' + reason);
  try {
    if (browser) await browser.close();
  } catch (error) {
    // ignore
  }
  process.exit(0);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    log('bad request: ' + trimmed.slice(0, 200));
    return;
  }
  handle(message);
});
input.on('close', () => shutdown('stdin closed'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (error) => log('uncaught ' + String((error && error.stack) || error)));
process.on('unhandledRejection', (error) => log('unhandled ' + String((error && error.stack) || error)));

if (process.env.BROWSERD_PREWARM !== '0') {
  ensureBrowser()
    .then(() => log('prewarm ok'))
    .catch((error) => log('prewarm failed ' + String((error && error.message) || error)));
}
