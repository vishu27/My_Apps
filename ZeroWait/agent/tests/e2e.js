// Starts the real agent in demo mode, causes real faults from its window, and checks that
// it repairs them. Usage: node tests/e2e.js <path to zerowait> [chromium|firefox|webkit] [screenshot folder]
const playwright = require('playwright');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const [exe, browserName = 'chromium', shots] = process.argv.slice(2);
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-e2e-'));
const results = [];
const ok = (name, pass, note) => { results.push(pass); console.log((pass ? 'PASS ' : 'FAIL ') + name + (pass || note === undefined ? '' : ' -> ' + note)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const agent = spawn(path.resolve(exe), ['--demo', '--no-open', '--port', '0', '--state', state]);
  let log = '';
  agent.stdout.on('data', (d) => { log += d; }); agent.stderr.on('data', (d) => { log += d; });
  const ended = new Promise((r) => agent.on('exit', r));
  let link;
  for (let i = 0; i < 300 && !link; i++) { await sleep(200); link = (log.match(/Window:\s+(\S+)/) || [])[1]; }
  if (!link) throw new Error('the agent did not start: ' + log);

  const browser = await playwright[browserName].launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 2 });
    const errors = []; page.on('pageerror', (e) => { errors.push(e.message); console.log('     page error: ' + e.message); });
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.setDefaultTimeout(15000);
    const api = () => page.evaluate(() => fetch('/api/state').then((r) => r.json()));
    const until = async (f, ms) => { const end = Date.now() + ms; let s; do { s = await api(); if (f(s)) return s; await sleep(1000); } while (Date.now() < end); return null; };
    const shot = async (n) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${process.platform}-${browserName}-${n}.png`) }); } };

    await page.goto(link);
    await page.waitForSelector('#perf');
    ok('window opens and the token leaves the address bar', !page.url().includes('t='), page.url());
    const first = await until((s) => s.perf.cpu.length > 2 && s.disk.total > 0, 60000);
    ok('real CPU, memory and disk values', !!first && first.perf.ram_total > 1 && first.perf.ram[0] > 0, JSON.stringify((await api()).perf));
    ok('memory matches this computer', Math.abs(first.perf.ram_total - os.totalmem() / 2 ** 30) < 0.6, first.perf.ram_total + ' vs ' + os.totalmem() / 2 ** 30);
    ok('computer name matches', first.info.hostname.split('.')[0].toLowerCase() === os.hostname().split('.')[0].toLowerCase(), first.info.hostname);

    // A stopped service.
    await page.click('[data-demo="service"]');
    let s = await until((x) => x.activity.some((a) => a.pack === 'service'), 60000);
    let a = s && s.activity.find((x) => x.pack === 'service');
    ok('stopped service is found and started again', a && a.result === 'fixed' && a.trigger === 'auto', JSON.stringify(a) + ' ' + await page.textContent('.demo-msg'));

    // Old temporary files, undo, then clean again and free the space.
    const temp = fs.realpathSync(os.tmpdir());
    await page.click('[data-demo="disk"]');
    s = await until((x) => x.activity.some((y) => y.pack === 'demo-disk'), 90000);
    a = s && s.activity.find((x) => x.pack === 'demo-disk');
    ok('old temporary files are set aside', a && a.result === 'fixed' && !!a.batch, JSON.stringify(a));
    await page.waitForSelector('[data-do="undo"]');
    await shot('home');
    ok('no page scrolling on Home', await page.evaluate(() => { const c = document.getElementById('content'); return c.scrollHeight <= c.clientHeight + 1; }));
    await page.click('[data-go="settings"]');
    await page.click('[data-setting="auto_fix"]'); // otherwise the agent clears the restored files again at once
    await until((x) => !x.settings.auto_fix, 10000);
    await page.click('[data-do="undo"]');
    await until((x) => x.activity.some((y) => y.undone), 15000);
    ok('undo puts every file back', fs.existsSync(path.join(temp, 'ZeroWaitDemo')) && fs.readdirSync(path.join(temp, 'ZeroWaitDemo')).length === 6);
    await page.click('[data-setting="auto_fix"]');
    s = await until((x) => x.activity.filter((y) => y.pack === 'demo-disk').length === 2, 60000);
    ok('files are set aside again after fixes are switched back on', !!s);
    await page.waitForSelector('[data-do="purge"]');
    await page.click('[data-do="purge"]');
    s = await until((x) => x.activity.some((y) => y.purged), 15000);
    ok('space is freed for good', !!s && !fs.existsSync(path.join(temp, '.zerowait-quarantine', s.activity.find((y) => y.purged).batch)));

    // A runaway task.
    await page.click('[data-demo="load"]');
    s = await until((x) => x.activity.some((y) => y.pack === 'runaway'), 90000);
    a = s && s.activity.find((x) => x.pack === 'runaway');
    ok('runaway task is found and stopped', a && a.result === 'fixed', JSON.stringify(a));

    // Fixes the user asks for. They must finish and explain themselves, whatever they find.
    await page.click('#nav [data-go="home"]');
    for (const id of ['printer', 'wifi', 'av', 'browser', 'slow', 'onedrive']) {
      await page.click('[data-go="all"]');
      await page.click(`[data-go="fix-${id}"]`);
      await page.waitForFunction(() => !document.querySelector('.spin'), null, { timeout: 120000 });
      const head = await page.textContent('#content h1');
      ok(`${id}: finishes with a clear answer`, head.length > 5 && head !== 'That did not work', head);
      console.log('     ' + (await page.innerText('#content')).split('\n').filter(Boolean).slice(1).join(' | '));
      await page.click('#nav [data-go="home"]');
    }

    // A real install from the approved catalog. It changes the computer, so it only runs when asked for.
    if (process.env.ZW_INSTALL) {
      await page.click('#content [data-go="apps"]');
      await until((x) => x.apps.every((y) => y.state), 180000);
      const can = (await api()).apps.find((y) => y.id === 'pdf').state;
      if (can === 'install') {
        await page.click('[data-install="pdf"]');
        s = await until((x) => ['installed', 'failed'].includes(x.apps.find((y) => y.id === 'pdf').state), 420000);
        a = s && s.activity.find((x) => x.pack === 'software');
        ok('an approved app really installs', a && a.result === 'fixed', JSON.stringify(a));
        await sleep(2500); await shot('apps');
      } else console.log('     app install skipped, state: ' + can);
      await page.click('#nav [data-go="home"]');
    }

    // Requests.
    await page.fill('#help-search', 'my laptop is slow');
    ok('search suggests the matching fix', (await page.textContent('#help-results')).includes('My computer is slow'));
    await page.fill('#help-search', 'zzqq <b>x</b>');
    await page.click('[data-act="search-ticket"]');
    await page.click('#request-form [type=submit]');
    await page.waitForSelector('text=zzqq <b>x</b>');
    ok('request is saved with the words the user typed', true);
    await shot('requests');

    // The password screens say which page they will open.
    await page.click('#nav [data-go="home"]');
    await page.click('#content [data-go="unlock"]');
    ok('unlock names the page it opens', (await page.innerText('#content')).includes('Opens ' + (await api()).sites.password));
    await shot('unlock');

    // Protection.
    await page.click('[data-go="prot"]');
    s = await until((x) => !!x.checked, 240000);
    ok('protection checks finish', !!s && s.posture.length > 0);
    await sleep(2500);
    s.posture.concat(s.health).forEach((c) => console.log(`     ${c.name}: ${c.pill} (${c.detail})`));
    if (process.platform !== 'linux') {
      const known = s.posture.filter((c) => c.level !== 'unknown').length;
      ok('at least 4 protection checks give a real answer', known >= 4, known);
    }
    await shot('protection');
    await page.click('[data-go="activity"]'); await sleep(300); await shot('activity');

    // Restart plan. It is cancelled again and never carried out.
    const plan = (at) => page.evaluate((x) => fetch('/api/restart', { method: 'POST', headers: { 'X-ZeroWait': '1' }, body: JSON.stringify({ at: x }) }).then((r) => r.status), at);
    ok('restart can be planned', await plan(new Date(Date.now() + 3 * 3600e3).toISOString()) === 200 && !!(await api()).restart_at);
    await plan(null);
    ok('restart can be cancelled', !(await api()).restart_at);
    ok('no errors in the window', errors.length === 0, errors.join('; '));

    // A second fault right before closing: the agent must leave the computer as it found it.
    await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'X-ZeroWait': '1' }, body: JSON.stringify({ auto_fix: false }) }));
    await page.click('[data-demo="disk"]');
    await page.waitForFunction(() => document.querySelector('.demo-msg').textContent.includes('were created'), null, { timeout: 60000 });
  } finally { await browser.close(); }

  if (process.platform !== 'win32') {
    agent.kill('SIGTERM');
    ok('agent closes cleanly', await Promise.race([ended.then((c) => c === 0), sleep(30000).then(() => false)]));
    ok('demo files are removed at the end', !fs.existsSync(path.join(fs.realpathSync(os.tmpdir()), 'ZeroWaitDemo')));
  } else {
    agent.kill(); await ended; // Windows has no gentle signal for a program without its own window
    fs.rmSync(path.join(fs.realpathSync(os.tmpdir()), 'ZeroWaitDemo'), { recursive: true, force: true });
  }
  const verified = execFileSync(path.resolve(exe), ['--state', state, 'verify-log']).toString();
  ok('audit log is intact', verified.includes('intact'), verified);
  console.log('     ' + verified.trim());
  fs.rmSync(state, { recursive: true, force: true });
  const failed = results.filter((x) => !x).length;
  console.log(`\n${browserName} on ${process.platform}: ${results.length - failed} of ${results.length} checks passed`);
  if (failed) console.log(log);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
