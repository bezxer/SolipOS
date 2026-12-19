'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const express = require('express');
const { WebSocket } = require('ws');
const { ROOT, DATA_DIR, FILES_ROOT, USE_NSENTER } = require('../config');
const { wrap, httpErr } = require('../util');
const nodes = require('../nodes');
const store = require('./store');
const health = require('./health');
const anomaly = require('./anomaly');
const notify = require('./notify');

const sources = new Map();
const ARCH = { x64: 'amd64', arm64: 'arm64', arm: 'arm' };
const OS = { linux: 'linux', darwin: 'darwin', win32: 'windows' };

function collectorBin() {
  if (process.env.SOLIPOS_COLLECTOR) return process.env.SOLIPOS_COLLECTOR;
  const f = path.join(ROOT, 'agent-dist', `solipos-agent-${OS[process.platform]}-${ARCH[process.arch]}${process.platform === 'win32' ? '.exe' : ''}`);
  return fs.existsSync(f) ? f : '';
}

class Source {
  constructor(node) {
    this.id = node.id; this.node = node; this.status = 'connecting';
    this.charts = []; this.host = {}; this.gauges = []; this.values = {}; this.tables = {}; this.t = 0; this.defs = '';
    this.subs = new Set(); this.retry = 3000; this.closed = false; this.calls = new Map(); this.seq = 0;
    this.start();
  }
  get name() { return this.node.local ? os.hostname() : this.node.name; }
  setStatus(s) {
    if (s === this.status) return;
    this.status = s;
    for (const fn of this.subs) fn('status', { status: s });
  }
  start() { this.node.local ? this.spawnLocal() : this.connect(); }
  again(ms = this.retry) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), ms);
    this.timer.unref();
    this.retry = Math.min(this.retry * 2, 30000);
  }
  spawnLocal() {
    const bin = collectorBin();
    if (!bin) { this.setStatus('unavailable'); return this.again(60000); }
    const env = { ...process.env, SOLIPOS_AGENT_DIR: path.join(DATA_DIR, 'collector'), SOLIPOS_DOCKER_SOCK: process.env.DOCKER_SOCKET || '/var/run/docker.sock' };
    if (FILES_ROOT !== '/') env.HOST_ROOT = FILES_ROOT;
    if (USE_NSENTER) env.SOLIPOS_HOST_EXEC = 'nsenter';
    const p = this.proc = spawn(bin, ['collect'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    p.stdin.on('error', () => {});
    p.on('error', () => this.setStatus('unavailable'));
    p.on('exit', () => { this.proc = null; for (const [, w] of this.calls) w.reject(Object.assign(new Error('node_offline'), { status: 502 })); this.calls.clear(); if (!this.closed) { this.setStatus('offline'); this.again(); } });
    readline.createInterface({ input: p.stdout }).on('line', l => {
      let d;
      try { d = JSON.parse(l); } catch { return; }
      if (d.reply != null) { const w = this.calls.get(d.reply); if (w) { this.calls.delete(d.reply); d.error ? w.reject(Object.assign(new Error(d.error), { status: 409 })) : w.resolve(d.data); } return; }
      try { this.ingest(d); } catch {}
    });
  }
  connect() {
    const n = this.node;
    const ws = this.ws = new WebSocket(`wss://${n.host}:${n.port}/ws/metrics`, { headers: { authorization: `Bearer ${n.token}` }, ca: n.cert, checkServerIdentity: () => undefined, servername: 'solipos-agent', handshakeTimeout: 10000 });
    let old = false;
    ws.on('unexpected-response', (req, res) => { old = res.statusCode === 404; res.resume(); ws.terminate(); });
    ws.on('message', d => { try { this.ingest(JSON.parse(d)); } catch {} });
    ws.on('error', () => {});
    ws.on('close', () => {
      this.ws = null;
      if (this.closed) return;
      if (old) { this.setStatus('old'); return this.again(60000); }
      if (this.status !== 'offline' && Date.now() - this.t > 30000) this.setStatus('offline');
      this.again();
    });
  }
  call(cmd, args, ms = 30000) {
    if (!this.node.local) return nodes.agentJson(this.node, 'POST', '/api/agent/power', { cmd, args }, { timeout: ms });
    if (!this.proc) return Promise.reject(Object.assign(new Error('node_offline'), { status: 502 }));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const tm = setTimeout(() => { this.calls.delete(id); reject(Object.assign(new Error('node_offline'), { status: 504 })); }, ms);
      this.calls.set(id, { resolve: v => { clearTimeout(tm); resolve(v); }, reject: e => { clearTimeout(tm); reject(e); } });
      this.proc.stdin.write(JSON.stringify({ id, cmd, args }) + '\n');
    });
  }
  ingest(s) {
    if (s.charts) { this.charts = s.charts; this.defs = s.defs; }
    if (s.host) this.host = s.host;
    this.t = s.t; this.values = s.values || {}; this.gauges = s.gauges || []; this.tables = s.tables || {};
    this.retry = 3000;
    this.setStatus('online');
    health.evaluate(this.id, this.name, s);
    const vals = { ...this.values };
    for (const g of this.gauges) { const v = g.pct ?? g.value; if (v != null) vals['g:' + g.id] = v; }
    store.get(this.id).ingest(s.t, vals);
    anomaly.get(this.id).update(vals);
    for (const fn of this.subs) fn('tick', s);
  }
  close() {
    this.closed = true; clearTimeout(this.timer);
    if (this.proc) this.proc.kill();
    if (this.ws) this.ws.terminate();
  }
}

function sync() {
  const want = [nodes.local, ...nodes.list()];
  for (const n of want) {
    const s = sources.get(n.id);
    if (!s) sources.set(n.id, new Source(n));
    else if (!n.local && (s.node.host !== n.host || s.node.port !== n.port || s.node.token !== n.token)) { s.close(); sources.set(n.id, new Source(n)); }
    else s.node = n;
  }
  for (const [id, s] of sources) if (!want.find(n => n.id === id)) { s.close(); sources.delete(id); store.drop(id); anomaly.drop(id); health.forget(id); }
}
setTimeout(sync, 300).unref();
nodes.events.on('change', () => sync());
setInterval(sync, 10000).unref();
setInterval(() => {
  const now = Date.now();
  for (const s of sources.values()) {
    if (s.node.local || s.status === 'old') continue;
    const online = s.t && now - s.t < 30000;
    if (s.t || s.status === 'offline') health.nodeState(s.id, s.name, !!online);
    if (!online && s.status === 'online') s.setStatus('offline');
  }
}, 5000).unref();

function src(id) {
  const s = sources.get(id || 'local');
  if (!s) throw httpErr(404, 'node_not_found');
  return s;
}

const g = (s, id) => s.gauges.find(x => x.id === id);
const gv = x => (x ? x.pct ?? x.value : null);

function summary(s) {
  const tile = (x, keys) => (x ? { v: gv(x), lv: x.lv || 0, alarm: x.alarm, keys: keys || ['g:' + x.id], label: x.label, detail: x.detail || '', unit: x.pct != null ? '%' : x.unit } : null);
  const maxBy = list => list.reduce((a, b) => (gv(b) > gv(a) ? b : a), list[0]);
  const gpus = s.gauges.filter(x => x.label === 'gpu_load');
  const temps = s.gauges.filter(x => x.unit === '°C' && x.value != null);
  const disks = s.gauges.filter(x => x.label === 'disk_util' || x.label === 'nvme_temp');
  const hot = maxBy(temps);
  let rx = 0, tx = 0;
  const netKeys = [];
  for (const k in s.values) {
    const m = k.match(/^net\.(.+)\.traffic\.(in|out)$/);
    if (m) { if (m[2] === 'in') rx += s.values[k]; else tx += s.values[k]; netKeys.push(k); }
  }
  const problems = s.gauges.filter(x => x.lv > 0 && (x.alarm || x.alert)).length;
  return {
    id: s.id, name: s.name, local: !!s.node.local, status: s.status, t: s.t, host: s.host, problems, counts: health.counts()[s.id] || [0, 0],
    tiles: {
      cpu: tile(g(s, 'cpu-load')), mem: tile(g(s, 'mem-ram')), gpu: tile(maxBy(gpus)), hot: hot ? { ...tile(hot), panel: hot.panelTitle } : null,
      disk: tile(maxBy(s.gauges.filter(x => x.label === 'disk_util'))) || tile(maxBy(disks)),
      net: netKeys.length ? { rx, tx, keys: netKeys, unit: 'Mbit/s', lv: 0 } : null,
    },
  };
}

const hasRows = v => (Array.isArray(v) ? v.length > 0 : !!(v && v.disks && v.disks.length));

function snapshot(s, tables) {
  const tb = {};
  for (const k of tables || Object.keys(s.tables)) if (s.tables[k] !== undefined) tb[k] = s.tables[k];
  return { id: s.id, name: s.name, local: !!s.node.local, status: s.status, t: s.t, host: s.host, charts: s.charts, defs: s.defs, values: s.values, gauges: s.gauges, tables: tb, sections: [...new Set([...s.charts.map(c => c.section), ...s.gauges.map(x => x.section), ...Object.keys(s.tables).filter(k => hasRows(s.tables[k])).map(k => ({ processes: 'processes', containers: 'containers', services: 'services', smart: 'diskhealth', arrays: 'diskhealth', fs: 'disks' }[k]))].filter(Boolean))] };
}

const router = express.Router();

router.get('/mon/fleet', wrap(async (req, res) => {
  sync();
  res.json([...sources.values()].map(summary));
}));

router.get('/mon/snapshot', wrap(async (req, res) => {
  const s = src(req.query.node);
  res.json(snapshot(s, req.query.tables ? String(req.query.tables).split(',') : null));
}));

router.get('/mon/stream', (req, res) => {
  let s;
  try { s = src(req.query.node); } catch (e) { return res.status(404).json({ error: e.message }); }
  const tables = req.query.tables ? String(req.query.tables).split(',').filter(Boolean) : [];
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  const fn = (ev, d) => {
    if (ev === 'status') return send('status', d);
    const tb = {};
    for (const k of tables) if (d.tables && d.tables[k] !== undefined) tb[k] = d.tables[k];
    send('tick', { t: d.t, defs: s.defs, charts: d.charts, values: d.values, gauges: d.gauges, tables: tb, counts: health.counts() });
  };
  s.subs.add(fn);
  const ka = setInterval(() => res.write(': ka\n\n'), 20000);
  req.on('close', () => { clearInterval(ka); s.subs.delete(fn); });
});

router.get('/mon/data', wrap(async (req, res) => {
  const s = src(req.query.node);
  let keys = String(req.query.keys || '').split(',').filter(Boolean);
  for (const id of String(req.query.charts || '').split(',').filter(Boolean)) {
    const c = s.charts.find(x => x.id === id);
    if (c) keys.push(...c.dims.map(d => `${c.id}.${d.id}`));
  }
  keys = [...new Set(keys)].slice(0, 2000);
  const after = +req.query.after || -300, before = +req.query.before || 0, points = Math.max(10, Math.min(2000, +req.query.points || 300));
  res.json(store.get(s.id).query(keys, after, before, points));
}));

router.get('/mon/alerts', (req, res) => res.json({ active: health.active(), counts: health.counts() }));
router.get('/mon/journal', (req, res) => res.json(health.getJournal({ node: req.query.node, lv: +req.query.lv || 0, limit: Math.min(2000, +req.query.limit || 300) })));
router.delete('/mon/journal', (req, res) => { health.clearJournal(); res.json({ ok: true }); });
router.post('/mon/silence', wrap(async (req, res) => {
  const { key, until } = req.body || {};
  if (!key || typeof key !== 'string') throw httpErr(400, 'bad_request');
  health.silence(key, +until || 0);
  res.json({ ok: true });
}));

router.get('/mon/thresholds', (req, res) => res.json(health.thresholds()));
router.put('/mon/thresholds', wrap(async (req, res) => { health.setThresholds(req.body); res.json(health.thresholds()); }));
router.get('/mon/rules', (req, res) => res.json(health.cfg().rules));
router.put('/mon/rules', wrap(async (req, res) => { health.setRules(req.body); res.json(health.cfg().rules); }));
router.get('/mon/notify', (req, res) => res.json(notify.publicSettings()));
router.put('/mon/notify', wrap(async (req, res) => { notify.setSettings(req.body || {}); res.json(notify.publicSettings()); }));
router.post('/mon/notify/test', wrap(async (req, res) => { await notify.test(req.body && req.body.channel); res.json({ ok: true }); }));

router.get('/mon/anomalies', wrap(async (req, res) => {
  const s = src(req.query.node);
  res.json(anomaly.get(s.id).list());
}));

router.get('/mon/prom', (req, res) => res.json({ token: health.cfg().prom || '' }));
router.post('/mon/prom', (req, res) => {
  health.cfg().prom = req.body && req.body.enable ? crypto.randomBytes(18).toString('base64url') : '';
  health.saveCfg();
  res.json({ token: health.cfg().prom });
});

const pub = express.Router();
const lbl = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
pub.get('/metrics', (req, res) => {
  const tok = health.cfg().prom;
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token || '';
  if (!tok || given.length !== tok.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(tok))) return res.status(401).end();
  const groups = new Map();
  const add = (name, help, labels, v) => {
    if (v == null || !Number.isFinite(v)) return;
    let gr = groups.get(name);
    if (!gr) groups.set(name, gr = { help, rows: [] });
    gr.rows.push(`${name}{${Object.entries(labels).map(([k, x]) => `${k}="${lbl(x)}"`).join(',')}} ${v}`);
  };
  for (const s of sources.values()) {
    add('solipos_up', 'Machine is reporting', { node: s.name }, s.status === 'online' ? 1 : 0);
    for (const c of s.charts) {
      const name = 'solipos_' + c.id.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_');
      for (const d of c.dims) add(name, `${c.title} (${c.units})`, { node: s.name, dim: d.id, family: c.family }, s.values[`${c.id}.${d.id}`]);
    }
    for (const x of s.gauges) {
      add('solipos_gauge', 'Gauge value', { node: s.name, id: x.id, label: x.label, detail: x.detail || '' }, gv(x));
      add('solipos_gauge_level', 'Gauge level: 0 normal, 1 warning, 2 critical', { node: s.name, id: x.id, label: x.label }, x.lv || 0);
    }
    const c = health.counts()[s.id] || [0, 0];
    add('solipos_alerts', 'Active alerts', { node: s.name, level: 'warning' }, c[0]);
    add('solipos_alerts', 'Active alerts', { node: s.name, level: 'critical' }, c[1]);
  }
  let out = '';
  for (const [name, gr] of groups) out += `# HELP ${name} ${gr.help}\n# TYPE ${name} gauge\n${gr.rows.join('\n')}\n`;
  res.type('text/plain; version=0.0.4').send(out);
});

require('./power')(router, { sources, src, sync });

module.exports = { router, pub, src };
