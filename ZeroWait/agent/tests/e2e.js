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

// Everything on Home must be on screen, with no scrolling and no words cut off. Only a long network name may be shortened.
async function layout(page, name, sizes) {
  const wrong = [];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height }); await sleep(250);
    const bad = await page.evaluate(() => {
      const out = [], c = document.getElementById('content'), d = document.scrollingElement;
      if (c.scrollHeight > c.clientHeight + 1) out.push('Home scrolls by ' + (c.scrollHeight - c.clientHeight));
      if (d.scrollHeight > innerHeight || d.scrollWidth > innerWidth) out.push('page scrolls');
      if (document.getElementById('nav').getBoundingClientRect().bottom > innerHeight + 1) out.push('tabs are off screen');
      c.querySelectorAll('.tile, .info b, .info small, .banner b, .pill, .btn, .meter-val, .restart-row .txt').forEach((e) => { if (e.id !== 'wifi-ssid' && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') out.push('cut off: ' + e.textContent); });
      return out;
    });
    if (bad.length) wrong.push(`${width}x${height}: ${bad.join(', ')}`);
  }
  ok(`Home fits (${name})`, !wrong.length, wrong.join(' | '));
}

// The same window without demo controls, with states that this computer may not be in.
async function homeStates(browser, main, shots) {
  const context = await browser.newContext({ viewport: { width: 484, height: 860 }, deviceScaleFactor: 2, storageState: await main.context().storageState() });
  const page = await context.newPage(), problems = []; page.on('pageerror', (e) => problems.push(e.message));
  let change = {};
  await page.route('**/api/state', async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...await r.json(), demo: false, toasts: [], outage: null, ...change } }); });
  const sizes = [[484, 860], [484, 720], [484, 610], [1000, 860], [1400, 640]];
  const now = Date.now(), hour = 3600e3, series = (n) => Array.from({ length: 30 }, (_, i) => n + (i % 7));
  const states = {
    healthy: { info: { hostname: 'PC', os_name: 'Windows 11', user: 'ISS', full_name: 'ISS' }, posture: [{ id: 'av', name: 'Antivirus', level: 'ok', pill: 'On', detail: '' }], health: [], checked: new Date(now - 2 * 60e3), reboot: { pending: false }, restart_at: null, uptime_days: 8, fixed_week: 3, disk: { free: 404 * 2 ** 30, total: 900 * 2 ** 30 }, disk_low: false,
      perf: { cpu: series(11), ram: series(60), ram_used: 19.3, ram_total: 23, top: 'Microsoft Edge' }, wifi: { state: 'wifi', ssid: 'Airtel_visw_1372', signal: 4 }, password: { known: true, never: true } },
    busy: { info: { hostname: 'PC', os_name: 'Windows 11', user: 'x', full_name: 'Priya Sharma' }, posture: [{ id: 'enc', name: 'Disk encryption', level: 'bad', pill: 'Off', detail: '' }, { id: 'fw', name: 'Firewall', level: 'warn', pill: 'Check', detail: '' }], health: [], checked: new Date(now - 26 * hour), reboot: { pending: true, reason: 'Windows Update' }, restart_at: null, uptime_days: 31, fixed_week: 1, disk: { free: 1023.9 * 2 ** 30, total: 2048 * 2 ** 30 }, disk_low: false,
      perf: { cpu: series(80), ram: series(91), ram_used: 119.3, ram_total: 128, top: 'A program with a very long name that goes on.exe' }, wifi: { state: 'wifi', ssid: 'A very long guest network name!', signal: 2, band: '5 GHz', vpn: true }, password: { known: true, expires: new Date(now + 77 * hour) },
      outage: { title: 'Email is slow for everyone right now', text: 'IT is on it. Next update at 2:30 PM.', sample: true }, toasts: [{ key: 'restart', kind: 'ask', icon: 'restart', title: 'A restart will finish an update', text: 'Pick a time.', at: new Date(now), actions: [{ label: 'Choose a time', do: 'go', arg: 'restart' }] }] }
  };
  for (const [name, data] of Object.entries(states)) {
    change = data;
    await page.setViewportSize({ width: 484, height: 860 });
    await page.goto(new URL('/', main.url()).href); await page.waitForSelector('#perf'); await page.waitForTimeout(700);
    if (shots) { await page.screenshot({ path: `${shots}-home-${name}.png` }); await page.setViewportSize({ width: 484, height: 610 }); await page.waitForTimeout(300); await page.screenshot({ path: `${shots}-home-${name}-short.png` }); }
    await layout(page, name, name === 'busy' ? sizes.filter(([, h]) => h > 640) : sizes);
    const hello = await page.textContent('#greeting');
    ok(`greeting (${name})`, name === 'busy' ? hello.endsWith(', Priya') : /^Good \w+$/.test(hello), hello);
  }
  await page.setViewportSize({ width: 484, height: 860 });
  await page.focus('.tile[data-go="pwd"]'); change = { ...states.busy, fixed_week: 2, toasts: [] }; await page.waitForTimeout(2600);
  ok('live updates keep the keyboard on the same tile', await page.evaluate(() => document.activeElement.matches('.tile[data-go="pwd"]')) && (await page.innerText('.home .banner')).includes('2 fixes'));
  change = states.busy; await page.waitForTimeout(2600);
  ok('a message that needs an answer is on Home', (await page.innerText('.home .banner')).includes('A restart will finish an update') && await page.textContent('#badge') === '1');
  await page.click('#bell'); await page.click('#content [data-do="go"]');
  ok('its button opens the restart times', await page.locator('#content [data-restart]').count() >= 2);
  let sent; await page.route('**/api/restart', async (route) => { sent = route.request().postDataJSON(); await route.fulfill({ json: {} }); });
  await page.locator('#content [data-restart]').first().click(); await page.waitForTimeout(400);
  ok('a restart time is sent to the agent', sent && new Date(sent.at) > new Date(), JSON.stringify(sent));
  change = { ...states.healthy, demo: true };
  await page.waitForTimeout(2600); await page.click('#bell');
  ok('a narrow demo window still has the demo controls', await page.locator('#content [data-demo]').count() === 4);
  change = states.healthy;
  await page.click('#nav [data-go="activity"]'); await page.waitForTimeout(2500);
  ok('the weekly summary is on Activity', (await page.innerText('.weekly')).includes('days since restart'));
  ok('no errors in the normal window', !problems.length, problems.join('; '));
  await context.close();
}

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
    const names = (await page.locator('.tiles .tile').allInnerTexts()).map((x) => x.trim()).join(', ');
    ok('the six main tiles are there', names === 'Reset password, Unlock account, Fix printer, Free up space, Get an app, Talk to IT', names);
    await layout(page, 'demo window', [[1000, 860], [1000, 720], [1000, 600]]);
    await page.setViewportSize({ width: 1000, height: 900 });
    await homeStates(browser, page, shots && path.join(shots, `${process.platform}-${browserName}`));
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
    await page.click('.tile[data-go="pwd"]');
    ok('reset password names the page it opens', (await page.innerText('#content')).includes('Opens ' + (await api()).sites.password));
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
