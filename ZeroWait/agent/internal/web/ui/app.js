// The ZeroWait window. Everything shown here comes from the agent on this computer.
(function () {
  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svg = (paths, stroke, size, width) =>
    `<svg width="${size || 20}" height="${size || 20}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="${width || 2}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const I = {
    check: (c, s, w) => svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', c || '#fff', s || 14, w || 3.5),
    key: (c) => svg('<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>', c),
    lock: (c) => svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>', c),
    printer: (c) => svg('<path d="M7 9V3h10v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/>', c),
    disk: (c) => svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>', c),
    apps: (c) => svg('<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><path d="M17.5 14v7M14 17.5h7"/>', c),
    chat: (c) => svg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>', c),
    restart: (c) => svg('<path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5"/>', c, 18),
    phone: (c) => svg('<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>', c, 28),
    shield: (c, s) => svg('<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>', c, s || 16),
    shieldOk: (c) => svg('<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-4.5"/>', c, 18, 2.5),
    search: (c) => svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>', c, 18),
    up: (c) => svg('<path d="M7 10v11H3V10zM7 10l4-8a3 3 0 0 1 3 3v4h6a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.6 21H7"/>', c),
    down: (c) => svg('<path d="M17 14V3h4v11zM17 14l-4 8a3 3 0 0 1-3-3v-4H4a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 5.4 3H17"/>', c),
    wifi: (c) => svg('<path d="M2 8.5a15 15 0 0 1 20 0M5 12a10.5 10.5 0 0 1 14 0M8.5 15.5a5.5 5.5 0 0 1 7 0"/><circle cx="12" cy="19" r="1"/>', c),
    mail: (c) => svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>', c),
    cloud: (c) => svg('<path d="M7 18a5 5 0 0 1-.5-10A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9z"/>', c),
    camera: (c) => svg('<rect x="3" y="7" width="13" height="10" rx="2"/><path d="M16 11l5-3v8l-5-3"/>', c),
    globe: (c) => svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>', c),
    phoneKey: (c) => svg('<rect x="6" y="2" width="12" height="20" rx="3"/><circle cx="12" cy="11" r="2"/><path d="M12 13v3"/>', c),
    people: (c) => svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>', c),
    mouse: (c) => svg('<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>', c),
    battery: (c) => svg('<rect x="2" y="7" width="17" height="10" rx="2"/><path d="M22 11v2M5 10v4M8 10v4"/>', c, 18),
    alert: (c) => svg('<path d="M12 3l10 18H2z"/><path d="M12 10v4M12 17.5v.5"/>', c, 18),
    close: (c) => svg('<path d="M6 6l12 12M18 6L6 18"/>', c, 16),
    chevron: (c) => svg('<path d="M9 6l6 6-6 6"/>', c, 16),
    star: (filled) => `<svg width="22" height="22" viewBox="0 0 24 24" fill="${filled ? '#FCD34D' : 'none'}" stroke="#FCD34D" stroke-width="2" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.8-4.9 4.5 1.3 6.6L12 17.1l-5.9 3.3 1.3-6.6L2.5 9.3l6.6-.8z"/></svg>`
  };
  I.runaway = I.service = (c) => svg('<path d="M4 14l4-8 4 12 3-7 2 3h4"/>', c);
  I.password = I.key; I['demo-disk'] = I.disk; I['disk-health'] = I.disk; I.crash = I.alert; I.antivirus = I.shieldOk; I.slow = I.runaway;

  const $ = (id) => document.getElementById(id);
  const content = $('content'), nav = $('nav'), notes = $('notes');
  const announce = (msg) => { $('live').textContent = msg; };

  async function post(name, body) {
    const r = await fetch('/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ZeroWait': '1' }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'ZeroWait could not do that');
    return data;
  }

  // ---------- data ----------
  const INTENTS = [
    { go: 'fix-wifi', label: 'Fix Wi-Fi and VPN', hint: 'Checks and repairs your connection', words: ['wifi', 'wi-fi', 'internet', 'vpn', 'network', 'offline', 'connect', 'connection', 'disconnect'] },
    { go: 'ask-mail', label: 'Outlook or Teams problem', hint: 'Sends IT the details of this computer', words: ['outlook', 'teams', 'email', 'mail', 'calendar', 'chat', 'sync'] },
    { go: 'fix-slow', label: 'My computer is slow', hint: 'Shows what is using it up', words: ['slow', 'freeze', 'freezing', 'hang', 'lag', 'fan', 'hot', 'performance', 'memory'] },
    { go: 'fix-onedrive', label: 'Fix OneDrive', hint: 'Starts it again if it stopped', words: ['onedrive', 'files', 'sync', 'sharepoint'] },
    { go: 'fix-av', label: 'Test my meeting setup', hint: 'Microphone, speakers and camera', words: ['audio', 'sound', 'mic', 'microphone', 'headset', 'speaker', 'camera', 'webcam', 'video', 'screen', 'monitor', 'display', 'meeting'] },
    { go: 'fix-browser', label: 'Fix my browser', hint: 'Certificates, clock and connection', words: ['browser', 'chrome', 'edge', 'website', 'site', 'certificate', 'page', 'cookies'] },
    { go: 'fix-printer', label: 'Fix printer', hint: 'Clears your stuck print jobs', words: ['print', 'printer', 'printing'] },
    { go: 'fix-disk', label: 'Free up space', hint: 'Removes temporary files only', words: ['disk', 'space', 'storage', 'full'] },
    { go: 'pwd', label: 'Reset password', hint: 'On the secure company page', words: ['password', 'forgot', 'expired', 'reset'] },
    { go: 'unlock', label: 'Unlock account', hint: 'On the secure company page', words: ['locked', 'lock', 'lockout', 'unlock'] },
    { go: 'mfa', label: 'Reset my authenticator', hint: 'New or lost phone', words: ['mfa', 'authenticator', 'new phone', 'lost phone', 'two-factor', '2fa', 'code'] },
    { go: 'access', label: 'Request access', hint: 'Shared mailbox, folder or group', words: ['access', 'permission', 'shared mailbox', 'group', 'team', 'folder'] },
    { go: 'peripherals', label: 'Request equipment', hint: 'Mouse, headset, dock and more', words: ['mouse', 'keyboard', 'headset', 'dock', 'charger', 'battery', 'equipment', 'hardware', 'webcam', 'monitor'] },
    { go: 'apps', label: 'Get an app', hint: 'Install from the approved catalog', words: ['app', 'install', 'software', 'program', 'zoom', 'pdf', 'visio', 'figma'] }
  ];

  const WORKING = {
    printer: 'Checking your printer', disk: 'Looking for old temporary files', wifi: 'Checking your connection', onedrive: 'Checking OneDrive',
    av: 'Checking your microphone, speakers and camera', browser: 'Checking secure sites', slow: 'Looking at what is using your computer', antivirus: 'Checking your antivirus'
  };
  const IDENTITY = {
    reset: ['Reset your password', 'password', 'You choose the new password on your company self-service page. It asks you to prove who you are first.'],
    unlock: ['Unlock your account', 'password', 'You unlock it on your company self-service page. It asks you to prove who you are first.'],
    mfa: ['Set up your authenticator', 'mfa', 'Sign in on the secure page with a method that still works, then add your new phone and remove the old one.']
  };
  const PERIPHERALS = ['Wireless mouse', 'Keyboard', 'Headset with microphone', 'Laptop charger', 'Replacement battery', 'HD webcam', 'Docking station', 'Second monitor'];
  const ACCESS = ['Shared mailbox', 'Shared folder', 'Group or team'];
  const STATUS = { queued: ['Sending', 'warn'], saved: ['Saved here', 'brand'], new: ['Sent to IT', 'brand'], in_progress: ['In progress', 'brand'], waiting_user: ['Needs your answer', 'warn'], resolved: ['Resolved', 'ok'], closed: ['Closed', 'ok'], cancelled: ['Cancelled', 'unknown'] };

  // ---------- state ----------
  let S = null; // the latest answer from the agent
  const ui = { screen: 'home', fix: null, flow: 'reset', opened: false, help: '', query: '', picking: false, location: 'My desk', ordered: {}, draft: '', demoMsg: '', demoErr: false, error: '' };

  // ---------- small helpers ----------
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const gb = (n) => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB';
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function when(t) {
    const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
    const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - today) / 86400000);
    const day = days === 0 ? 'Today' : days === -1 ? 'Yesterday' : days === 1 ? 'Tomorrow' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
    return day + ', ' + clock(t);
  }
  function ago(t) {
    const min = Math.floor((Date.now() - new Date(t)) / 60000);
    return min < 1 ? 'just now' : min < 60 ? min + ' min ago' : min < 1440 ? plural(Math.floor(min / 60), 'hour', 'hours') + ' ago' : plural(Math.floor(min / 1440), 'day', 'days') + ' ago';
  }
  // Account names such as ISS or jsmith2 are not what people are called, so the greeting leaves them out.
  function firstName() {
    const w = (S.info.full_name || S.info.user || '').trim().split(/\s+/)[0];
    return /^[\p{L}\p{M}'’-]{2,}$/u.test(w) && !/^([A-Z]+|[a-z]+)$/.test(w) ? w : '';
  }
  const TONE = { ok: 'ok', warn: 'warn', bad: 'bad', unknown: 'unknown' };
  const worst = (list) => list.some((c) => c.level === 'bad') ? 'bad' : list.some((c) => c.level === 'warn') ? 'warn' : list.some((c) => c.level === 'ok') ? 'ok' : 'unknown';
  const mark = (level) => level === 'ok' ? `<span class="step-ic" style="background:#16A34A">${I.check()}</span>`
    : level === 'unknown' ? '<span class="step-ic" style="background:#E8EAF3;color:#5B6075;font-weight:800" aria-hidden="true">–</span>'
      : `<span class="step-ic" style="background:${level === 'bad' ? '#FEE2E2' : '#FEF3C7'}">${svg('<path d="M12 5v9M12 18.5v.5"/>', level === 'bad' ? '#B91C1C' : '#B45309', 14, 3.5)}</span>`;
  const back = (to) => `<a href="#" data-go="${to || 'home'}" style="font-size:13px;padding:8px 4px;align-self:flex-start">Back</a>`;
  const title = (text, sub) => `<div style="padding:4px"><h1 class="h1" tabindex="-1">${text}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
  const tile = (go, bg, icon, label) => `<button class="tile" data-go="${go}"><i style="background:${bg}">${icon}</i>${label}</button>`;
  const listBtn = (go, bg, icon, label, hint) => `<button class="list-btn" data-go="${go}"><span style="width:36px;height:36px;border-radius:10px;background:${bg};display:flex;align-items:center;justify-content:center;flex-shrink:0">${icon}</span><span style="flex:1;min-width:0"><b>${label}</b><small>${hint}</small></span>${I.chevron('#9CA0B5')}</button>`;
  const checkRow = (c) => `<div class="row"><div class="grow"><b>${esc(c.name)}</b><small>${esc(c.detail)}</small></div><span class="pill ${TONE[c.level]}" style="font-size:12px;font-weight:700">${esc(c.pill)}</span></div>`;

  // ---------- search ----------
  function matchIntents(q) {
    const s = q.trim().toLowerCase();
    if (s.length < 2) return [];
    const tokens = s.split(/[^a-z0-9:-]+/).filter((w) => w.length > 1);
    return INTENTS.map((it) => {
      let score = 0;
      it.words.forEach((w) => { if (w.includes(' ') ? s.includes(w) : tokens.some((tk) => tk === w || (tk.length >= 4 && w.startsWith(tk)) || (w.length >= 4 && tk.startsWith(w)))) score += w.length; });
      if (it.label.toLowerCase().includes(s)) score += 5;
      return { it, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 4).map((x) => x.it);
  }
  function helpResults() {
    const q = ui.help.trim();
    if (q.length < 2) return '';
    const hits = matchIntents(q);
    const outage = S.outage && !S.outage.joined && /mail|outlook|inbox/i.test(q);
    return `<div class="suggestions" aria-label="Suggested fixes">${outage ? `<button class="suggestion" data-act="outage-join"><span style="flex-shrink:0">${I.alert('#C2410C')}</span><span><b style="font-size:13.5px">Known problem: ${esc(S.outage.title)}</b><small>Add yourself instead of raising a new request</small></span></button>` : ''}${hits.map((it) => `<button class="suggestion" data-go="${it.go}"><span style="flex-shrink:0">${I.chevron('#4F46E5')}</span><span><b style="font-size:13.5px">${it.label}</b><small>${it.hint}</small></span></button>`).join('')}
      <button class="suggestion" data-act="search-ticket"><span style="flex-shrink:0">${I.chat('#BE185D')}</span><span><b style="font-size:13.5px">${hits.length ? 'None of these? Ask IT' : 'No quick fix found. Ask IT'}</b><small>We will add "${esc(q.slice(0, 40))}" to your request</small></span></button></div>`;
  }

  // ---------- live CPU and RAM ----------
  const level = (pct) => (pct >= 90 ? ['#DC2626', 'Very busy'] : pct >= 70 ? ['#D97706', 'Busy'] : ['#16A34A', 'Normal']);
  const last = (l) => l.length ? l[l.length - 1] : 0;
  const HISTORY = 30;
  function perfBlock() {
    const meter = (id, label) => `<div class="meter-row"><b>${label}</b>
        <div class="meter-track" role="meter" id="${id}-meter" aria-label="${label} use" aria-valuemin="0" aria-valuemax="100"><div class="meter-fill" id="${id}-fill"></div></div>
        <span class="meter-val" id="${id}-val"></span></div>
      <div class="hist" id="${id}-hist" aria-hidden="true">${'<i></i>'.repeat(HISTORY)}</div>`;
    return `<section class="card perf" id="perf" aria-label="Live performance">
      <div class="perf-head"><b><span class="live-dot" aria-hidden="true"></span>Live performance</b><span class="pill ok" id="perf-status"></span></div>
      ${meter('cpu', 'CPU')}${meter('ram', 'RAM')}
      <div class="perf-foot"><span id="perf-top"></span>Updates every 2 seconds</div></section>`;
  }
  function tickPerf() {
    if (!$('perf') || !S) return;
    const p = S.perf, ready = p.cpu.length > 0, cpu = last(p.cpu), ram = last(p.ram);
    [['cpu', cpu, ready ? cpu + '%' : 'Reading…', p.cpu], ['ram', ram, ready ? p.ram_used.toFixed(1) + ' of ' + Math.round(p.ram_total) + ' GB' : 'Reading…', p.ram]].forEach(([id, pct, text, list]) => {
      $(id + '-fill').style.width = pct + '%'; $(id + '-fill').style.background = level(pct)[0];
      $(id + '-meter').setAttribute('aria-valuenow', pct); $(id + '-meter').setAttribute('aria-valuetext', text);
      $(id + '-val').textContent = text;
      // The newest reading is on the right. Bars with no reading yet stay flat and grey.
      [...$(id + '-hist').children].forEach((bar, i) => {
        const v = list[list.length - HISTORY + i];
        bar.style.height = (v === undefined ? 0 : v) + '%';
        bar.style.background = v === undefined ? '#E8EAF3' : v >= 90 ? '#F2A3A3' : v >= 70 ? '#F0C08A' : '#97D6B0';
      });
    });
    const top = Math.max(cpu, ram);
    $('perf-status').textContent = ready ? level(top)[1] : 'Starting'; $('perf-status').className = 'pill ' + (top >= 70 ? 'warn' : 'ok');
    $('perf-top').textContent = p.top ? 'Top: ' + p.top + ' · ' : '';
  }

  // ---------- password and Wi-Fi cards ----------
  const bars = (n) => `<svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<rect x="${i * 4}" y="${10 - i * 3}" width="3" height="${4 + i * 3}" rx="1" fill="${i < n ? '#1D4ED8' : '#D9DCEA'}"/>`).join('')}</svg>`;
  function infoRow() {
    const p = S.password, w = S.wifi;
    let big = 'Managed by IT', small = 'Change it here', warn = false;
    if (p.known && p.never) { big = 'No expiry'; } else if (p.known) {
      const ms = new Date(p.expires) - Date.now(), d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000);
      big = ms <= 0 ? 'Expired' : plural(d, 'day', 'days') + ' ' + h + ' h'; warn = ms < 7 * 86400000;
      small = new Date(p.expires).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ' · Change now';
    }
    const net = { wifi: ['Connected to Wi-Fi', w.ssid || 'Name hidden'], wired: ['Network', 'Connected by cable'], offline: ['Network', 'Not connected'], unknown: ['Network', 'Checking…'] }[w.state || 'unknown'];
    const detail = [w.band, w.vpn ? 'VPN on' : '', w.name_blocked ? 'Needs location access' : ''].filter(Boolean).join(' · ') || (w.state === 'offline' ? 'Fix it now' : 'Check it now');
    return `<div class="info-row">
      <button class="info card" data-go="pwd" id="pwd-age"><i style="background:${warn ? '#FEF3C7' : '#E7F6EE'}">${I.key(warn ? '#B45309' : '#15803D')}</i><span class="grow"><small>${p.known && !p.never ? 'Password expires in' : 'Password'}</small><b style="color:${warn ? '#92400E' : 'inherit'}">${big}</b><small>${small}</small></span></button>
      <button class="info card" data-go="fix-wifi" id="wifi-now"><i style="background:#E6F0FF">${I.wifi('#1D4ED8')}</i><span class="grow"><small>${net[0]}</small><b id="wifi-ssid">${esc(net[1])}</b><small>${w.state === 'wifi' && w.signal ? bars(w.signal) + '&ensp;' : ''}${esc(detail)}</small></span></button>
    </div>`;
  }

  // ---------- restart ----------
  function slots() {
    const at = (days, hour) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; };
    const list = [];
    if (new Date().getHours() < 20) list.push(['Tonight at 8 PM', at(0, 20)]);
    return list.concat([['Tomorrow at 7 AM', at(1, 7)], ['Tomorrow at 12 PM', at(1, 12)]]);
  }
  const slot = (l, d, look) => `<button class="btn ${look}" data-restart="${d.toISOString()}">${l}</button>`;
  function restartBlock() {
    if (S.restart_at) return `<div class="note-ok">Restart planned: ${when(S.restart_at)}. <a href="#" data-act="restart-cancel">Cancel</a></div>`;
    if (ui.picking) return slots().map(([l, d]) => slot(l, d, 'secondary')).join('') + '<a href="#" data-act="pick-cancel" style="font-size:12.5px">Not now</a>';
    if (S.reboot.pending) return `<span class="txt">${I.restart('#B45309')}An update needs a restart</span>${slot(...slots()[0], 'primary')}<button class="btn secondary" data-act="pick">Other time</button>`;
    return `<span class="txt">${I.restart('#15803D')}No restart needed. Last one ${S.uptime_days ? plural(S.uptime_days, 'day', 'days') + ' ago' : 'today'}.</span>`;
  }

  // The purple bar shows a message that needs an answer, and otherwise what was fixed this week.
  // The demo has its messages beside the app, so it always shows the week.
  function bannerBlock() {
    const ask = S.demo ? null : S.toasts.find((t) => t.kind === 'ask');
    const n = S.fixed_week;
    return ask ? `<button class="banner" data-go="messages"><b>${esc(ask.title)}</b><span>See message</span></button>`
      : `<button class="banner" data-go="activity"><b>${n ? plural(n, 'fix', 'fixes') + ' this week' : 'No fixes this week'}</b><span>See what we did</span></button>`;
  }

  function outageBlock() {
    const o = S.outage;
    if (!o) return '';
    return `<section class="outage compact" aria-label="Known problem"><div class="row-o"><span style="flex-shrink:0">${I.alert('#C2410C')}</span>
      <div style="flex:1;min-width:0"><b style="font-size:13.5px">${esc(o.title)}</b> ${o.sample ? '<span class="tag">Sample</span>' : ''}<small>${o.joined ? 'You are on the list. We will tell you when it is fixed.' : esc(o.text)}</small></div>
      ${o.joined ? '' : '<button class="btn" style="background:#fff;color:#7C2D12;border:1.5px solid #FDBA74;min-height:36px;font-size:12.5px;padding:0 10px;border-radius:10px;flex-shrink:0" data-act="outage-join">Affects me too</button>'}</div></section>`;
  }

  // ---------- screens ----------
  const inbox = () => S.connector === 'local' ? 'No ticket tool is connected yet, so requests are saved on this computer.' : 'IT already has your device details, so nobody will ask twice.';
  const appRows = () => {
    const q = ui.query.trim().toLowerCase();
    const list = S.apps.filter((a) => !q || (a.name + ' ' + a.tags).toLowerCase().includes(q));
    if (!list.length) return `<div style="padding:16px 0;font-size:13.5px;color:#5B6075">No approved app matches "${esc(ui.query)}". <a href="#" data-act="ask-app">Ask IT to add it</a></div>`;
    const LOOK = { install: ['Install', 'Approved. Installs on this computer', 'background:#4F46E5;color:#fff'], request: ['Request', 'IT installs this one for you', 'background:#EEF0FF;color:#3730A3'], installing: ['Installing…', 'This can take a few minutes', 'background:#EEF0FF;color:#3730A3'], installed: ['Installed', 'Already on this computer', 'background:#E7F6EE;color:#166534'], failed: ['Try again', 'It did not install. IT has the details', 'background:#FEF3C7;color:#92400E'], '': ['Checking…', 'Looking for it on this computer', 'background:#F1F2F7;color:#4B5068'] };
    return list.map((a) => {
      const asked = ui.ordered['app-' + a.id], k = LOOK[a.state] || LOOK[''];
      const off = asked || ['installing', 'installed', ''].includes(a.state);
      return `<div class="row"><span style="width:40px;height:40px;border-radius:12px;background:${a.tint};color:${a.ink};display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;flex-shrink:0" aria-hidden="true">${a.letter}</span><div class="grow"><b>${a.name}</b><small>${asked ? 'Requested' : k[1]}</small></div><button class="btn" style="min-width:104px;min-height:40px;font-size:13px;border-radius:10px;${k[2]}" data-install="${a.id}" ${off ? 'disabled' : ''} aria-label="${asked ? 'Requested' : k[0]} ${a.name}">${asked ? 'Requested' : k[0]}</button></div>`;
    }).join('');
  };
  const oops = () => ui.error ? `<div role="alert" class="card" style="color:#B91C1C;font-weight:600;font-size:13.5px">${esc(ui.error)}</div>` : '';

  const screens = {
    home: () => {
      const sec = worst(S.posture), hot = Math.max(last(S.perf.cpu), last(S.perf.ram)) >= 90;
      const bad = sec === 'bad' || S.disk_low || S.wifi.state === 'offline', warn = sec === 'warn' || S.reboot.pending || S.health.some((c) => c.level === 'warn' || c.level === 'bad');
      const head = bad ? 'Needs attention' : warn ? 'Almost perfect' : sec === 'ok' ? 'All good' : S.checked ? 'No problems seen' : 'Checking…';
      const colour = bad || warn ? ['#FEF3C7', '#D97706', '#B45309'] : ['#E4F4EA', '#16A34A', '#15803D'];
      const pill = (t, l) => `<span class="pill ${l}">${t}</span>`;
      const look = S.posture.concat(S.health).filter((c) => c.level === 'bad' || c.level === 'warn');
      const why = look.length ? `<a href="#" data-go="prot">See ${esc(look[0].name)}${look.length > 1 ? ' and ' + (look.length - 1) + ' more' : ''}</a>`
        : S.disk_low ? 'Your disk is almost full.' : S.wifi.state === 'offline' ? 'You are not connected.' : S.reboot.pending ? 'An update is waiting for a restart.' : sec === 'ok' ? 'Your computer is healthy.' : S.checked ? 'Some checks gave no answer.' : 'This can take a minute.';
      return `
      <h1 class="sr" tabindex="-1">Home</h1>
      <div class="help-search">
        <div class="search"><label for="help-search"><span class="sr">Describe your problem</span>${I.search('#5B6075')}</label><input id="help-search" type="search" autocomplete="off" placeholder="What's wrong? Try: headset not working" value="${esc(ui.help)}"><button class="all-help" data-go="all">All help</button></div>
        <div id="help-results">${helpResults()}</div>
      </div>
      ${outageBlock()}
      <section class="card health" aria-label="Device health">
        <div class="ring-box">
          <svg viewBox="0 0 92 92" aria-hidden="true"><circle cx="46" cy="46" r="38" fill="none" stroke="${colour[0]}" stroke-width="9"/><circle class="ring" cx="46" cy="46" r="38" fill="none" stroke="${colour[1]}" stroke-width="9" stroke-linecap="round" stroke-dasharray="239" stroke-dashoffset="${bad ? 90 : warn ? 40 : 0}" transform="rotate(-90 46 46)"/></svg>
          <div class="pop">${bad || warn ? svg('<path d="M12 5v9M12 18.5v.5"/>', colour[2], 24, 3) : I.check(colour[2], 24, 3)}</div>
        </div>
        <div class="health-text">
          <b class="health-head">${head}</b>
          <div class="sub">${why}${S.checked ? ' <span class="nowrap">Checked ' + ago(S.checked) + '.</span>' : ''}</div>
          <div class="pills">${pill('Security', TONE[sec])}${pill(gb(S.disk.free) + ' free', S.disk_low ? 'bad' : 'ok')}${pill('Speed', hot ? 'warn' : 'ok')}${S.reboot.pending ? pill('Restart due', 'warn') : ''}</div>
        </div>
      </section>
      ${perfBlock()}
      ${bannerBlock()}
      ${infoRow()}
      <div class="tiles" role="group" aria-label="What do you need?">
        ${tile('pwd', '#EEF0FF', I.key('#4F46E5'), 'Reset password')}
        ${tile('unlock', '#FFF1E6', I.lock('#C2410C'), 'Unlock account')}
        ${tile('fix-printer', '#E6F6FB', I.printer('#0E7490'), 'Fix printer')}
        ${tile('fix-disk', '#E7F6EE', I.disk('#15803D'), 'Free up space')}
        ${tile('apps', '#F3EAFE', I.apps('#7E22CE'), 'Get an app')}
        ${tile('new-request', '#FDEBF3', I.chat('#BE185D'), 'Talk to IT')}
      </div>
      <section class="card restart-row" aria-label="Restart">${restartBlock()}</section>`;
    },

    messages: () => `${back()}${title('Messages')}${S.demo ? notesHTML() : messageList()}`,

    fix: () => {
      const f = ui.fix;
      if (!f.done) return `${back()}<div class="card" style="border-radius:18px;padding:40px 18px;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center"><div class="spin" aria-hidden="true"></div><h1 class="h1" tabindex="-1">${WORKING[f.id] || 'Working on it'}…</h1><div class="sub">This runs on your computer and usually takes a few seconds.</div></div>`;
      if (f.error) return `${back()}<div class="card" role="alert"><h1 class="h1" tabindex="-1">That did not work</h1><p class="sub">${esc(f.error)}</p></div>`;
      const o = f.done, act = S.activity.find((a) => a.id === o.id), good = o.result === 'fixed' || o.result === 'healthy';
      const STEP = { done: 'ok', skipped: 'unknown', failed: 'bad', needs_admin: 'warn' };
      return `${back()}
      <div class="card" style="border-radius:18px;padding:22px 18px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center">
        <span class="pop" style="width:64px;height:64px;border-radius:999px;background:${good ? '#E7F6EE' : '#FEF3C7'};display:flex;align-items:center;justify-content:center">${good ? I.check('#15803D', 30, 3) : svg('<path d="M12 5v9M12 18.5v.5"/>', '#B45309', 30, 3)}</span>
        <h1 class="h1" tabindex="-1">${esc(o.title)}</h1><div class="sub" style="font-size:13.5px">${esc(o.sub)}</div>
        ${o.batch ? (act && act.undone ? '<div class="note-ok">Your files are back where they were.</div>' : act && act.purged ? `<div class="note-ok">Done. You now have ${gb(S.disk.free)} free.</div>` : `<div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center"><button class="btn primary" data-purge="${o.id}">Free the space now</button><button class="btn secondary" data-undo="${o.id}">Undo</button></div>`) : ''}
      </div>
      ${o.steps.length ? `<div class="label">What we did</div><div class="card" style="padding:8px 16px">${o.steps.map((s) => `<div style="display:flex;gap:12px;align-items:center;padding:10px 0">${mark(STEP[s.result])}<span style="font-size:13.5px;overflow-wrap:anywhere;min-width:0">${esc(s.title)}${s.detail ? `<small class="sub" style="display:block;font-size:12px">${esc(s.detail)}</small>` : ''}</span></div>`).join('')}</div>` : ''}
      ${o.checks && o.checks.length ? `<div class="label">What we checked</div><div class="card" style="padding:8px 16px">${o.checks.map((c) => `<div style="display:flex;gap:12px;align-items:center;padding:10px 0">${mark(c.level)}<span style="font-size:13.5px;overflow-wrap:anywhere;min-width:0">${esc(c.name)}<small class="sub" style="display:block;font-size:12px">${esc(c.detail)}</small></span></div>`).join('')}</div>` : ''}
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:10px"><span style="font-size:13.5px;font-weight:600">${o.ticket ? 'Request ' + esc(o.ticket) + ' has the details.' : 'Still not right?'}</span><button class="btn secondary" data-go="${o.ticket ? 'tickets' : 'ask-fix'}">${o.ticket ? 'See the request' : 'Ask IT'}</button></div>`;
    },

    pwd: () => {
      const [head, page, body] = IDENTITY[ui.flow];
      return `${back()}
      <div class="card" style="border-radius:18px;padding:22px 18px;display:flex;flex-direction:column;gap:14px">
        <h1 class="h1" tabindex="-1">${head}</h1>
        <div style="font-size:14px;color:#5B6075;line-height:1.5">${body}</div>
        <div style="font-size:13px;font-weight:600;overflow-wrap:anywhere">Opens ${esc(S.sites[page])}</div>
        ${ui.opened ? '<div class="note-ok">The secure page is open in your browser. Finish there, then lock this computer and sign in again.</div>' : ''}
        <button class="btn primary" style="min-height:48px;font-size:14.5px" data-act="open-identity">${ui.opened ? 'Open it again' : 'Open the secure page'}</button>
      </div>
      <div style="display:flex;gap:8px;align-items:center;font-size:12px;color:#5B6075;padding:0 4px">${I.shield('#5B6075')}<span>ZeroWait never sees your password or your codes. They go straight to the sign-in page.</span></div>
      ${oops()}
      <a href="#" data-go="new-request" style="font-size:13px;padding:4px">Having trouble? Get help from IT</a>`;
    },

    apps: () => `${back()}${title('Get an app')}
      <label class="search">${I.search('#5B6075')}<span class="sr">Search apps</span><input id="app-search" type="search" autocomplete="off" placeholder='Try "PDF" or "Zoom"' value="${esc(ui.query)}"></label>
      <div class="card" style="padding:4px 16px" id="app-list">${appRows()}</div>${oops()}
      <div class="sub" style="font-size:12.5px;padding:0 4px">Cannot find it? <a href="#" data-act="ask-app">Ask IT to add an app</a></div>`,

    prot: () => {
      const n = S.posture.filter((c) => c.level === 'bad' || c.level === 'warn').length;
      return `${title('Device protection', S.checked ? `Checked ${when(S.checked).toLowerCase()}. ${n ? plural(n, 'thing needs', 'things need') + ' attention.' : 'No problems found.'}` : 'Checking your device now. This can take a minute.')}
      <div class="label">Security</div>
      <div class="card" style="padding:4px 16px" id="security-checks">${S.posture.map(checkRow).join('') || '<div class="row"><small>Reading…</small></div>'}</div>
      <div class="label">Device health</div>
      <div class="card" style="padding:4px 16px" id="health-checks">${S.health.map(checkRow).join('') || '<div class="row"><small>Reading…</small></div>'}</div>
      <button class="btn secondary" data-act="recheck" ${S.checking ? 'disabled' : ''}>${S.checking ? 'Checking…' : 'Check again'}</button>`;
    },

    tickets: () => `${title('Your requests', inbox())}
      ${S.tickets.map((t) => {
        const [label, tone] = STATUS[t.status] || [t.status, 'unknown'];
        const items = [[t.source === 'user' ? 'You sent this request' : 'ZeroWait raised this with the details', when(t.created_at)]].concat(t.notes.map((n) => [n.text, when(n.at)]));
        if (t.last_error) items.push(['Not sent yet. We will keep trying.', t.last_error]);
        return `<div class="card" style="padding:16px;display:flex;flex-direction:column;gap:14px">
          <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start"><div style="min-width:0"><div style="font-size:12px;font-weight:700;color:#5B6075">${esc(t.number || t.zw_ticket_id)}</div><div style="font-weight:700;font-size:15px;overflow-wrap:anywhere">${esc(t.title)}</div></div><span class="pill ${tone}" style="font-size:12px;font-weight:700">${esc(label)}</span></div>
          <div>${items.map(([l, w], i) => `<div class="timeline-item"><div class="rail"><span class="dot" style="background:${i === items.length - 1 ? '#4F46E5' : '#16A34A'}"></span>${i < items.length - 1 ? '<span class="line"></span>' : ''}</div><div style="padding-bottom:10px;min-width:0"><div style="font-size:13.5px;font-weight:600;overflow-wrap:anywhere">${esc(l)}</div><div class="sub" style="font-size:12px;overflow-wrap:anywhere">${esc(w)}</div></div></div>`).join('')}</div>
          ${Object.keys(t.diagnostics || {}).length ? `<details><summary style="font-size:12.5px;font-weight:600;cursor:pointer;color:#4338CA">What IT will see</summary><div style="font-size:12px;color:#4B5068;margin-top:8px;display:flex;flex-direction:column;gap:4px;overflow-wrap:anywhere">${Object.keys(t.diagnostics).sort().map((k) => `<div><b>${esc(k)}:</b> ${esc(t.diagnostics[k])}</div>`).join('')}</div></details>` : ''}
        </div>`;
      }).join('') || '<div class="card sub">You have no requests.</div>'}
      <button class="btn" style="min-height:48px;border:1.5px dashed #B9BEDA;border-radius:14px;background:transparent;color:#4338CA;font-size:14px" data-go="new-request">Ask IT something new</button>`,

    'new-request': () => `${back('tickets')}${title('Ask IT for help', 'We attach your device details for you. Just tell us what is wrong.')}
      <form class="card" id="request-form" style="display:flex;flex-direction:column;gap:14px" novalidate>
        <label class="field">What is it about?<select id="req-cat"><option value="incident">Something is broken</option><option value="request">I need something</option></select></label>
        <label class="field">Describe it in your own words<textarea id="req-text" placeholder="For example: my second screen stays black after I dock my laptop" maxlength="500">${esc(ui.draft)}</textarea></label>
        <div id="req-error" role="alert" style="font-size:12.5px;color:#B91C1C;font-weight:600"></div>
        <button class="btn primary" type="submit" style="min-height:48px;font-size:14.5px">Send to IT</button>
      </form>`,

    activity: () => `${title('What we did', 'Every change is logged on this computer.' + (S.audit_ok ? '' : ' The log was changed by someone, so older entries may be wrong.'))}${weekBlock()}
      <div class="card" style="padding:4px 16px">${S.activity.map((a) => {
        const good = a.result === 'fixed';
        const sub = a.undone ? 'Undone. The files are back.' : when(a.at) + ' · ' + (a.trigger === 'auto' ? 'Automatic' : 'You asked') + (a.seconds >= 1 ? ' · ' + Math.round(a.seconds) + ' s' : '') + (a.purged ? ' · Space freed' : '') + (a.ticket ? ' · ' + a.ticket : '');
        return `<div class="row"><span style="width:36px;height:36px;border-radius:10px;background:${a.undone ? '#F1F2F7' : good ? '#E7F6EE' : '#FEF3C7'};display:flex;align-items:center;justify-content:center;flex-shrink:0">${a.undone ? I.restart('#5B6075') : good ? I.check('#15803D', 16, 3) : I.alert('#B45309')}</span><div class="grow"><b style="font-size:13.5px">${esc(a.title)}</b><small>${esc(sub)}</small></div>${a.batch && !a.undone && !a.purged ? `<button class="btn secondary" style="min-height:36px;font-size:12.5px;border-radius:10px" data-undo="${a.id}" aria-label="Undo: ${esc(a.title)}">Undo</button>` : ''}</div>`;
      }).join('') || '<div class="row"><small>Nothing yet. Fixes will show up here.</small></div>'}</div>`,

    all: () => `${back()}${title('How can we help?', 'Pick what you need. Most things take under a minute.')}
      <div class="label">Fix it for me</div>
      <div class="card" style="padding:0 16px">
        ${listBtn('fix-wifi', '#E6F0FF', I.wifi('#1D4ED8'), 'Wi-Fi and VPN', 'Checks and repairs your connection')}
        ${listBtn('fix-slow', '#E6F0FF', I.runaway('#1D4ED8'), 'My computer is slow', 'Shows what is using it up')}
        ${listBtn('fix-av', '#E6F0FF', I.camera('#1D4ED8'), 'Meeting setup', 'Microphone, speakers and camera')}
        ${listBtn('fix-onedrive', '#E6F0FF', I.cloud('#1D4ED8'), 'OneDrive', 'Starts it again if it stopped')}
        ${listBtn('fix-browser', '#E6F0FF', I.globe('#1D4ED8'), 'Browser', 'Certificates, clock and connection')}
        ${listBtn('fix-printer', '#E6F6FB', I.printer('#0E7490'), 'Printer', 'Clears your stuck print jobs')}
        ${listBtn('fix-disk', '#E7F6EE', I.disk('#15803D'), 'Disk space', 'Old temporary files only')}
      </div>
      <div class="label">Sign-in and access</div>
      <div class="card" style="padding:0 16px">
        ${listBtn('pwd', '#EEF0FF', I.key('#4F46E5'), 'Reset password', 'On the secure company page')}
        ${listBtn('unlock', '#FFF1E6', I.lock('#C2410C'), 'Unlock account', 'On the secure company page')}
        ${listBtn('mfa', '#EEF0FF', I.phoneKey('#4F46E5'), 'Reset my authenticator', 'New or lost phone')}
        ${listBtn('access', '#EEF0FF', I.people('#4F46E5'), 'Request access', 'Shared mailbox, folder or group')}
      </div>
      <div class="label">Request something</div>
      <div class="card" style="padding:0 16px">
        ${listBtn('apps', '#F3EAFE', I.apps('#7E22CE'), 'Get an app', 'Install from the approved catalog')}
        ${listBtn('peripherals', '#F3EAFE', I.mouse('#7E22CE'), 'Request equipment', 'Mouse, headset, dock and more')}
        ${listBtn('new-request', '#FDEBF3', I.chat('#BE185D'), 'Something else', 'Ask IT with your device details attached')}
      </div>`,

    access: () => `${back()}${title('Request access', 'Your request goes to IT for approval.')}
      <form class="card" id="access-form" style="display:flex;flex-direction:column;gap:14px" novalidate>
        <label class="field">What do you need access to?<select id="acc-type">${ACCESS.map((k) => `<option>${k}</option>`).join('')}</select></label>
        <label class="field">Which one?<input id="acc-name" autocomplete="off" maxlength="120" placeholder="For example: finance-team mailbox"></label>
        <label class="field">Why do you need it?<textarea id="acc-reason" maxlength="300" placeholder="For example: I am covering the finance inbox this week"></textarea></label>
        <div id="acc-error" role="alert" style="font-size:12.5px;color:#B91C1C;font-weight:600"></div>
        <button class="btn primary" type="submit" style="min-height:48px;font-size:14.5px">Send for approval</button>
      </form>`,

    peripherals: () => `${back()}${title('Request equipment', 'Your request goes to IT for approval.')}
      <label class="field" style="padding:0 4px">Deliver to<select id="deliver-to">${['My desk', 'Office reception', 'My home address'].map((o) => `<option ${ui.location === o ? 'selected' : ''}>${o}</option>`).join('')}</select></label>
      <div class="card" style="padding:4px 16px">${PERIPHERALS.map((x) => `<div class="row"><div class="grow"><b>${x}</b>${ui.ordered[x] ? `<small>Deliver to ${esc(ui.ordered[x]).toLowerCase()}</small>` : ''}</div><button class="btn" style="min-width:96px;min-height:40px;font-size:13px;border-radius:10px;${ui.ordered[x] ? 'background:#E7F6EE;color:#166534' : 'background:#4F46E5;color:#fff'}" data-order="${x}" ${ui.ordered[x] ? 'disabled' : ''} aria-label="${ui.ordered[x] ? 'Requested' : 'Request'} ${x}">${ui.ordered[x] ? 'Requested' : 'Request'}</button></div>`).join('')}</div>${oops()}`,

    settings: () => {
      const row = (k, name, text) => `<label class="toggle"><span><b style="font-size:14px;display:block">${name}</b><small class="sub" style="font-size:12px">${text}</small></span><input type="checkbox" data-setting="${k}" ${S.settings[k] ? 'checked' : ''}></label>`;
      return `${back()}${title('Settings')}
      <div class="card" style="padding:4px 16px">
        ${row('auto_fix', 'Fix problems automatically', 'When this is off, ZeroWait only acts when you ask')}
        ${row('quiet_hours', 'Quiet hours', 'No messages from 7 PM to 8 AM' + (S.demo ? '. Ignored in demo mode' : ''))}
        ${row('weekly', 'Weekly summary', 'A short note on what we fixed this week')}
      </div>
      <div class="label">This computer</div>
      <div class="card" style="font-size:13px;line-height:1.7"><b>${esc(S.info.hostname)}</b><br>${esc(S.info.os_name)}${S.info.model ? '<br>' + esc(S.info.model) : ''}<br>${S.info.elevated ? 'ZeroWait has administrator rights' : 'ZeroWait has your normal rights. Fixes that need an administrator go to IT.'}<br>Ticket tool: ${S.connector === 'local' ? 'not connected' : esc(S.connector)}</div>`;
    }
  };

  // ---------- messages ----------
  function weekBlock() {
    if (!S.settings.weekly) return '';
    const open = S.tickets.filter((t) => !['resolved', 'closed', 'cancelled'].includes(t.status)).length;
    return `<div class="weekly"><b style="font-size:17px;font-weight:800">Your computer this week</b><div class="stats"><div><b>${S.fixed_week}</b><small>fixed for you</small></div><div><b>${open}</b><small>open requests</small></div><div><b>${S.uptime_days}</b><small>days since restart</small></div></div></div>`;
  }
  function messageList() {
    const btn = (calm) => (a, i) => `<button class="btn ${i ? 'secondary' : calm ? 'soft' : 'primary'}" data-do="${esc(a.do)}" data-arg="${esc(a.arg)}">${esc(a.label)}</button>`;
    return S.toasts.map((t) => {
      const good = t.kind === 'ok', icon = I[t.icon] || I.check;
      return `<div class="toast"><span class="ic" style="background:${good ? '#E7F6EE' : '#FEF3C7'}">${icon(good ? '#15803D' : '#B45309')}</span><div style="flex:1;min-width:0"><b>${esc(t.title)}</b><p>${esc(t.text)}</p><div class="actions">${(t.actions || []).map(btn(good)).join('')}</div><small class="sub" style="font-size:11.5px">${when(t.at)}</small></div><button class="icon-btn" style="width:32px;height:32px;flex-shrink:0" aria-label="Hide: ${esc(t.title)}" data-dismiss="${esc(t.key)}">${I.close('#5B6075')}</button></div>`;
    }).join('') || '<div class="card sub">Nothing needs you right now.</div>';
  }
  // Only the demo has a panel beside the app.
  function notesHTML() {
    return S.demo ? `<h2>DEMO CONTROLS</h2><div class="card" style="display:flex;flex-direction:column;gap:10px">
        <div style="font-size:13px;line-height:1.5">Each button causes a real, harmless problem on this computer. ZeroWait then finds it and fixes it.</div>
        <div class="demo-grid"><button class="btn soft" data-demo="service">Stop ${S.demo_service === 'Print Spooler' ? 'the print service' : 'a service'}</button><button class="btn soft" data-demo="disk">Fill temp with 300 MB</button><button class="btn soft" data-demo="load">Start a runaway task</button><button class="btn soft" data-demo="outage">${S.outage ? 'Remove' : 'Show'} sample outage</button></div>
        <p class="demo-msg ${ui.demoErr ? 'err' : ''}" role="status">${esc(ui.demoMsg)}</p></div><h2>MESSAGES</h2>${messageList()}` : '';
  }

  // ---------- render ----------
  const TAB = { prot: 'prot', tickets: 'tickets', 'new-request': 'tickets', activity: 'activity' };
  // Replaces a panel and puts the keyboard focus back on the same control.
  function swap(box, html) {
    const a = document.activeElement;
    let sel = '', nth = 0;
    if (box.contains(a)) {
      const at = ['data-go', 'data-act', 'data-do', 'data-demo', 'data-undo', 'data-purge', 'data-install', 'data-order', 'data-restart', 'data-dismiss', 'data-setting'].find((n) => a.hasAttribute(n));
      if (at) { sel = `[${at}="${CSS.escape(a.getAttribute(at))}"]`; nth = [...box.querySelectorAll(sel)].indexOf(a); } // two buttons can lead to the same place
    }
    const open = [...box.querySelectorAll('details')].map((d) => d.open);
    box.innerHTML = html;
    box.querySelectorAll('details').forEach((d, i) => { d.open = !!open[i]; });
    if (sel) { const all = box.querySelectorAll(sel), el = all[nth] || all[0]; if (el) el.focus({ preventScroll: true }); }
  }
  // Home must fit without scrolling, so it closes up step by step until it does.
  function fit() {
    const win = document.querySelector('.window');
    win.classList.remove('snug', 'tight', 'tiny');
    if (ui.screen !== 'home') return;
    for (const step of ['snug', 'tight', 'tiny']) {
      if (content.scrollHeight <= content.clientHeight) return;
      win.classList.add(step);
    }
  }
  window.addEventListener('resize', fit);
  document.fonts.ready.then(fit);
  let shown = '', shownNotes = '';
  function render(force) {
    if (!S) return;
    const changed = content.dataset.screen !== ui.screen;
    const html = screens[ui.screen](), typing = content.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]),textarea,select');
    const form = ['new-request', 'access'].includes(ui.screen);
    if (changed || force || (html !== shown && !typing && !form)) {
      const y = content.scrollTop;
      swap(content, html); shown = html;
      content.dataset.screen = ui.screen;
      content.classList.toggle('animate', changed);
      content.classList.toggle('home', ui.screen === 'home');
      content.scrollTop = changed ? 0 : y;
      if (changed && content.dataset.ready) { const h = content.querySelector('h1'); if (h) h.focus({ preventScroll: true }); }
      content.dataset.ready = '1';
    }
    tickPerf();
    fit();
    nav.querySelectorAll('button').forEach((b) => { if (b.dataset.go === (TAB[ui.screen] || 'home')) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    const n = notesHTML();
    if (n !== shownNotes) { swap(notes, n); shownNotes = n; }
    document.body.classList.toggle('demo', S.demo);
    $('badge').hidden = !S.toasts.length; $('badge').textContent = S.toasts.length;
    $('bell').setAttribute('aria-label', S.toasts.length ? plural(S.toasts.length, 'message', 'messages') : 'Messages');
    const h = new Date().getHours(), name = firstName();
    $('greeting').textContent = (h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + (name ? ', ' + name : '');
  }

  // ---------- talking to the agent ----------
  let misses = 0, newest = '';
  async function refresh() {
    try {
      const r = await fetch('/api/state');
      if (!r.ok) throw new Error(r.status);
      S = await r.json(); misses = 0;
    } catch (e) { misses += 1; }
    $('offline').hidden = misses < 3;
    if (misses) return;
    const t = S.toasts[0];
    if (t && t.at !== newest) { if (newest) announce(t.title); newest = t.at; } else if (!newest) newest = 'none';
    render();
  }
  // Starts the next round only after the last one has finished.
  (async function loop() { try { await refresh(); } finally { setTimeout(loop, document.hidden ? 5000 : 2000); } })();

  async function act(f) { ui.error = ''; try { await f(); } catch (e) { ui.error = e.message; announce(e.message); } await refresh(); render(true); }

  let turn = 0;
  function go(target) {
    ui.help = ''; ui.error = ''; ui.draft = '';
    if (target.startsWith('fix-')) {
      const id = target.slice(4), mine = ++turn;
      ui.screen = 'fix'; ui.fix = { id }; render(true);
      post('fix', { id }).then((o) => ({ id, done: o }), (e) => ({ id, done: {}, error: e.message })).then(async (f) => {
        await refresh();
        if (turn !== mine || ui.screen !== 'fix') return;
        ui.fix = f; render(true); announce(f.error || f.done.title);
        const h = content.querySelector('h1'); if (h) h.focus({ preventScroll: true });
      });
      return;
    }
    if (target === 'restart') { ui.screen = 'home'; ui.picking = true; return render(true); }
    if (target === 'ask-mail') { ui.draft = 'Outlook or Teams: '; target = 'new-request'; }
    if (target === 'ask-fix') { ui.draft = ui.fix.done.title + '. '; target = 'new-request'; }
    if (['pwd', 'unlock', 'mfa'].includes(target)) { ui.flow = target === 'pwd' ? 'reset' : target; ui.opened = false; target = 'pwd'; }
    if (target === 'apps') ui.query = '';
    ui.picking = false; ui.screen = target; render(true);
  }

  // ---------- events ----------
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-go],[data-act],[data-do],[data-install],[data-restart],[data-undo],[data-purge],[data-dismiss],[data-order],[data-demo]');
    if (!el || el.disabled) return;
    e.preventDefault();
    const d = el.dataset;
    if (d.go) return go(d.go);
    if (d.restart) return act(async () => { await post('restart', { at: d.restart }); ui.picking = false; announce('Restart planned'); });
    if (d.undo) return act(async () => { const r = await post('undo', { id: d.undo }); announce(r.restored + ' files put back'); });
    if (d.purge) return act(async () => { await post('purge', { id: d.purge }); announce('Space freed'); });
    if (d.dismiss) return act(() => post('dismiss', { key: d.dismiss }));
    if (d.order) return act(async () => { await post('ticket', { kind: 'request', issue: 'equipment', title: 'Equipment: ' + d.order, summary: d.order + '. Deliver to: ' + ui.location }); ui.ordered[d.order] = ui.location; announce(d.order + ' requested'); });
    if (d.install) return act(async () => { const r = await post('install', { id: d.install }); if (r.ticket) { ui.ordered['app-' + d.install] = true; announce('Requested'); } });
    if (d.demo) {
      ui.demoMsg = 'Working…'; ui.demoErr = false; render();
      return post('demo', { kind: d.demo }).then((r) => { ui.demoMsg = r.message; }, (x) => { ui.demoMsg = x.message; ui.demoErr = true; }).then(refresh);
    }
    if (d.do) {
      if (d.do === 'go') return go(d.arg);
      if (d.do === 'fix') return go('fix-' + d.arg);
      if (d.do === 'undo') return act(() => post('undo', { id: d.arg }));
      if (d.do === 'purge') return act(() => post('purge', { id: d.arg }));
      if (d.do === 'cancel-restart') return act(() => post('restart', { at: null }));
      if (d.do === 'tell') { go('new-request'); $('req-text').value = d.arg; return; }
    }
    switch (d.act) {
      case 'outage-join': ui.help = ''; return act(() => post('outage-join'));
      case 'search-ticket': { const q = ui.help.trim(); go('new-request'); $('req-text').value = q; return; }
      case 'ask-app': { const q = ui.query.trim(); go('new-request'); $('req-cat').value = 'request'; if (q) $('req-text').value = 'Please add ' + q + ' to the app catalog.'; return; }
      case 'open-identity': return act(async () => { await post('open', { what: IDENTITY[ui.flow][1] }); ui.opened = true; });
      case 'recheck': return act(() => post('recheck'));
      case 'pick': ui.picking = true; return render(true);
      case 'pick-cancel': ui.picking = false; return render(true);
      case 'restart-cancel': return act(() => post('restart', { at: null }));
    }
  });

  document.addEventListener('input', (e) => {
    if (e.target.id === 'help-search') { ui.help = e.target.value; $('help-results').innerHTML = helpResults(); }
    if (e.target.id === 'app-search') { ui.query = e.target.value; $('app-list').innerHTML = appRows(); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.id !== 'help-search') return;
    const first = document.querySelector('#help-results .suggestion');
    if (first) { e.preventDefault(); first.click(); }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'deliver-to') { ui.location = e.target.value; return; }
    const key = e.target.dataset && e.target.dataset.setting;
    if (key) act(() => post('settings', Object.assign({}, S.settings, { [key]: e.target.checked })));
  });
  document.addEventListener('submit', async (e) => {
    e.preventDefault();
    const access = e.target.id === 'access-form';
    const err = $(access ? 'acc-error' : 'req-error');
    const fail = (msg, id) => { err.textContent = msg; $(id).focus(); };
    let body;
    if (access) {
      const type = $('acc-type').value, name = $('acc-name').value.trim(), why = $('acc-reason').value.trim();
      if (name.length < 2) return fail('Please say which ' + type.toLowerCase() + ' you need.', 'acc-name');
      if (why.length < 5) return fail('Please add a few words on why.', 'acc-reason');
      body = { kind: 'request', issue: 'access', title: 'Access to ' + name, summary: type + ': ' + name + '. Reason: ' + why };
    } else {
      const text = $('req-text').value.trim();
      if (text.length < 5) return fail('Please add a few words so IT knows what is wrong.', 'req-text');
      body = { kind: $('req-cat').value, issue: 'user-report', summary: text };
    }
    try {
      const r = await post('ticket', body);
      announce('Request ' + r.id + ' created');
      await refresh();
      go('tickets');
    } catch (x) { err.textContent = x.message; }
  });
})();
