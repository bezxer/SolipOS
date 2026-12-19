'use strict';
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('../config');
const fs = require('fs');
const { writeJson } = require('../util');

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

const FILE = path.join(DATA_DIR, 'monitor.json');
const JOURNAL = path.join(DATA_DIR, 'monitor-journal.json');
const STATE = path.join(DATA_DIR, 'monitor-state.json');

const TH = {
  cpu_load: [70, 90, false], cpu_temp: [70, 85], cpu_iowait: [10, 25], load_per_core: [70, 100, false],
  ram_used: [75, 90], swap_used: [25, 60], ram_temp: [65, 80], oom_kills: [1, 3], psi_mem: [5, 20], psi_io: [20, 50],
  gpu_load: [80, 95, false], gpu_temp: [75, 85], vram_used: [80, 95], gpu_power: [85, 97, false], gpu_fan: [70, 90],
  nvme_temp: [55, 70], disk_util: [70, 90, false], disk_space: [80, 90],
  net_bandwidth: [70, 90, false], net_errors: [5, 50], tcp_retrans: [2, 5], conntrack: [70, 90],
  sensor_temp: [80, 92], fan_rpm: [85, 97], container_mem: [80, 95], failed_units: [1, 3],
  smart_realloc: [1, 100], smart_realloc_growth: [1, 5], smart_pending: [1, 10], smart_pending_growth: [1, 3],
  smart_crc: [1, 50], smart_wear: [80, 95], smart_media: [1, 10],
  smart_hdd_temp: [45, 55], smart_ssd_temp: [55, 70], smart_sas_temp: [50, 60],
  array_failed: [1, 2], array_failed_single: [1, 1], array_mismatch: [1, 10000], pool_errors: [1, 10], pool_capacity: [80, 90],
};
const INSTANT = /^(smart_|array_|pool_|oom_|failed_units)/;
const NOTIFY_DEF = { min_status: 1, repeat_minutes: 0, clear_hold: 60, quiet_hours: '', timezone: '', send_clear: true, lang: 'uk', channels: {} };

let cfg = readJson(FILE, {});
cfg.thresholds = cfg.thresholds || {};
cfg.notify = { ...NOTIFY_DEF, ...(cfg.notify || {}) };
cfg.rules = cfg.rules || [];
cfg.silence = cfg.silence || {};
cfg.prom = cfg.prom || '';
const saveCfg = () => writeJson(FILE, cfg, 0o600);

let journal = readJson(JOURNAL, []);
let journalDirty = false;
const alerts = new Map();
for (const a of readJson(STATE, [])) if (a && a.key && a.lv) alerts.set(a.key, { ...a, cand: a.lv, candAt: Date.now(), seen: Date.now() });
const persist = () => {
  if (journalDirty) { writeJson(JOURNAL, journal); journalDirty = false; }
  writeJson(STATE, [...alerts.values()].filter(a => a.lv > 0));
};
setInterval(persist, 15000).unref();
process.on('exit', () => { try { fs.writeFileSync(STATE, JSON.stringify([...alerts.values()].filter(a => a.lv > 0))); if (journalDirty) fs.writeFileSync(JOURNAL, JSON.stringify(journal)); } catch {} });
const listeners = [];
const on = fn => listeners.push(fn);
const emit = ev => listeners.forEach(fn => { try { fn(ev); } catch (e) { console.error('[monitor] notify', e.message); } });

function threshold(key) {
  const d = TH[key];
  if (!d) return null;
  const o = cfg.thresholds[key] || {};
  return { warn: o.warn ?? d[0], crit: o.crit ?? d[1], alarm: o.alarm ?? d[2] !== false };
}

function levelOf(v, th) {
  if (v == null || !th) return 0;
  return v >= th.crit ? 2 : v >= th.warn ? 1 : 0;
}

function silenced(key, node, now = Date.now()) {
  return (cfg.silence[key] || 0) > now || (cfg.silence[node + '|*'] || 0) > now;
}

function log(entry) {
  journal.push(entry);
  if (journal.length > 2000) journal = journal.slice(-2000);
  journalDirty = true;
}

function step(key, base, lv, now, hold) {
  let a = alerts.get(key);
  if (!a) {
    if (!lv) return;
    a = { key, lv: 0, cand: lv, candAt: now, start: 0, notified: 0, lastNotify: 0, id: crypto.randomBytes(5).toString('hex') };
    alerts.set(key, a);
  }
  Object.assign(a, base, { seen: now });
  if (lv !== a.cand) { a.cand = lv; a.candAt = now; }
  const held = (now - a.candAt) / 1000;
  const up = lv > a.lv && held >= hold;
  const down = lv < a.lv && held >= cfg.notify.clear_hold;
  if (up || down) transition(a, lv, now);
  else if (lv === 0 && a.lv === 0 && held > 5) alerts.delete(key);
}

function transition(a, lv, now) {
  const from = a.lv;
  a.lv = lv;
  if (from === 0) a.start = now;
  log({ t: now, id: a.id, key: a.key, node: a.node, host: a.host, label: a.label, detail: a.detail, panel: a.panel, from, to: lv, value: a.value, unit: a.unit, alert: a.alert || '' });
  if (lv === 0) alerts.delete(a.key);
  const ev = { kind: lv === 0 ? 'clear' : 'raise', from, to: lv, alert: a, t: now };
  if (!silenced(a.key, a.node, now)) { a.lastNotify = now; emit(ev); }
}

function evaluate(node, host, snap) {
  const now = Date.now(), seen = new Set();
  for (const g of snap.gauges || []) {
    const th = g.threshold ? threshold(g.threshold) : null;
    const v = g.pct ?? g.value;
    let lv = levelOf(v, th);
    if (g.alert) lv = Math.max(lv, g.alert.startsWith('throttle') ? 1 : 2);
    g.lv = lv;
    if (th) { g.warn = th.warn; g.crit = th.crit; g.alarm = th.alarm; } else g.alarm = true;
    if (!g.alarm && !g.alert) continue;
    const key = `${node}|${g.id}`;
    seen.add(key);
    step(key, { node, host, label: g.label, detail: g.detail || '', panel: g.panelTitle, panelSpec: g.panelSpec || '', value: v, unit: g.pct != null ? '%' : g.unit, alert: g.alert || '', threshold: g.threshold || '', warn: th && th.warn, crit: th && th.crit }, lv, now, g.alert || INSTANT.test(g.threshold || '') ? 0 : 10);
  }
  for (const r of cfg.rules) {
    if (r.node !== '*' && r.node !== node) continue;
    const v = snap.values && snap.values[r.key];
    if (v == null) continue;
    const th = { warn: r.warn, crit: r.crit };
    const lv = r.op === '<' ? (v <= th.crit ? 2 : v <= th.warn ? 1 : 0) : levelOf(v, th);
    const key = `${node}|rule:${r.id}`;
    seen.add(key);
    step(key, { node, host, label: 'rule', detail: r.name || r.key, value: v, unit: r.unit || '', rule: r.id, warn: r.warn, crit: r.crit }, lv, now, r.for || 0);
  }
  for (const [key, a] of alerts) {
    if (a.node !== node || seen.has(key) || key.endsWith('|offline')) continue;
    if (now - a.seen > 60000) transition(a, 0, now);
  }
}

function nodeState(node, host, online) {
  const key = `${node}|offline`, now = Date.now();
  if (!online && !alerts.has(key)) {
    const a = { key, node, host, label: 'offline', detail: '', alert: 'offline', value: null, unit: '', lv: 0, start: now, id: crypto.randomBytes(5).toString('hex'), seen: now };
    alerts.set(key, a);
    transition(a, 2, now);
  } else if (online && alerts.has(key)) transition(alerts.get(key), 0, now);
}

function forget(node) {
  for (const [k, a] of alerts) if (a.node === node) alerts.delete(k);
}

function reminders(send) {
  const now = Date.now(), m = cfg.notify.repeat_minutes;
  if (!m) return;
  for (const a of alerts.values()) {
    if (a.lv && now - a.lastNotify >= m * 60000 && !silenced(a.key, a.node, now)) { a.lastNotify = now; send({ kind: 'remind', from: a.lv, to: a.lv, alert: a, t: now }); }
  }
}
setInterval(() => reminders(emit), 30000).unref();

const pub = a => ({ id: a.id, key: a.key, node: a.node, host: a.host, label: a.label, detail: a.detail, panel: a.panel, panelSpec: a.panelSpec, lv: a.lv, value: a.value, unit: a.unit, alert: a.alert, start: a.start, warn: a.warn, crit: a.crit, silenced: Math.max(cfg.silence[a.key] || 0, cfg.silence[a.node + '|*'] || 0) });

function active() {
  return [...alerts.values()].filter(a => a.lv > 0).map(pub).sort((a, b) => b.lv - a.lv || a.start - b.start);
}

function counts() {
  const c = {};
  for (const a of alerts.values()) if (a.lv > 0) { const x = c[a.node] || (c[a.node] = [0, 0]); x[a.lv - 1]++; }
  return c;
}

function silence(key, until) {
  const now = Date.now();
  for (const k of Object.keys(cfg.silence)) if (cfg.silence[k] < now) delete cfg.silence[k];
  if (until > now) cfg.silence[key] = until; else delete cfg.silence[key];
  saveCfg();
}

function thresholds() {
  return Object.keys(TH).map(k => ({ key: k, def: { warn: TH[k][0], crit: TH[k][1], alarm: TH[k][2] !== false }, ...threshold(k) }));
}

function setThresholds(list) {
  const next = {};
  for (const x of Array.isArray(list) ? list : []) {
    if (!x) continue;
    if (!TH[x.key]) continue;
    const warn = +x.warn, crit = +x.crit;
    if (!Number.isFinite(warn) || !Number.isFinite(crit) || warn > crit) throw Object.assign(new Error('bad_threshold'), { status: 400 });
    const d = TH[x.key], o = {};
    if (warn !== d[0]) o.warn = warn;
    if (crit !== d[1]) o.crit = crit;
    if (x.alarm != null && !!x.alarm !== (d[2] !== false)) o.alarm = !!x.alarm;
    if (Object.keys(o).length) next[x.key] = o;
  }
  cfg.thresholds = next; saveCfg();
}

function setRules(list) {
  cfg.rules = (Array.isArray(list) ? list : []).filter(r => r && /^[\w.\-:]+$/.test(r.key || '')).map(r => ({
    id: r.id || crypto.randomBytes(4).toString('hex'), name: String(r.name || '').slice(0, 80), node: r.node || '*', key: r.key,
    op: r.op === '<' ? '<' : '>', warn: +r.warn, crit: +r.crit, for: Math.max(0, Math.min(3600, +r.for || 0)), unit: String(r.unit || '').slice(0, 12),
  })).filter(r => Number.isFinite(r.warn) && Number.isFinite(r.crit));
  saveCfg();
}

function getJournal({ node, lv, limit = 300 } = {}) {
  let j = journal;
  if (node) j = j.filter(e => e.node === node);
  if (lv) j = j.filter(e => Math.max(e.from, e.to) >= lv);
  return j.slice(-limit).reverse();
}

function clearJournal() { journal = []; journalDirty = true; }

module.exports = {
  TH, evaluate, nodeState, forget, active, counts, silence, thresholds, setThresholds, setRules, getJournal, clearJournal, on, threshold,
  cfg: () => cfg, saveCfg,
};
