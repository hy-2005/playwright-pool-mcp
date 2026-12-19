const { chromium } = require('playwright-core');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  for (const url of ['https://example.com', 'https://github.com/trending']) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
    const times = { plain: [], boxes: [] };
    for (let i = 0; i < 5; i += 1) {
      let t = process.hrtime.bigint();
      const a = await page.ariaSnapshot({ mode: 'ai' });
      times.plain.push(Number(process.hrtime.bigint() - t) / 1e6);
      t = process.hrtime.bigint();
      const b = await page.ariaSnapshot({ mode: 'ai', boxes: true });
      times.boxes.push(Number(process.hrtime.bigint() - t) / 1e6);
      if (i === 0) console.log(url, 'plainBytes', a.length, 'boxedBytes', b.length);
    }
    const med = (arr) => arr.slice().sort((x, y) => x - y)[Math.floor(arr.length / 2)];
    console.log(url, JSON.stringify({ plainMedianMs: +med(times.plain).toFixed(1), boxesMedianMs: +med(times.boxes).toFixed(1), plain: times.plain.map((v) => +v.toFixed(1)), boxes: times.boxes.map((v) => +v.toFixed(1)) }));
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });