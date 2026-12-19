'use strict';
const alertWhat = a => a.label === 'offline' ? t('mo.g.offline') : a.label === 'rule' ? a.detail : [a.panel && panelName(a.panel), a.detail, t('mo.g.' + a.label)].filter(Boolean).join(' · ');
const alertVal = a => (a.label === 'offline' || a.value == null ? '' : fmtV(a.value, a.unit));
const lvChip = (lv, txt) => `<span class="chip ${lv === 2 ? 'err' : lv === 1 ? 'warn' : 'ok'}">${esc(txt || t('mo.lv.' + lv))}</span>`;
const fmtClock = ms => new Date(ms).toLocaleTimeString(LANG === 'en' ? 'en-GB' : LANG, { hour: '2-digit', minute: '2-digit' });

const MonAlerts = {
  mount(mon) {
    const pg = mon.pg;
    let tab = 'active', jNode = '', jLv = 0;
    pg.innerHTML = `<div class="mo-tbl-bar"><span data-seg></span><span class="grow"></span><span data-jtools hidden class="mo-jt">
      <button class="btn" data-jn>${icon('server')}<span></span></button><button class="btn" data-jl><span></span></button><button class="btn ghost" data-jc>${icon('trash')}<span class="hide-xs">${t('mo.clearj')}</span></button></span></div><div data-list></div>`;
    $('[data-seg]', pg).replaceWith(Seg.make([['active', t('mo.active')], ['journal', t('mo.journal')]], tab, v => { tab = v; load(); }));
    const list = $('[data-list]', pg), tools = $('[data-jtools]', pg);
    const names = () => new Map(mon.fleet.map(n => [n.id, n.name]));
    const syncTools = () => {
      tools.hidden = tab !== 'journal';
      $('[data-jn] span', pg).textContent = jNode ? names().get(jNode) || jNode : t('mo.anyall');
      $('[data-jl] span', pg).textContent = jLv ? t('mo.lv.' + jLv) : t('mo.all');
    };
    $('[data-jn]', pg).onclick = e => menu(e.currentTarget, [{ label: t('mo.anyall'), on: !jNode, run: () => { jNode = ''; load(); } }, ...mon.fleet.map(n => ({ label: n.name, on: jNode === n.id, run: () => { jNode = n.id; load(); } }))]);
    $('[data-jl]', pg).onclick = e => menu(e.currentTarget, [[0, t('mo.all')], [1, t('mo.lv.1')], [2, t('mo.lv.2')]].map(([v, l]) => ({ label: l, on: jLv === v, run: () => { jLv = v; load(); } })));
    $('[data-jc]', pg).onclick = safe(async () => { if (!(await confirmBox(t('mo.clearj.q'), { okText: t('mo.clearj') }))) return; await api('/api/mon/journal', { method: 'DELETE' }); load(); });
    const active = async () => {
      const a = await api('/api/mon/alerts');
      if (!a.active.length) { list.innerHTML = `<div class="mo-empty"><span class="dot ok"></span><span class="t3">${t('mo.noalerts')}</span></div>`; return; }
      const now = Date.now();
      list.innerHTML = `<table class="mo-tbl mo-al"><thead><tr><th>${t('mo.t.level')}</th><th>${t('mo.t.machine')}</th><th>${t('mo.t.name')}</th><th class="r">${t('mo.t.value')}</th><th class="r">${t('mo.t.since')}</th><th></th></tr></thead><tbody>
        ${a.active.map(x => `<tr class="click" data-node="${esc(x.node)}"><td>${lvChip(x.lv, x.alert && x.alert !== 'offline' ? alertText(x.alert, x.lv) : '')}</td><td translate="no"><b>${esc(x.host)}</b></td><td>${esc(alertWhat(x))}</td>
          <td class="r num">${alertVal(x)}${x.warn != null && x.label !== 'offline' ? ` <span class="t4">≥ ${shortNum(x.lv === 2 ? x.crit : x.warn)}</span>` : ''}</td><td class="r num t3">${relTime(x.start)}</td>
          <td class="r">${x.silenced > now ? `<button class="btn ghost" data-un="${esc(x.key)}" title="${t('mo.unsnooze')}">${icon('bell')}<span class="t4">${esc(t('mo.snoozed', { t: fmtClock(x.silenced) }))}</span></button>` : `<button class="btn ghost ib" data-sn="${esc(x.key)}" data-sn-node="${esc(x.node)}" title="${t('mo.snooze')}">${icon('bell')}</button>`}</td></tr>`).join('')}</tbody></table>`;
    };
    const journal = async () => {
      const j = await api(`/api/mon/journal?limit=500${jNode ? '&node=' + encodeURIComponent(jNode) : ''}${jLv ? '&lv=' + jLv : ''}`);
      if (!j.length) { list.innerHTML = `<div class="mo-empty t3">${t('mo.nojournal')}</div>`; return; }
      list.innerHTML = `<table class="mo-tbl"><thead><tr><th>${t('mo.t.time')}</th><th>${t('mo.t.machine')}</th><th>${t('mo.t.name')}</th><th>${t('mo.t.level')}</th><th class="r">${t('mo.t.value')}</th></tr></thead><tbody>
        ${j.map(e => `<tr><td class="num t3">${fmtStamp(e.t)}</td><td translate="no"><b>${esc(e.host)}</b></td><td>${esc(alertWhat(e))}</td><td class="mo-tr">${lvChip(e.from)}<span class="t4">→</span>${lvChip(e.to, e.to === 0 ? t('mo.recovered') : '')}</td><td class="r num">${alertVal(e)}</td></tr>`).join('')}</tbody></table>`;
    };
    const load = safe(async () => { syncTools(); if (mon.sec !== 'alerts') return; await (tab === 'active' ? active() : journal()); mon.badge(); });
    list.onclick = safe(async e => {
      const sn = e.target.closest('[data-sn]'), un = e.target.closest('[data-un]');
      if (sn) {
        e.stopPropagation();
        const key = sn.dataset.sn, node = sn.dataset.snNode, set = async (k, ms) => { await api('/api/mon/silence', { method: 'POST', body: { key: k, until: Date.now() + ms } }); load(); };
        return menu(sn, [['1h', 3600e3], ['8h', 8 * 3600e3], ['24h', 86400e3], ['7d', 7 * 86400e3]].map(([k, ms]) => ({ label: t('mo.sn.' + k), run: () => set(key, ms) })).concat(['-', { label: t('mo.sn.node'), run: () => set(node + '|*', 3600e3) }]));
      }
      if (un) { e.stopPropagation(); await api('/api/mon/silence', { method: 'POST', body: { key: un.dataset.un, until: 0 } }); await api('/api/mon/silence', { method: 'POST', body: { key: un.closest('tr').dataset.node + '|*', until: 0 } }); return load(); }
      const r = e.target.closest('tr[data-node]');
      if (r) { mon.node = r.dataset.node; mon.save(); mon.go('overview'); }
    });
    load();
    mon.pageT = setInterval(() => { if (!document.hidden && !mon.w.min) load(); }, 4000);
  },
};

const CH_NAMES = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack · Mattermost · Rocket.Chat', teams: 'Microsoft Teams', matrix: 'Matrix', ntfy: 'ntfy', gotify: 'Gotify', pushover: 'Pushover', signal: 'Signal', zulip: 'Zulip', webhook: 'Webhook', email: 'E-mail' };
const CH_FIELD = { bot_token: 'Bot token', chat_id: 'Chat ID', url: 'URL', flavor: 'Flavor', homeserver: 'Homeserver', token: 'Token', room: 'Room', topic: 'Topic', user: 'User', device: 'Device', number: 'Number', recipients: 'Recipients', site: 'Site', email: 'E-mail', api_key: 'API key', type: 'Type', to: 'To', secret: 'Secret', host: 'SMTP', port: 'Port', tls: 'TLS', password: 'Password', from: 'From' };
const CH_PH = { 'telegram.chat_id': '-1001234567890', 'matrix.room': '!room:matrix.org', 'matrix.homeserver': 'https://matrix.org', 'ntfy.url': 'https://ntfy.sh', 'gotify.url': 'https://gotify.example.com', 'signal.url': 'http://signal-api:8080', 'signal.number': '+380…', 'zulip.site': 'https://org.zulipchat.com', 'email.port': '587', 'email.to': 'me@example.com', 'webhook.url': 'https://…', 'discord.url': 'https://discord.com/api/webhooks/…', 'slack.url': 'https://hooks.slack.com/services/…', 'teams.url': 'https://…' };
const CH_OPTS = { 'slack.flavor': ['slack', 'mattermost', 'rocketchat'], 'zulip.type': ['stream', 'private'], 'email.tls': ['starttls', 'ssl', 'none'] };

const MonSettings = {
  mount(mon) {
    const pg = mon.pg;
    let tab = mon._stab || 'th';
    pg.innerHTML = `<div class="mo-tbl-bar"><span data-seg></span><span class="mo-foot" data-acts></span></div><div data-body class="mo-set"></div>`;
    $('[data-seg]', pg).replaceWith(Seg.make([['th', t('mo.st.th')], ['notify', t('mo.st.notify')], ['rules', t('mo.st.rules')], ['export', t('mo.st.export')]], tab, v => { tab = mon._stab = v; show(); }));
    const body = $('[data-body]', pg);
    const acts = $('[data-acts]', pg);
    const show = safe(async () => { body.innerHTML = ''; acts.innerHTML = ''; await this[tab](mon, body, acts); });
    show();
  },

  async th(mon, body, acts) {
    const list = await api('/api/mon/thresholds');
    const row = x => `<tr data-k="${x.key}" class="${x.warn !== x.def.warn || x.crit !== x.def.crit || x.alarm !== x.def.alarm ? 'chg' : ''}"><td>${esc(thName(x.key))}</td>
      <td><input class="in sm num" type="number" step="any" data-f="warn" value="${x.warn}"></td><td><input class="in sm num" type="number" step="any" data-f="crit" value="${x.crit}"></td>
      <td class="t4">${esc(TH_UNIT[x.key] ?? '%')}</td><td class="r"><input type="checkbox" class="sw" data-f="alarm" ${x.alarm ? 'checked' : ''} aria-label="${t('mo.alarm')}"></td></tr>`;
    body.innerHTML = `<table class="mo-tbl mo-th"><thead><tr><th>${t('mo.t.name')}</th><th>${t('mo.warn')}</th><th>${t('mo.crit')}</th><th></th><th class="r">${t('mo.alarm')}</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>`;
    acts.innerHTML = `<button class="btn ghost" data-reset>${t('mo.resetall')}</button><button class="btn pri" data-save>${icon('save')}<span>${t('save')}</span></button>`;
    const collect = () => $$('tr[data-k]', body).map(r => ({ key: r.dataset.k, warn: +$('[data-f="warn"]', r).value, crit: +$('[data-f="crit"]', r).value, alarm: $('[data-f="alarm"]', r).checked }));
    body.oninput = e => { const r = e.target.closest('tr[data-k]'); if (!r) return; const w = $('[data-f="warn"]', r), c = $('[data-f="crit"]', r); c.classList.toggle('bad', +w.value > +c.value); };
    $('[data-save]', acts).onclick = safe(async () => { const r = await api('/api/mon/thresholds', { method: 'PUT', body: collect() }); for (const x of r) mon.ths[x.key] = x; toast(t('mo.saved')); this.th(mon, body, acts); });
    $('[data-reset]', acts).onclick = safe(async () => { const r = await api('/api/mon/thresholds', { method: 'PUT', body: [] }); for (const x of r) mon.ths[x.key] = x; toast(t('mo.saved')); this.th(mon, body, acts); });
  },

  async notify(mon, body, acts) {
    const s = await api('/api/mon/notify');
    const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return ''; } })();
    const field = (ch, f, kind, v) => {
      const id = `${ch}.${f}`, opts = CH_OPTS[id];
      if (opts) return `<label class="field"><span>${CH_FIELD[f]}</span><select class="in sm" data-cf="${f}">${opts.map(o => `<option ${o === (v || opts[0]) ? 'selected' : ''}>${o}</option>`).join('')}</select></label>`;
      const secret = kind === 's' || kind === 'x';
      return `<label class="field"><span>${CH_FIELD[f]}</span><input class="in sm" data-cf="${f}" ${secret ? 'type="password" autocomplete="new-password"' : ''} ${v === '__keep__' ? 'placeholder="••••••••" value=""' : `value="${esc(v ?? '')}" placeholder="${esc(CH_PH[id] || '')}"`} data-keep="${v === '__keep__' ? 1 : ''}" spellcheck="false" translate="no"></label>`;
    };
    const chRow = name => {
      const c = s.channels[name], fail = s.failures[name];
      return `<div class="mo-ch ${c.enabled ? 'on' : ''}" data-ch="${name}"><div class="mo-ch-h"><input type="checkbox" class="sw" data-cf="enabled" ${c.enabled ? 'checked' : ''} aria-label="${esc(CH_NAMES[name])}"><b>${esc(CH_NAMES[name])}</b>${fail ? `<span class="t-err ell" title="${esc(fail.error)}">${esc(fail.error)}</span>` : ''}<span class="grow"></span><button class="btn ghost ib" data-open title="${t('more')}">${icon('chevron')}</button></div>
        <div class="mo-ch-b" hidden><div class="mo-ch-f">${Object.entries(s.fields[name]).map(([f, k]) => field(name, f, k, c[f])).join('')}
          <label class="field"><span>${t('mo.minlv')}</span><select class="in sm" data-cf="min_level"><option value="1" ${c.min_level !== 2 ? 'selected' : ''}>${t('mo.lv.1')}</option><option value="2" ${c.min_level === 2 ? 'selected' : ''}>${t('mo.onlycrit')}</option></select></label></div>
          <div class="mo-ch-a"><button class="btn" data-test>${icon('play')}<span>${t('mo.test')}</span></button></div></div></div>`;
    };
    body.innerHTML = `<div class="mo-form">
      <label class="field"><span>${t('mo.minlv')}</span><select class="in sm" data-g="min_status"><option value="1" ${s.min_status !== 2 ? 'selected' : ''}>${t('mo.lv.1')}</option><option value="2" ${s.min_status === 2 ? 'selected' : ''}>${t('mo.onlycrit')}</option></select></label>
      <label class="field"><span>${t('mo.repeat')}</span><input class="in sm num" type="number" min="0" data-g="repeat_minutes" value="${s.repeat_minutes}"></label>
      <label class="field"><span>${t('mo.clearhold')}</span><input class="in sm num" type="number" min="0" data-g="clear_hold" value="${s.clear_hold}"></label>
      <label class="field"><span>${t('mo.quiet')}</span><input class="in sm" data-g="quiet_hours" value="${esc(s.quiet_hours)}" placeholder="23:00-07:00"></label>
      <label class="field"><span>${t('mo.tz')}</span><input class="in sm" data-g="timezone" value="${esc(s.timezone)}" placeholder="${esc(tz)}" translate="no"></label>
      <label class="field"><span>${t('mo.lang')}</span><select class="in sm" data-g="lang">${[['uk', 'Українська'], ['ru', 'Русский'], ['en', 'English']].map(([v, l]) => `<option value="${v}" ${s.lang === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="set-row mo-sw"><span>${t('mo.sendclear')}</span><input type="checkbox" class="sw" data-g="send_clear" ${s.send_clear ? 'checked' : ''}></label></div>
      <h3>${t('mo.channels')}</h3><div class="mo-chs">${Object.keys(CH_NAMES).map(chRow).join('')}</div>`;
    acts.innerHTML = `<button class="btn pri" data-save>${icon('save')}<span>${t('save')}</span></button>`;
    const collect = () => {
      const g = k => $(`[data-g="${k}"]`, body);
      const out = { min_status: +g('min_status').value, repeat_minutes: +g('repeat_minutes').value, clear_hold: +g('clear_hold').value, quiet_hours: g('quiet_hours').value.trim(), timezone: g('timezone').value.trim(), lang: g('lang').value, send_clear: g('send_clear').checked, channels: {} };
      for (const el of $$('[data-ch]', body)) {
        const c = {};
        for (const f of $$('[data-cf]', el)) c[f.dataset.cf] = f.type === 'checkbox' ? f.checked : f.dataset.cf === 'min_level' ? +f.value : f.dataset.keep && !f.value ? '__keep__' : f.value;
        out.channels[el.dataset.ch] = c;
      }
      return out;
    };
    const save = async () => { await api('/api/mon/notify', { method: 'PUT', body: collect() }); };
    body.onclick = safe(async e => {
      const ch = e.target.closest('[data-ch]');
      if (e.target.closest('[data-open]') || (e.target.closest('.mo-ch-h') && !e.target.closest('input'))) { const b = $('.mo-ch-b', ch); b.hidden = !b.hidden; ch.classList.toggle('open', !b.hidden); return; }
      if (e.target.closest('[data-cf="enabled"]')) { ch.classList.toggle('on', e.target.checked); if (e.target.checked) { const b = $('.mo-ch-b', ch); b.hidden = false; ch.classList.add('open'); } return; }
      const tb = e.target.closest('[data-test]');
      if (tb) { tb.classList.add('busy'); tb.disabled = true; try { await save(); await api('/api/mon/notify/test', { method: 'POST', body: { channel: ch.dataset.ch } }); toast(t('mo.sent')); } finally { tb.classList.remove('busy'); tb.disabled = false; } return; }
      if (e.target.closest('[data-save]')) { await save(); toast(t('mo.saved')); this.notify(mon, body, acts); }
    });
    acts.onclick = body.onclick;
  },

  async rules(mon, body, acts) {
    let rules = await api('/api/mon/rules');
    const keys = mon.snap && mon.snap.values ? Object.keys(mon.snap.values).sort() : [];
    const nodeOpts = v => `<option value="*" ${v === '*' ? 'selected' : ''}>${t('mo.anyall')}</option>` + mon.fleet.map(n => `<option value="${esc(n.id)}" ${v === n.id ? 'selected' : ''}>${esc(n.name)}</option>`).join('');
    const row = r => `<tr data-id="${esc(r.id || '')}"><td><input class="in sm" data-f="name" value="${esc(r.name || '')}" translate="no"></td><td><select class="in sm" data-f="node">${nodeOpts(r.node || '*')}</select></td>
      <td><input class="in sm" data-f="key" list="mo-keys" value="${esc(r.key || '')}" spellcheck="false" translate="no"></td><td><select class="in sm" data-f="op"><option ${r.op !== '<' ? 'selected' : ''}>&gt;</option><option ${r.op === '<' ? 'selected' : ''}>&lt;</option></select></td>
      <td><input class="in sm num" type="number" step="any" data-f="warn" value="${r.warn ?? ''}"></td><td><input class="in sm num" type="number" step="any" data-f="crit" value="${r.crit ?? ''}"></td><td><input class="in sm num" type="number" min="0" data-f="for" value="${r.for ?? 10}"></td>
      <td class="r"><button class="btn ghost ib" data-del title="${t('delete')}">${icon('trash')}</button></td></tr>`;
    const draw = () => {
      body.innerHTML = `<datalist id="mo-keys">${keys.map(k => `<option value="${esc(k)}">`).join('')}</datalist>
        ${rules.length ? `<table class="mo-tbl mo-rules"><thead><tr><th>${t('mo.t.name')}</th><th>${t('mo.t.machine')}</th><th>${t('mo.rule.chart')}</th><th></th><th>${t('mo.warn')}</th><th>${t('mo.crit')}</th><th>${t('mo.rule.for')}</th><th></th></tr></thead><tbody>${rules.map(row).join('')}</tbody></table>` : `<div class="mo-empty t3">${t('mo.rule.none')}</div>`}`;
    };
    const collect = () => $$('tr[data-id]', body).map(r => { const o = { id: r.dataset.id || undefined }; for (const f of $$('[data-f]', r)) o[f.dataset.f] = f.value; o.for = +o.for; return o; });
    acts.innerHTML = `<button class="btn" data-add>${icon('plus')}<span>${t('mo.rule.add')}</span></button><button class="btn pri" data-save>${icon('save')}<span>${t('save')}</span></button>`;
    draw();
    body.onclick = acts.onclick = safe(async e => {
      if (e.target.closest('[data-add]')) { rules = collect().concat([{ node: '*', op: '>', for: 10 }]); draw(); $$('tr[data-id] [data-f="name"]', body).pop().focus(); }
      else if (e.target.closest('[data-del]')) { e.target.closest('tr').remove(); rules = collect(); draw(); }
      else if (e.target.closest('[data-save]')) { rules = await api('/api/mon/rules', { method: 'PUT', body: collect() }); toast(t('mo.saved')); draw(); }
    });
  },

  async export(mon, body, acts) {
    const p = await api('/api/mon/prom');
    const url = `${location.origin}/metrics`;
    const copy = v => copyText(v).then(() => toast(t('mo.copied')));
    body.innerHTML = `<section class="mo-panel mo-exp"><header><b>${t('mo.prom')}</b><span class="grow"></span>${p.token ? `<button class="btn ghost" data-new>${icon('refresh')}<span>${t('mo.prom.new')}</span></button><button class="btn ghost" data-off>${t('mo.prom.off')}</button>` : `<button class="btn pri" data-on>${t('mo.prom.on')}</button>`}</header>
      ${p.token ? `<div class="mo-form1"><label class="field"><span>URL</span><span class="mo-copy"><input class="in sm" readonly value="${esc(url)}" translate="no"><button class="btn ib" data-copy="${esc(url)}">${icon('copy')}</button></span></label>
        <label class="field"><span>Bearer token</span><span class="mo-copy"><input class="in sm" readonly value="${esc(p.token)}" translate="no"><button class="btn ib" data-copy="${esc(p.token)}">${icon('copy')}</button></span></label>
        <pre class="log mo-pre" translate="no">${esc(`scrape_configs:\n  - job_name: solipos\n    scrape_interval: 15s\n    metrics_path: /metrics\n    authorization:\n      credentials: ${p.token}\n    static_configs:\n      - targets: ['${location.host}']`)}</pre></div>` : ''}</section>`;
    body.onclick = safe(async e => {
      const c = e.target.closest('[data-copy]');
      if (c) return copy(c.dataset.copy);
      if (e.target.closest('[data-on],[data-new]')) { await api('/api/mon/prom', { method: 'POST', body: { enable: true } }); return this.export(mon, body, acts); }
      if (e.target.closest('[data-off]')) { await api('/api/mon/prom', { method: 'POST', body: { enable: false } }); return this.export(mon, body, acts); }
    });
  },
};
