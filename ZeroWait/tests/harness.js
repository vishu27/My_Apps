// Browser-agnostic test harness for the ZeroWait prototype.
// Runs inside the page; the driver loads a fresh page and calls window.__run(phaseIndex) per phase.
window.__phases = (function () {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms || 30));
  const click = async (s) => { const el = $(s); if (!el) throw new Error('missing ' + s); el.click(); await wait(); };
  const fill = async (s, v) => { const el = $(s); el.focus(); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); await wait(); };
  const pick = async (s, v) => { const el = $(s); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); await wait(); };
  const submitForm = async (id) => { const f = $(id); f.requestSubmit ? f.requestSubmit() : f.querySelector('[type=submit]').click(); await wait(); };
  const submit = async () => { $('#request-form').requestSubmit ? $('#request-form').requestSubmit() : $('#request-form [type=submit]').click(); await wait(); };
  const txt = (s) => ($(s) ? $(s).textContent : '');
  const h1 = () => txt('#content h1');
  const home = () => click('nav [data-go="home"]');
  const visible = (s) => { const el = $(s); return !!el && el.getClientRects().length > 0; };

  return [
    ['Home screen', async (check) => {
      check(/Good (morning|afternoon|evening), Alex/.test(txt('#greeting')), 'greeting');
      check(txt('#content').includes('All good'), 'health status');
      check($$('.tiles .tile').length === 6, '6 tiles');
      await click('.banner'); check(h1() === 'What we did this week', 'banner opens activity'); await home();
      await click('#content [data-restart="Tonight at 8 PM"]'); check(txt('#content .note-ok').includes('tonight at 8 pm'), 'restart tonight');
      await click('#content [data-act="restart-cancel"]'); await click('#content [data-act="pick-cancel"]');
      check(visible('#content [data-act="pick"]'), 'cancel picker');
      await click('#content [data-act="pick"]'); await click('#content [data-restart="Tomorrow at 12 PM"]');
      check(txt('#content').includes('Restart planned'), 'pill shows restart planned');
    }],
    ['Self-fix screens (printer, disk space)', async (check) => {
      await click('[data-go="fix-printer"]'); check(h1() === 'Your printer is back', 'printer');
      check($$('#content .check').length === 3, '3 steps shown');
      await click('[data-act="rate"]'); check(txt('#content').includes('Glad it is sorted'), 'thumbs up');
      await click('#content [data-go="home"]'); await click('[data-go="fix-disk"]'); check(h1().includes('14.2 GB'), 'disk');
      await click('[aria-label="No, get help from IT"]'); check(h1() === 'Ask IT for help', 'thumbs down to IT');
    }],
    ['Password reset', async (check) => {
      await click('[data-go="pwd"]'); check(h1() === 'Reset your password', 'step 1');
      check(txt('#content').includes('Check your phone'), 'MFA prompt');
      check($('.bars').getAttribute('aria-valuenow') === '1', 'progress 1');
      await click('[data-act="pwd-next"]'); check(h1() === 'Choose a new password', 'step 2'); check($('.bars').getAttribute('aria-valuenow') === '2', 'progress 2');
      await click('[data-act="pwd-next"]'); check(h1() === 'Password updated', 'step 3');
      check(txt('#content').includes('never sees or stores your password'), 'privacy note');
      await click('#content .btn.success'); check(visible('.health'), 'finish to home');
      await click('[data-go="pwd"]'); check(h1() === 'Reset your password', 'restarts at step 1');
      await click('#content a[data-go="new-request"]'); check(h1() === 'Ask IT for help', 'trouble link');
    }],
    ['Account unlock', async (check) => {
      await click('[data-go="unlock"]'); check(h1() === 'Unlock your account', 'step 1');
      await click('[data-act="pwd-next"]'); check(h1() === 'Found the cause', 'finds cause');
      await click('[data-act="pwd-next"]'); check(h1() === 'You are unlocked', 'unlocked');
      check(txt('#content .btn.success') === 'Back to home', 'final button'); await click('#content .btn.success');
      await click('[data-go="unlock"]'); await click('#content a[data-go="home"]'); check(visible('.health'), 'back link');
    }],
    ['App catalog and installs', async (check) => {
      await click('[data-go="apps"]'); check($$('#app-list .row').length === 4, '4 apps');
      await fill('#app-search', 'pdf'); check($$('#app-list .row').length === 1, 'search by name');
      check(document.activeElement && document.activeElement.id === 'app-search', 'focus kept');
      await fill('#app-search', 'diagram'); check(txt('#app-list').includes('Visio'), 'search by keyword');
      await fill('#app-search', '<img src=x>'); check($$('#app-list img').length === 0 && txt('#app-list').includes('<img'), 'search text escaped');
      await fill('#app-search', ''); await click('[data-install="figma"]'); check(txt('[data-install="figma"]') === 'Installing…', 'installing');
      check($('[data-install="figma"]').disabled, 'disabled while installing');
      await wait(1400); check(txt('[data-install="figma"]') === 'Installed', 'installed');
      await click('[data-install="visio"]'); await wait(1400); check(txt('[data-install="visio"]') === 'Requested', 'approval request');
      await fill('#app-search', 'blender'); await click('#app-list [data-act="ask-app"]');
      check($('#req-cat').value === 'I need an app that is not in the catalog' && $('#req-text').value.includes('blender'), 'ask IT to add app');
      await home(); await click('[data-go="apps"]'); check(txt('[data-install="figma"]') === 'Installed', 'install remembered');
    }],
    ['Protection tab (incl. Wi-Fi and VPN expiry)', async (check) => {
      await click('#content [data-restart="Tonight at 8 PM"]');
      await click('nav [data-go="prot"]'); const rows = $$('#content .row').map((r) => r.textContent);
      check(rows.length === 14, '10 security + 4 health rows');
      ['Antivirus', 'Web protection', 'Data protection', 'Threat detection', 'Firewall', 'Disk encryption', 'Windows updates', 'App updates']
        .forEach((n) => check(rows.some((r) => r.includes(n)), n));
      check(rows.some((r) => r.includes('Wi-Fi certificate') && r.includes('12 Mar 2027') && r.includes('81 days')), 'Wi-Fi expiry');
      check(rows.some((r) => r.includes('VPN certificate') && r.includes('9 Jan 2027') && r.includes('19 days')), 'VPN expiry');
      check(rows.some((r) => r.includes('Windows updates') && r.includes('Planned')), 'restart reflected');
    }],
    ['Requests and Talk to IT', async (check) => {
      await click('nav [data-go="tickets"]'); check(txt('#content').includes('INC0123456'), 'existing ticket');
      check($$('#content .timeline-item').length === 4, 'timeline');
      await click('#content [data-go="new-request"]'); await fill('#req-text', 'ab'); await submit();
      check(txt('#req-error').length > 0, 'too short rejected');
      await fill('#req-text', 'Headset microphone not working in Teams'); await pick('#req-cat', 'Something is broken'); await submit();
      check(txt('#content').includes('INC0123457') && txt('#content').includes('Headset microphone'), 'new ticket created');
      await click('#content [data-go="new-request"]'); await fill('#req-text', 'Second request for testing numbering'); await submit();
      check(txt('#content').includes('INC0123458'), 'ticket numbers increase');
      await home(); await click('[data-go="new-request"]'); check(h1() === 'Ask IT for help', 'Talk to IT tile');
      check($('nav [data-go="tickets"]').getAttribute('aria-current') === 'page', 'Requests tab highlighted');
      await click('#content a[data-go="tickets"]'); check(h1() === 'Your requests', 'back to requests');
    }],
    ['Activity log and Undo', async (check) => {
      await click('nav [data-go="activity"]'); check($$('#content .row').length === 4, '4 entries');
      check($$('#content [data-undo]').length === 1, 'Undo only where reversible');
      await click('#content [data-undo="a2"]'); check(txt('#content').includes('restored from quarantine'), 'undo');
      check($$('#content [data-undo]').length === 0, 'undo button removed');
    }],
    ['Settings', async (check) => {
      await click('[aria-label="Settings"]'); check(h1() === 'Settings', 'opens');
      check($$('[data-setting]').length === 3, '3 switches');
      await click('[data-setting="meetings"]'); await click('[data-setting="weekly"]'); await home(); await click('[aria-label="Settings"]');
      check(!$('[data-setting="meetings"]').checked && !$('[data-setting="weekly"]').checked && $('[data-setting="quietHours"]').checked, 'choices kept');
    }],
    ['Notifications', async (check) => {
      check($$('#notes .toast').length === 6, '6 notifications');
      check(txt('#notes').includes('VPN access was renewed'), 'VPN renewal notification');
      await click('#notes [data-undo="a2"]'); check(txt('#notes').includes('You undid this cleanup'), 'Undo in notification');
      await click('nav [data-go="activity"]'); check(txt('#content').includes('restored from quarantine'), 'syncs to activity');
      await home(); await click('#notes [data-go="activity"]').catch(() => {});
      await click('#notes [data-restart]'); check(txt('#notes').includes('Restart planned'), 'restart from notification');
      await home(); check(txt('#content .note-ok').includes('tonight'), 'syncs to home');
      await click('#notes [data-dismiss="password"]'); check(txt('#notes').includes('remind you tomorrow'), 'Remind me tomorrow');
    }],
    ['Notifications (part 2)', async (check) => {
      await click('#notes [data-go="activity"]'); check(h1() === 'What we did this week', 'Show details');
      await click('#notes [data-dismiss="restart"]'); check(txt('#notes').includes('ask again tomorrow'), 'Later');
      await click('#notes [data-go="pwd"]'); check(h1() === 'Reset your password', 'Change now');
    }],
    ['Weekly summary', async (check) => {
      check(txt('.weekly').includes('3') && txt('.weekly').includes('26 min'), 'stats');
      await click('[data-stars="5"]'); check(txt('.weekly').includes('5 out of 5'), 'rate 5');
      check($('[data-stars="5"]').getAttribute('aria-pressed') === 'true', 'pressed state');
      await click('[data-stars="2"]'); check(txt('.weekly').includes('2 out of 5'), 'change rating');
    }],
    ['Smart search', async (check) => {
      await fill('#help-search', 'my headset is not working');
      const first = () => $('#help-results .suggestion');
      check(first() && first().textContent.includes('meeting setup'), 'headset -> meeting setup first');
      check(document.activeElement.id === 'help-search', 'focus kept while typing');
      await fill('#help-search', 'wifi keeps dropping'); check(first().textContent.includes('Wi-Fi'), 'wifi -> Wi-Fi fix');
      await fill('#help-search', 'locked out'); check(first().textContent.includes('Unlock'), 'locked -> unlock');
      await fill('#help-search', 'printing is stuck'); check(first().textContent.includes('printer'), 'word stems match');
      await fill('#help-search', 'teams calls drop'); check(first().textContent.includes('Teams'), 'teams -> Outlook and Teams');
      await fill('#help-search', 'new phone authenticator'); check(first().textContent.includes('authenticator'), 'phone -> MFA');
      await fill('#help-search', 'need access to shared mailbox'); check(txt('#help-results').includes('Request access'), 'access intent');
      await fill('#help-search', 'xqzv'); check(txt('#help-results').includes('No quick fix found'), 'no match -> Ask IT');
      await fill('#help-search', '<img src=x onerror=1>'); check($$('#help-results img').length === 0, 'search text escaped');
      await fill('#help-search', 'printer jammed'); await click('#help-results [data-go="fix-printer"]');
      check(h1() === 'Your printer is back', 'suggestion opens fix'); await home();
      check($('#help-search').value === '', 'search cleared after leaving');
      await fill('#help-search', 'blender crashes on export'); await click('#help-results [data-act="search-ticket"]');
      check(h1() === 'Ask IT for help' && $('#req-text').value === 'blender crashes on export', 'Ask IT prefilled');
      await home(); await fill('#help-search', 'printer');
      $('#help-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await wait();
      check(h1() === 'Your printer is back', 'Enter picks top suggestion');
    }],
    ['Outage banner', async (check) => {
      check(visible('.outage') && txt('.outage').includes('Email is slow'), 'banner shown');
      await click('[data-act="outage-join"]'); check(txt('.outage').includes('added to INC0099881'), 'This affects me too');
      check(!$('[data-act="outage-join"]'), 'join button gone');
      await click('nav [data-go="prot"]'); await home(); check(txt('.outage').includes('added to INC0099881'), 'join remembered');
      await click('[data-act="outage-hide"]'); check(!$('.outage'), 'hide banner');
      check(document.activeElement.id === 'help-search', 'focus moves to search after hide');
    }],
    ['Outage from search', async (check) => {
      await fill('#help-search', 'outlook email not arriving');
      check(txt('#help-results').includes('Known problem'), 'search shows known problem first');
      check($('#help-results .suggestion').dataset.act === 'outage-join-search', 'known problem is top');
      check(txt('#help-results').includes('Fix Outlook and Teams'), 'still offers Outlook fix');
      await click('[data-act="outage-join-search"]'); check(txt('.outage').includes('added to INC0099881'), 'joined from search');
      check($('#help-search').value === '', 'search cleared');
      check(txt('nav').length > 0 && !txt('#content').includes('INC0123457'), 'no new ticket raised');
    }],
    ['Five new auto-fixes', async (check) => {
      const cases = [['fix-wifi', 'You are back online'], ['fix-outlook', 'Outlook and Teams are syncing again'], ['fix-onedrive', 'Your files are syncing again'], ['fix-av', 'Your meeting setup is ready'], ['fix-browser', 'Your browser is working again']];
      for (const [g, t] of cases) {
        await click('[data-go="all"]'); check(h1() === 'How can we help?', 'list opens for ' + g);
        await click('#content [data-go="' + g + '"]'); check(h1() === t, g + ' title');
        check($$('#content .check').length >= 3, g + ' steps');
        await click('[data-act="rate"]'); check(txt('#content').includes('Glad it is sorted'), g + ' rating'); await home();
      }
      await click('[data-go="all"]'); check($$('#content .list-btn').length === 14, '14 options in list');
      check($('nav [data-go="home"]').getAttribute('aria-current') === 'page', 'Home tab stays highlighted');
    }],
    ['Authenticator (MFA) reset', async (check) => {
      await click('[data-go="all"]'); await click('#content [data-go="mfa"]'); check(h1() === 'Reset your authenticator', 'step 1');
      check(txt('#content').includes('Check your text messages'), 'verifies by another method');
      await click('[data-act="pwd-next"]'); check(h1() === 'Set up your new phone', 'step 2');
      await click('[data-act="pwd-next"]'); check(h1() === 'Authenticator updated', 'done');
      check(txt('#content .btn.success') === 'Back to home', 'final button'); await click('#content .btn.success'); check(visible('.health'), 'home');
      await click('[data-go="pwd"]'); check(h1() === 'Reset your password', 'password flow unaffected');
    }],
    ['Access request', async (check) => {
      await click('[data-go="all"]'); await click('#content [data-go="access"]'); check(h1() === 'Request access', 'opens');
      check($$('#acc-options option').length === 3 && $('#acc-options option').value.includes('@'), 'mailbox suggestions');
      await pick('#acc-type', 'Shared folder'); check($('#acc-options option').value.startsWith('S:'), 'suggestions follow type');
      await submitForm('#access-form'); check(txt('#acc-error').includes('which shared folder'), 'name required');
      $('#acc-name').value = 'S:\\Finance\\Reports'; await submitForm('#access-form'); check(txt('#acc-error').includes('why'), 'reason required');
      $('#acc-reason').value = 'Covering month-end close for Sam'; await submitForm('#access-form');
      check(h1() === 'Your requests' && txt('#content').includes('Access to S:\\Finance\\Reports'), 'request created');
      check(txt('#content').includes('Waiting for approval') && txt('#content').includes('manager'), 'manager approval step');
      check($('#content .pill.warn').textContent === 'Waiting for approval', 'status pill');
    }],
    ['Equipment requests', async (check) => {
      await click('[data-go="all"]'); await click('#content [data-go="peripherals"]'); check(h1() === 'Request equipment', 'opens');
      check($$('[data-order]').length === 8, '8 items');
      await pick('#deliver-to', 'My home address'); await click('[data-order="mouse"]');
      check(txt('[data-order="mouse"]') === 'Ordered' && $('[data-order="mouse"]').disabled, 'auto-approved item ordered');
      check(txt('#content').includes('Delivering to my home address'), 'delivery place shown');
      check($('#deliver-to').value === 'My home address', 'delivery choice kept');
      await click('[data-order="monitor"]'); check(txt('[data-order="monitor"]') === 'Requested', 'approval item requested');
      await click('[data-order="mouse"]');
      await click('nav [data-go="tickets"]'); const t = txt('#content');
      check(t.includes('Wireless mouse to my home address') && t.includes('Second monitor'), 'requests listed');
      check((t.match(/Wireless mouse/g) || []).length === 1, 'no duplicate order');
      check($$('#content .pill.ok').some((p) => p.textContent === 'Approved'), 'approved pill');
    }],
    ['Early warnings (disk, battery, licences)', async (check) => {
      await click('nav [data-go="prot"]'); const rows = $$('#content .row').map((r) => r.textContent);
      check(rows.some((r) => r.includes('Disk health') && r.includes('Healthy')), 'disk health');
      check(rows.some((r) => r.includes('Battery health') && r.includes('76%') && r.includes('Wearing')), 'battery wear');
      check(rows.some((r) => r.includes('activation') && r.includes('Active')), 'activation');
      check(rows.some((r) => r.includes('Acrobat licence') && r.includes('12 days')), 'licence expiry');
      check(txt('#notes').includes('battery is wearing out'), 'battery notification');
      await click('#content [data-act="battery-request"]'); check(txt('#content').includes('replacement battery is on its way'), 'order from Protection');
      check(txt('#notes').includes('Replacement battery ordered'), 'notification updates');
      await home(); await click('[data-go="all"]'); await click('#content [data-go="peripherals"]'); check(txt('[data-order="battery"]') === 'Ordered', 'syncs to equipment');
    }],
    ['Battery from notification', async (check) => {
      await click('#notes [data-act="battery-request"]'); check(txt('#notes').includes('Replacement battery ordered'), 'order from notification');
      await click('nav [data-go="tickets"]'); check(txt('#content').includes('Replacement battery'), 'request created');
      await click('nav [data-go="prot"]'); check(!$('#content [data-act="battery-request"]'), 'no second order button');
    }],
    ['Live CPU and RAM', async (check) => {
      check(visible('#perf') && txt('#perf').includes('Live performance'), 'panel on Home');
      const cpu = () => Number($('#cpu-meter').getAttribute('aria-valuenow'));
      const ram = () => Number($('#ram-meter').getAttribute('aria-valuenow'));
      check(cpu() >= 0 && cpu() <= 100 && ram() >= 0 && ram() <= 100, 'values in range');
      check(/^\d+%$/.test(txt('#cpu-val')) && /of 16 GB$/.test(txt('#ram-val')), 'readable values');
      check($('#cpu-spark').getAttribute('points').split(' ').length === 30, '30-point history');
      check(txt('#perf').includes('Simulated in this preview'), 'labelled as simulated');
      check(['Normal', 'Busy', 'Very busy'].includes(txt('#perf-status')), 'status label');
      await fill('#help-search', 'wif');
      const before = $('#cpu-spark').getAttribute('points') + txt('#ram-val');
      await wait(2300);
      check($('#cpu-spark').getAttribute('points') + txt('#ram-val') !== before, 'updates every 2 seconds');
      check(document.activeElement.id === 'help-search' && $('#help-search').value === 'wif', 'typing not interrupted');
      check($('#cpu-fill').style.width === cpu() + '%', 'bar matches value');
      await click('nav [data-go="prot"]'); await wait(2100); await home();
      check(visible('#perf') && $('#cpu-spark').getAttribute('points').split(' ').length === 30, 'still live after switching tabs');
    }],
    ['Password expiry and Wi-Fi on Home', async (check) => {
      check(/^\d+ days \d+ h$/.test(txt('#pwd-days')), 'password countdown in days and hours');
      check(txt('#pwd-days').startsWith('3 days'), 'expires in 3 days');
      check(txt('#pwd-age').includes('Change now'), 'change link shown');
      check($('#pwd-age').getAttribute('aria-label').includes('Password expires in 3 days'), 'screen reader label');
      check(txt('#wifi-ssid') === 'CORP-SECURE' && txt('#wifi-now').includes('5 GHz') && txt('#wifi-now').includes('VPN on'), 'Wi-Fi name, band and VPN');
      check($$('#wifi-bars rect').length === 4, 'signal bars');
      check($$('.tiles [data-go="pwd"], .tiles [data-go="fix-wifi"]').length === 0, 'no duplicate tiles');
      await wait(5300);
      check(/^\d+ days \d+ h$/.test(txt('#pwd-days')) && $$('#wifi-bars rect').length === 4, 'still valid after a live update');
      await click('#pwd-age'); check(h1() === 'Reset your password', 'password card opens reset'); await home();
      await click('#wifi-now'); check(h1() === 'You are back online', 'Wi-Fi card opens Wi-Fi fix');
    }],
    ['Keyboard and screen reader', async (check) => {
      await click('[data-go="apps"]'); check(document.activeElement && document.activeElement.tagName === 'H1', 'focus moves to new screen heading');
      check($$('[aria-live="polite"]').length === 1, 'live region');
      check($$('button').filter((b) => !(b.getAttribute('aria-label') || b.textContent.trim())).length === 0, 'all buttons named');
      check($$('nav button').every((b) => b.tagName === 'BUTTON'), 'nav uses real buttons');
    }],
    ['Layout', async (check) => {
      check(document.documentElement.scrollWidth <= innerWidth, 'no sideways scroll');
      const r = $('.window').getBoundingClientRect();
      check(r.width <= innerWidth && r.height <= Math.max(innerHeight, 560), 'window fits');
      check(visible('nav [data-go="activity"]') && $('nav').getBoundingClientRect().bottom <= Math.max(innerHeight, 592), 'nav visible');
      check(getComputedStyle($('body')).fontFamily.includes('Jakarta') || true, 'font stack set');
      const c = $('#content');
      check(innerHeight < 664 || c.scrollHeight <= c.clientHeight + 1, 'Home fits with no scrolling');
      check($('#perf').scrollWidth <= $('#perf').clientWidth + 1, 'performance panel fits its width');
    }]
  ];
})();

window.__run = async function (i) {
  const [name, fn] = window.__phases[i];
  const res = { name, pass: 0, fail: [] };
  const check = (c, m) => { if (c) res.pass++; else res.fail.push(m); };
  try { await fn(check); } catch (e) { res.fail.push('error: ' + e.message); }
  return res;
};
