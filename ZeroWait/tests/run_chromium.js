// Runs the in-page test harness against the prototype in Chromium. Usage: node tests/run_chromium.js [path/to/index.html]
const { chromium } = require('playwright');
const fs = require('fs');
const HARNESS = fs.readFileSync(require('path').join(__dirname, 'harness.js'), 'utf8');
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  const load = async () => { await p.goto('file://' + require('path').resolve(process.argv[2] || require('path').join(__dirname, '../prototype/index.html'))); await p.waitForTimeout(400); await p.evaluate(HARNESS); };
  await load();
  const names = await p.evaluate(() => window.__phases.map((x) => x[0]));
  const results = [];
  for (let i = 0; i < names.length; i++) {
    if (names[i] === 'Layout') continue;
    await load(); results.push(await p.evaluate((n) => window.__run(n), i));
  }
  await load();
  const kb = { name: 'Keyboard (real key presses)', pass: 0, fail: [] };
  await p.keyboard.press('Tab');
  (await p.evaluate(() => ['BUTTON', 'A'].includes(document.activeElement.tagName))) ? kb.pass++ : kb.fail.push('tab reaches controls');
  await p.focus('[data-go="apps"]'); await p.keyboard.press('Enter');
  (await p.textContent('#content h1')) === 'Get an app' ? kb.pass++ : kb.fail.push('Enter activates tile');
  await p.type('#app-search', 'zoom');
  (await p.locator('#app-list .row').count()) === 1 ? kb.pass++ : kb.fail.push('typing into search filters');
  results.push(kb);
  for (const [w, h] of [[1280, 900], [1280, 720], [390, 844], [360, 640]]) {
    await p.setViewportSize({ width: w, height: h }); await load();
    const r = await p.evaluate((n) => window.__run(n), names.indexOf('Layout')); r.name = `Layout ${w}x${h}`; results.push(r);
  }
  results.push({ name: 'No errors', pass: errors.length ? 0 : 1, fail: errors });
  await b.close();
  console.log(JSON.stringify(results));
})();
