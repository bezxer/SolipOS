'use strict';
const os = require('os');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const health = require('./health');
const L = require('../../public/js/mon-i18n');

const KEEP = '__keep__';
const FIELDS = {
  telegram: { bot_token: 's', chat_id: 'r' },
  discord: { url: 's' },
  slack: { url: 's', flavor: 'o' },
  teams: { url: 's' },
  matrix: { homeserver: 'r', token: 's', room: 'r' },
  ntfy: { url: 'r', topic: 'r', token: 'x' },
  gotify: { url: 'r', token: 's' },
  pushover: { user: 's', token: 's', device: 'o' },
  signal: { url: 'r', number: 'r', recipients: 'r' },
  zulip: { site: 'r', email: 'r', api_key: 's', type: 'o', to: 'r', topic: 'o' },
  webhook: { url: 'r', secret: 'x' },
  email: { host: 'r', port: 'o', tls: 'o', user: 'o', password: 'x', from: 'o', to: 'r' },
};
const secret = t => t === 's' || t === 'x';

function tr(lang, k, v) {
  let s = (L[lang] || L.en)[k] || L.en[k] || k;
  if (v) for (const x in v) s = s.replace(`{${x}}`, v[x]);
  return s;
}

function panelName(lang, p = '') {
  const [k, n] = p.split('|');
  return k ? tr(lang, 'mo.p.' + k, { n }) : '';
}

function fmtVal(v, unit) {
  if (v == null) return '';
  const d = Math.abs(v) >= 100 || unit === '' ? 0 : 1;
  return `${(+v).toFixed(d)}${unit === '%' || unit === '°C' ? unit : unit ? ' ' + unit : ''}`;
}

function dur(lang, ms) {
  const s = Math.round(ms / 1000);
  const p = s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m` : `${s}s`;
  return tr(lang, 'mo.for', { d: p });
}

function compose(ev) {
  const lang = health.cfg().notify.lang || 'en', a = ev.alert;
  const what = a.label === 'rule' ? a.detail : a.label === 'offline' ? tr(lang, 'mo.g.offline') : [panelName(lang, a.panel), a.detail, tr(lang, 'mo.g.' + a.label)].filter(Boolean).join(' · ');
  const lv = ev.kind === 'clear' ? 0 : ev.to;
  const mark = ['🟢', '🟡', '🔴'][lv];
  let state = ev.kind === 'clear' ? tr(lang, 'mo.recovered') : a.alert && a.alert !== 'offline' && L.en['mo.al.' + a.alert.split(':')[0]] ? tr(lang, 'mo.al.' + a.alert.split(':')[0]) : tr(lang, 'mo.lv.' + lv);
  if (ev.kind === 'remind') state = `${tr(lang, 'mo.remind')} ${state} · ${dur(lang, ev.t - a.start)}`;
  const val = a.label === 'offline' ? '' : fmtVal(a.value, a.unit);
  const limit = ev.kind !== 'clear' && a.warn != null && a.label !== 'offline' ? ` (≥ ${lv === 2 ? a.crit : a.warn})` : '';
  const title = `${mark} ${a.host}: ${what}`;
  const body = [val && val + limit, state].filter(Boolean).join(' — ');
  return { lv, title, body, text: `${title}\n${body}`, host: a.host, what, state, event: ev.kind };
}

function inQuiet(n) {
  if (!/^\d\d:\d\d-\d\d:\d\d$/.test(n.quiet_hours || '')) return false;
  let hm;
  try { hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: n.timezone || undefined }).format(new Date()); } catch { hm = new Date().toTimeString().slice(0, 5); }
  const [a, b] = n.quiet_hours.split('-');
  return a <= b ? hm >= a && hm < b : hm >= a || hm < b;
}

const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 160)}`);
  return r;
};
const trimUrl = u => String(u || '').replace(/\/+$/, '');

const SEND = {
  telegram: (c, m) => post(`https://api.telegram.org/bot${c.bot_token}/sendMessage`, { chat_id: c.chat_id, text: m.text, disable_web_page_preview: true }),
  discord: (c, m) => post(c.url, { content: m.text }),
  slack: (c, m) => post(c.url, { text: m.text }),
  teams: (c, m) => post(c.url, { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.4', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', body: [{ type: 'TextBlock', text: m.title, weight: 'Bolder', wrap: true }, { type: 'TextBlock', text: m.body, wrap: true }] } }] }),
  matrix: async (c, m) => {
    let room = c.room;
    if (room.startsWith('#')) {
      const r = await fetch(`${trimUrl(c.homeserver)}/_matrix/client/v3/directory/room/${encodeURIComponent(room)}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      room = (await r.json()).room_id;
    }
    const r = await fetch(`${trimUrl(c.homeserver)}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/m.room.message/sp${Date.now()}${crypto.randomBytes(3).toString('hex')}`, { method: 'PUT', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'm.text', body: m.text }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  },
  ntfy: (c, m) => post(`${trimUrl(c.url || 'https://ntfy.sh')}/${encodeURIComponent(c.topic)}`, m.body, { 'content-type': 'text/plain; charset=utf-8', Title: encodeURIComponent(m.title).length === m.title.length ? m.title : `=?UTF-8?B?${Buffer.from(m.title).toString('base64')}?=`, Priority: ['3', '4', '5'][m.lv], ...(c.token ? { authorization: `Bearer ${c.token}` } : {}) }),
  gotify: (c, m) => post(`${trimUrl(c.url)}/message?token=${encodeURIComponent(c.token)}`, { title: m.title, message: m.body, priority: [2, 5, 8][m.lv] }),
  pushover: (c, m) => post('https://api.pushover.net/1/messages.json', { token: c.token, user: c.user, device: c.device || undefined, title: m.title, message: m.body, priority: m.lv === 2 ? 1 : 0 }),
  signal: (c, m) => post(`${trimUrl(c.url)}/v2/send`, { message: m.text, number: c.number, recipients: String(c.recipients).split(/[\s,]+/).filter(Boolean) }),
  zulip: (c, m) => {
    const form = new URLSearchParams({ type: c.type === 'private' ? 'private' : 'stream', to: c.to, content: m.text });
    if (c.type !== 'private') form.set('topic', c.topic || 'SolipOS');
    return post(`${trimUrl(c.site)}/api/v1/messages`, form.toString(), { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${c.email}:${c.api_key}`).toString('base64') });
  },
  webhook: (c, m) => {
    const body = JSON.stringify({ source: 'solipos', level: ['ok', 'warning', 'critical'][m.lv], event: m.event, host: m.host, title: m.title, message: m.body, time: new Date().toISOString() });
    const headers = c.secret ? { 'x-solipos-signature': 'sha256=' + crypto.createHmac('sha256', c.secret).update(body).digest('hex') } : {};
    return post(c.url, body, headers);
  },
  email: (c, m) => smtp(c, m.title.replace(/^\S+\s/, ''), m.text),
};

function smtp(c, subject, text) {
  return new Promise((resolve, reject) => {
    const port = +c.port || (c.tls === 'ssl' ? 465 : 587);
    let sock = c.tls === 'ssl' ? tls.connect({ host: c.host, port, servername: c.host }) : net.connect({ host: c.host, port });
    sock.setTimeout(20000, () => sock.destroy(new Error('timeout')));
    const from = c.from || c.user || `solipos@${os.hostname()}`;
    const to = String(c.to).split(/[\s,;]+/).filter(Boolean);
    let buf = '', waiter = null;
    const onData = d => {
      buf += d.toString();
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) { const code = +lines[i].slice(0, 3); buf = lines.slice(i + 1).join('\r\n'); const w = waiter; waiter = null; if (w) w(code, lines[i]); return; }
      }
    };
    const bind = s => { s.on('data', onData); s.on('error', reject); };
    bind(sock);
    const read = () => new Promise(r => { waiter = (code, line) => r({ code, line }); });
    const cmd = async (line, ok) => { if (line != null) sock.write(line + '\r\n'); const r = await read(); if (!ok.includes(r.code)) throw new Error(r.line); return r; };
    const ehlo = () => cmd(`EHLO ${os.hostname()}`, [250]);
    (async () => {
      await cmd(null, [220]);
      await ehlo();
      if (c.tls !== 'ssl' && c.tls !== 'none') {
        await cmd('STARTTLS', [220]);
        sock.removeListener('data', onData);
        sock = tls.connect({ socket: sock, servername: c.host });
        bind(sock);
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        await ehlo();
      }
      if (c.user) await cmd('AUTH PLAIN ' + Buffer.from(`\0${c.user}\0${c.password || ''}`).toString('base64'), [235]);
      await cmd(`MAIL FROM:<${from}>`, [250]);
      for (const r of to) await cmd(`RCPT TO:<${r}>`, [250, 251]);
      await cmd('DATA', [354]);
      const msg = [`From: SolipOS <${from}>`, `To: ${to.join(', ')}`, `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomBytes(8).toString('hex')}@solipos>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n'), '.'].join('\r\n');
      await cmd(msg, [250]);
      sock.end('QUIT\r\n');
      resolve();
    })().catch(e => { sock.destroy(); reject(e); });
  });
}

const failures = {};

async function deliver(m, only) {
  const n = health.cfg().notify, out = {};
  for (const [name, c] of Object.entries(n.channels || {})) {
    if (only ? name !== only : !c.enabled) continue;
    if (!only && c.min_level === 2 && m.lv < 2 && !(m.event === 'clear' && m.from === 2)) continue;
    try { await SEND[name](c, m); out[name] = 'ok'; delete failures[name]; } catch (e) { out[name] = e.message; failures[name] = { t: Date.now(), error: e.message }; if (only) throw Object.assign(new Error(e.message), { status: 502 }); }
  }
  return out;
}

health.on(ev => {
  const n = health.cfg().notify;
  if (ev.kind === 'clear' && !n.send_clear) return;
  const top = Math.max(ev.from, ev.to);
  if (top < (n.min_status || 1)) return;
  if (ev.kind === 'raise' && ev.to < (n.min_status || 1)) return;
  if (inQuiet(n) && top < 2) return;
  const m = compose(ev);
  m.from = ev.from;
  deliver(m).catch(() => {});
});

function publicSettings() {
  const n = health.cfg().notify, channels = {};
  for (const name of Object.keys(FIELDS)) {
    const c = { enabled: false, min_level: 1, ...(n.channels[name] || {}) };
    for (const [f, t] of Object.entries(FIELDS[name])) if (secret(t) && c[f]) c[f] = KEEP;
    channels[name] = c;
  }
  return { ...n, channels, fields: FIELDS, failures };
}

function setSettings(body) {
  const cfg = health.cfg(), n = cfg.notify, ch = {};
  for (const name of Object.keys(FIELDS)) {
    const inc = (body.channels || {})[name];
    const old = n.channels[name] || {};
    if (!inc) { if (n.channels[name]) ch[name] = old; continue; }
    const c = { enabled: !!inc.enabled, min_level: inc.min_level === 2 ? 2 : 1 };
    for (const [f, t] of Object.entries(FIELDS[name])) {
      let v = inc[f];
      if (v === KEEP) v = old[f];
      v = String(v ?? '').trim();
      if (v) c[f] = f === 'port' ? +v || '' : v;
      if (c.enabled && t === 'r' && !c[f]) throw Object.assign(new Error('field_required'), { status: 400, field: `${name}.${f}` });
      if (c.enabled && t === 's' && !c[f]) throw Object.assign(new Error('field_required'), { status: 400, field: `${name}.${f}` });
    }
    ch[name] = c;
  }
  cfg.notify = {
    ...n,
    min_status: body.min_status === 2 ? 2 : 1,
    repeat_minutes: Math.max(0, Math.min(1440, +body.repeat_minutes || 0)),
    clear_hold: Math.max(0, Math.min(3600, +body.clear_hold || 0)),
    quiet_hours: /^\d\d:\d\d-\d\d:\d\d$/.test(body.quiet_hours || '') ? body.quiet_hours : '',
    timezone: String(body.timezone || '').slice(0, 64),
    send_clear: body.send_clear !== false,
    lang: ['uk', 'ru', 'en'].includes(body.lang) ? body.lang : 'en',
    channels: ch,
  };
  health.saveCfg();
}

async function test(name) {
  if (!SEND[name]) throw Object.assign(new Error('bad_channel'), { status: 400 });
  const lang = health.cfg().notify.lang || 'en', msg = tr(lang, 'mo.test.msg');
  await deliver({ lv: 0, title: `🟢 ${os.hostname()}: ${msg}`, body: msg, text: `🟢 ${os.hostname()}: ${msg}`, host: os.hostname(), event: 'test' }, name);
}

function sendRaw(lv, key, vars) {
  const lang = health.cfg().notify.lang || 'en';
  const mark = ['🟢', '🟡', '🔴'][lv];
  const title = `${mark} ${os.hostname()}: ${tr(lang, key + '.t', vars)}`, body = tr(lang, key, vars);
  return deliver({ lv, title, body, text: `${title}\n${body}`, host: os.hostname(), event: 'backup', from: lv }).catch(() => {});
}

module.exports = { publicSettings, setSettings, test, compose, sendRaw };
