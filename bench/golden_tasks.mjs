import { spawn, execSync } from 'child_process';
import http from 'http';

// Golden task suite: a local fixture server + 14 end-to-end agent-style scenarios.
// No external network: every scenario must pass deterministically.
const exe = process.argv[2];
const PAGES = {};
PAGES['/form'] = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Form Test</title></head><body>',
  '<h1>Form Test</h1><form id="f">',
  '<label for="fname">Name</label><input id="fname">',
  '<label for="femail">Email</label><input id="femail">',
  '<label for="fcolor">Color</label><select id="fcolor"><option>Red</option><option>Green</option><option>Blue</option></select>',
  '<label><input type="checkbox" id="fagree"> Agree</label>',
  '<button type="submit" id="submit">Submit</button></form>',
  '<div id="result"></div>',
  '<script>document.getElementById("f").addEventListener("submit", function (e) {',
  '  e.preventDefault(); document.getElementById("result").textContent = "Hello " + document.getElementById("fname").value + " " + document.getElementById("femail").value + " " + document.getElementById("fcolor").value + " " + (document.getElementById("fagree").checked ? "yes" : "no");',
  '});</script></body></html>',
].join('\n');
PAGES['/dialog'] = [
  '<!doctype html><html><head><title>Dialog Test</title></head><body><h1>Dialog Test</h1>',
  '<button id="confirm">Confirm</button><div id="out">none</div>',
  '<script>document.getElementById("confirm").onclick = function () { document.getElementById("out").textContent = "confirm:" + confirm("sure?"); };</script></body></html>',
].join('\n');
PAGES['/tabs'] = '<!doctype html><html><head><title>Tabs</title></head><body><h1>Tabs</h1><a id="opener" href="/tab2" target="_blank">Open Two</a></body></html>';
PAGES['/tab2'] = '<!doctype html><html><head><title>Tab Two</title></head><body><h1>Tab Two Content</h1></body></html>';
PAGES['/table'] = '<!doctype html><html><head><title>Table</title></head><body><table id="t"><tbody><tr><td>Widget</td><td>3</td></tr><tr><td>Gadget</td><td>7</td></tr><tr><td>Doohickey</td><td>1</td></tr></tbody></table></body></html>';
PAGES['/spa'] = '<!doctype html><html><head><title>SPA</title></head><body><button id="load">Load</button><div id="app"></div><script>document.getElementById("load").addEventListener("click", function () { setTimeout(function () { var d = document.createElement("div"); d.textContent = "Loaded Content"; document.getElementById("app").appendChild(d); }, 500); });</script></body></html>';
PAGES['/nav1'] = '<!doctype html><html><head><title>Nav One</title></head><body><h1>Nav One</h1><a id="next" href="/nav2">Go Two</a></body></html>';
PAGES['/nav2'] = '<!doctype html><html><head><title>Nav Two</title></head><body><h1>Nav Two</h1></body></html>';
PAGES['/scroll'] = '<!doctype html><html><head><title>Scroll</title></head><body><div style="height:2600px">Tall</div><button id="bottom">Bottom Button</button></body></html>';
PAGES['/keys'] = '<!doctype html><html><head><title>Keys</title></head><body><input id="text"><p id="shown"></p><script>document.getElementById("text").addEventListener("input", function (e) { document.getElementById("shown").textContent = e.target.value; });</script></body></html>';

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  const body = PAGES[path];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body || 'not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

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
  const content = result.content || [];
  return {
    ms: Date.now() - started,
    isError: Boolean(result.isError),
    text: content.filter((i) => i.type === 'text').map((i) => i.text).join(''),
    hasImage: content.some((i) => i.type === 'image'),
    structured: result.structuredContent || {},
  };
};

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok) });
  if (!ok) console.log('FAIL ' + name + ' :: ' + String(detail || '').slice(0, 300));
  else console.log('pass ' + name);
}

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'golden', version: '0' } });

// 1. browser_fill across textbox/combobox/checkbox with submit=true
try {
  await call('browser_navigate', { url: base + '/form', lease: 'g1', snapshot: 'none' });
  const filled = await call('browser_fill', { lease: 'g1', fields: [
    { target: '#fagree', value: true, type: 'checkbox' },
    { target: '#fcolor', value: 'Green', type: 'combobox' },
    { target: '#femail', value: 'a@b.c' },
    { target: '#fname', value: 'Alice' },
  ], submit: true });
  const out = await call('browser_evaluate', { lease: 'g1', expression: '() => document.getElementById("result").textContent' });
  check('form-fill-submit', out.text.includes('Hello Alice a@b.c Green yes'), filled.text.slice(0, 200) + ' || ' + out.text.slice(-200));
} catch (error) { check('form-fill-submit', false, error); }

// 2. browser_act: single fill by target + click, one call
try {
  await call('browser_navigate', { url: base + '/form', lease: 'g2', snapshot: 'none' });
  const act = await call('browser_act', { lease: 'g2', actions: [
    { type: 'fill', target: '#fname', value: 'Bob' },
    { type: 'click', target: '#submit' },
  ] });
  const steps = act.structured.steps || [];
  const out = await call('browser_evaluate', { lease: 'g2', expression: '() => document.getElementById("result").textContent' });
  check('act-fill-click', steps.length === 2 && steps.every((s) => s.ok) && out.text.includes('Hello Bob'), act.text.slice(0, 300));
} catch (error) { check('act-fill-click', false, error); }

// 3. dialog: click -> DIALOG digest -> accept -> page reacts
try {
  await call('browser_navigate', { url: base + '/dialog', lease: 'g3', snapshot: 'none' });
  const click = await call('browser_click', { lease: 'g3', target: '#confirm' });
  const modal = await call('browser_modal', { lease: 'g3', action: 'accept' });
  const out = await call('browser_evaluate', { lease: 'g3', expression: '() => document.getElementById("out").textContent' });
  check('dialog-confirm', click.text.includes('DIALOG confirm') && !click.isError && !modal.isError && out.text.includes('confirm:true'), click.text.slice(0, 200));
} catch (error) { check('dialog-confirm', false, error); }

// 4. tabs: link with target=_blank -> list -> select -> close
try {
  await call('browser_navigate', { url: base + '/tabs', lease: 'g4' });
  await call('browser_click', { lease: 'g4', target: '#opener', snapshot: 'none' });
  const list1 = await call('browser_tabs', { lease: 'g4', action: 'list' });
  await call('browser_tabs', { lease: 'g4', action: 'select', index: 1 });
  const snap = await call('browser_snapshot', { lease: 'g4' });
  await call('browser_tabs', { lease: 'g4', action: 'close', index: 1 });
  const list2 = await call('browser_tabs', { lease: 'g4', action: 'list' });
  const tabs1 = (list1.structured.page && list1.structured.page.tabs) || [];
  const tabs2 = (list2.structured.page && list2.structured.page.tabs) || [];
  check('tabs-open-select-close', tabs1.length === 2 && snap.text.includes('Tab Two Content') && tabs2.length === 1, list1.text.slice(0, 200) + ' || ' + snap.text.slice(0, 200));
} catch (error) { check('tabs-open-select-close', false, error); }

// 5. table extraction via evaluate
try {
  await call('browser_navigate', { url: base + '/table', lease: 'g5', snapshot: 'none' });
  const ev = await call('browser_evaluate', { lease: 'g5', expression: '() => Array.from(document.querySelectorAll("#t tr")).map((r) => Array.from(r.cells).map((c) => c.textContent))' });
  check('table-extract', ev.text.includes('Widget') && ev.text.includes('Doohickey') && ev.text.includes('7'), ev.text.slice(-300));
} catch (error) { check('table-extract', false, error); }

// 6. SPA: click -> wait_for text -> snapshot contains it
try {
  await call('browser_navigate', { url: base + '/spa', lease: 'g6' });
  await call('browser_click', { lease: 'g6', target: '#load', snapshot: 'none' });
  const waited = await call('browser_wait_for', { lease: 'g6', text: 'Loaded Content', timeout_ms: 5000 });
  const snap = await call('browser_snapshot', { lease: 'g6' });
  check('spa-wait-for', !waited.isError && snap.text.includes('Loaded Content'), waited.text.slice(0, 200));
} catch (error) { check('spa-wait-for', false, error); }

// 7. history back/forward
try {
  await call('browser_navigate', { url: base + '/nav1', lease: 'g7' });
  await call('browser_click', { lease: 'g7', target: '#next', snapshot: 'none' });
  const back = await call('browser_navigate', { lease: 'g7', action: 'back' });
  const fwd = await call('browser_navigate', { lease: 'g7', action: 'forward' });
  check('history-back-forward', back.text.includes('/nav1') && fwd.text.includes('/nav2'), back.text.slice(0, 200) + ' || ' + fwd.text.slice(0, 200));
} catch (error) { check('history-back-forward', false, error); }

// 8. scroll to bottom then snapshot sees the footer button
try {
  await call('browser_navigate', { url: base + '/scroll', lease: 'g8' });
  await call('browser_act', { lease: 'g8', actions: [{ type: 'scroll', direction: 'bottom' }] });
  const ev = await call('browser_evaluate', { lease: 'g8', expression: '() => window.scrollY' });
  check('scroll-bottom', Number(ev.structured.evaluate && ev.structured.evaluate.result) > 0, ev.text.slice(-200));
} catch (error) { check('scroll-bottom', false, error); }

// 9. keyboard type into a focused input
try {
  await call('browser_navigate', { url: base + '/keys', lease: 'g9', snapshot: 'none' });
  await call('browser_click', { lease: 'g9', target: '#text', snapshot: 'none' });
  await call('browser_keyboard', { lease: 'g9', action: 'type', text: 'abc123' });
  const ev = await call('browser_evaluate', { lease: 'g9', expression: '() => document.getElementById("text").value' });
  check('keyboard-type', ev.text.includes('abc123'), ev.text.slice(-200));
} catch (error) { check('keyboard-type', false, error); }

// 10. screenshot as jpeg returns an image block
try {
  await call('browser_navigate', { url: base + '/form', lease: 'g10', snapshot: 'none' });
  const shot = await call('browser_screenshot', { lease: 'g10', format: 'jpeg', quality: 60 });
  check('screenshot-jpeg', shot.hasImage && (shot.structured.screenshot || {}).bytes > 1000, shot.text.slice(0, 200));
} catch (error) { check('screenshot-jpeg', false, error); }

// 11. lease open with a custom viewport
try {
  await call('browser_lease', { lease: 'g11', action: 'open', viewport: { width: 480, height: 360 } });
  await call('browser_navigate', { url: base + '/form', lease: 'g11', snapshot: 'none' });
  const ev = await call('browser_evaluate', { lease: 'g11', expression: '() => [window.innerWidth, window.innerHeight]' });
  check('lease-viewport', ev.text.includes('480') && ev.text.includes('360'), ev.text.slice(-200));
} catch (error) { check('lease-viewport', false, error); }

// 12. observe: console error buffer after evaluate
try {
  await call('browser_navigate', { url: base + '/table', lease: 'g12', snapshot: 'none' });
  await call('browser_evaluate', { lease: 'g12', expression: '() => { console.error("golden probe 42"); return 1; }' });
  const obs = await call('browser_observe', { lease: 'g12', kind: 'console', level: 'error' });
  check('observe-console', obs.text.includes('golden probe 42'), obs.text.slice(0, 300));
} catch (error) { check('observe-console', false, error); }

// 13. evaluate with an element target
try {
  await call('browser_navigate', { url: base + '/form', lease: 'g13', snapshot: 'none' });
  const ev = await call('browser_evaluate', { lease: 'g13', target: '#fname', expression: '(el) => el.id + ":" + el.tagName' });
  check('evaluate-target', ev.text.includes('fname:INPUT'), ev.text.slice(-200));
} catch (error) { check('evaluate-target', false, error); }

// 14. snapshot query + ref-driven click through browser_act
try {
  await call('browser_navigate', { url: base + '/nav1', lease: 'g14', snapshot: 'none' });
  const snap = await call('browser_snapshot', { lease: 'g14' });
  const match = snap.text.match(/link "Go Two" \[ref=(e\d+)\]/);
  const ref = match ? match[1] : null;
  const act = ref ? await call('browser_act', { lease: 'g14', actions: [{ type: 'click', target: ref }] }) : { text: 'no ref ' + snap.text.slice(0, 200) };
  check('snapshot-ref-click', Boolean(ref) && act.text.includes('/nav2'), act.text.slice(0, 300));
} catch (error) { check('snapshot-ref-click', false, error); }

const passed = results.filter((r) => r.ok).length;
console.log('GOLDEN ' + passed + '/' + results.length + ' passed');
console.log(JSON.stringify({ passed, total: results.length, failed: results.filter((r) => !r.ok).map((r) => r.name) }));
child.stdin.end();
await new Promise((r) => setTimeout(r, 500));
execSync('"' + exe + '" stop', { encoding: 'utf8' });
server.close();
setTimeout(() => process.exit(passed === results.length ? 0 : 1), 300);