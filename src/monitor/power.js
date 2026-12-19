'use strict';
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../config');
const { wrap, httpErr, writeJson } = require('../util');
const nodes = require('../nodes');
const health = require('./health');

const FILE = path.join(DATA_DIR, 'power.json');
const BASE = {
  name: '2 vCPU Xeon 2.1 GHz',
  cpu_int_mt: 21.3, cpu_int_1t: 10.7, cpu_fp_mt: 10.6, cpu_fp_1t: 5.8, mem_bw_gbs: 25,
  disk_seq_read_mbs: 550, disk_seq_write_mbs: 500, disk_rand_iops: 50000, net_mbps: 1000,
};
const COMPUTE = { cpu_int_mt: 0.3, cpu_fp_mt: 0.2, cpu_int_1t: 0.15, cpu_fp_1t: 0.1, mem_bw_gbs: 0.25 };
const STORAGE = { disk_seq_read_mbs: 0.4, disk_seq_write_mbs: 0.3, disk_rand_iops: 0.3 };
const PARTS = { cpu: ['cpu_int_mt', 'cpu_fp_mt'], single: ['cpu_int_1t', 'cpu_fp_1t'], mem: ['mem_bw_gbs'], disk: ['disk_seq_read_mbs', 'disk_rand_iops'], net: ['net_mbps'] };
const Q4 = 0.6, Q8 = 1.07, CTX = 0.03, GPU_RESERVE = 0.8, GPU_EFF = 0.65, CPU_EFF = 0.8;
const SIZES = [1, 3, 7, 8, 13, 14, 24, 27, 32, 34, 70, 72, 104, 123, 180, 235, 405, 671];

let db = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })();
db.nodes = db.nodes || {};
const save = () => writeJson(FILE, db);
const rec = id => db.nodes[id] || (db.nodes[id] = { history: [] });

const val = (r, k) => (r && r[k] ? r[k].value : null);
function gmean(get, weights) {
  let s = 0, w = 0;
  for (const [k, wt] of Object.entries(weights)) {
    const v = get(k);
    if (v > 0 && BASE[k]) { s += wt * Math.log(v / BASE[k]); w += wt; }
  }
  return w ? Math.round(1000 * Math.exp(s / w)) : null;
}
const indexOf = r => ({ compute: gmean(k => val(r, k), COMPUTE), storage: gmean(k => val(r, k), STORAGE) });

function bottleneck(r) {
  const parts = {};
  for (const [p, keys] of Object.entries(PARTS)) {
    const xs = keys.filter(k => val(r, k) > 0).map(k => val(r, k) / BASE[k]);
    if (xs.length) parts[p] = Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);
  }
  const vals = Object.values(parts);
  if (vals.length < 3) return { parts, weak: null };
  const g = Math.exp(vals.reduce((a, x) => a + Math.log(x), 0) / vals.length);
  let weak = null;
  for (const [p, x] of Object.entries(parts)) if (x < g * 0.45 && (!weak || x < parts[weak])) weak = p;
  return { parts, weak };
}

const nice = b => { let o = 0; for (const s of SIZES) if (s <= b) o = s; return o; };
const fit = (gb, q) => Math.max(0, gb / (q + CTX));

function capabilities(inv, r) {
  const out = [];
  if (!inv) return out;
  const gpus = (inv.gpus || []).filter(g => g.vram > 0 && g.vendor !== 'Apple');
  const apple = (inv.gpus || []).find(g => g.vendor === 'Apple');
  const ramGb = (inv.ram || 0) / 2 ** 30;
  const vram = gpus.reduce((a, g) => a + Math.max(0, g.vram / 2 ** 30 - GPU_RESERVE), 0);
  const ramUsable = Math.max(0, ramGb * (apple ? 0.7 : 0.75) - 1.5);
  const memBw = val(r, 'mem_bw_gbs') || (inv.peak && inv.peak.mem_bw_gbs) || 0;
  const gpuBw = gpus.reduce((a, g) => Math.max(a, g.bw || 0), 0);
  if (vram > 0) {
    const b4 = nice(fit(vram, Q4)), b8 = nice(fit(vram, Q8));
    if (b4) out.push({ id: 'llm_gpu', value: b4, unit: 'B', extra: b8, how: `${vram.toFixed(1)} GB VRAM / (${Q4} + ${CTX}) GB/B` });
  }
  if (ramUsable > 0) {
    const b4 = nice(fit(ramUsable, Q4));
    if (b4) out.push({ id: apple ? 'llm_unified' : 'llm_ram', value: b4, unit: 'B', how: `${ramGb.toFixed(0)} GB × ${apple ? 0.7 : 0.75} − 1.5 GB = ${ramUsable.toFixed(1)} GB / (${Q4} + ${CTX}) GB/B` });
  }
  for (const b of [8, 14, 32, 70]) {
    const size = b * Q4;
    if (gpuBw && fit(vram, Q4) >= b) out.push({ id: 'llm_tps', b, where: 'gpu', value: Math.round(gpuBw * GPU_EFF / size * 10) / 10, unit: 'tok/s', how: `${gpuBw} GB/s × ${GPU_EFF} / ${size.toFixed(1)} GB` });
    else if (apple && apple.bw && fit(ramUsable, Q4) >= b) out.push({ id: 'llm_tps', b, where: 'unified', value: Math.round(apple.bw * GPU_EFF / size * 10) / 10, unit: 'tok/s', how: `${apple.bw} GB/s × ${GPU_EFF} / ${size.toFixed(1)} GB` });
    else if (memBw && fit(ramUsable, Q4) >= b) out.push({ id: 'llm_tps', b, where: 'cpu', value: Math.round(memBw * CPU_EFF / size * 10) / 10, unit: 'tok/s', how: `${memBw.toFixed(0)} GB/s × ${CPU_EFF} / ${size.toFixed(1)} GB` });
  }
  if (!out.some(x => x.id === 'llm_tps') && memBw) {
    const b = nice(fit(ramUsable, Q4));
    if (b) { const size = b * Q4; out.push({ id: 'llm_tps', b, where: apple ? 'unified' : 'cpu', value: Math.round((apple && apple.bw ? apple.bw * GPU_EFF : memBw * CPU_EFF) / size * 10) / 10, unit: 'tok/s', how: `${(apple && apple.bw) || memBw.toFixed(0)} GB/s × ${apple && apple.bw ? GPU_EFF : CPU_EFF} / ${size.toFixed(1)} GB` }); }
  }
  const nv = (inv.gpus || []).filter(g => g.nvenc > 0);
  if (nv.length) {
    const sessions = nv.reduce((a, g) => a + (g.consumer ? 8 : 32), 0);
    out.push({ id: 'nvenc', value: sessions, unit: '', how: nv.map(g => `${g.name}: NVENC × ${g.nvenc}`).join(', ') });
  }
  const svc = Math.floor(Math.max(0, ramGb - 1.5) / 0.25);
  if (svc > 0) out.push({ id: 'services', value: svc, unit: '', how: `(${ramGb.toFixed(0)} GB − 1.5 GB) / 256 MB` });
  const dr = val(r, 'disk_seq_read_mbs'), link = (inv.nics || [])[0] && inv.nics[0].speed;
  if (dr && link) out.push({ id: 'fileshare', value: Math.round(Math.min(dr, link / 8)), unit: 'MB/s', limit: dr < link / 8 ? 'disk' : 'net', how: `min(${dr.toFixed(0)} MB/s, ${link} Mbit/s / 8)` });
  return out;
}

function limits() {
  const l = {};
  for (const k of ['cpu_temp', 'gpu_temp', 'nvme_temp']) { const th = health.threshold(k); if (th) l[k] = th.crit; }
  return l;
}

async function netTest(n, mb) {
  const t0 = process.hrtime.bigint();
  const res = await nodes.agentRequest(n, 'GET', `/api/agent/bench/net?mb=${mb}`, { timeout: 120000 });
  let bytes = 0;
  for await (const c of res) bytes += c.length;
  const s = Number(process.hrtime.bigint() - t0) / 1e9;
  return bytes / s * 8 / 1e6;
}

module.exports = (router, { sources, src, sync }) => {
  const watching = new Set();

  async function watch(s, profile) {
    if (watching.has(s.id)) return;
    watching.add(s.id);
    try {
      let st;
      for (;;) {
        await new Promise(r => setTimeout(r, 1000));
        try { st = await s.call('status'); } catch { continue; }
        if (!st.running) break;
      }
      const r = rec(s.id);
      if (!st || (r.last && r.last.id === st.id) || (r.fail && r.fail.id === st.id)) return;
      const results = { ...st.results };
      if (!s.node.local && !st.error) {
        try { results.net_mbps = { value: await netTest(s.node, profile === 'full' ? 256 : 64), unit: 'Mbit/s', detail: 'SolipOS ← ' + s.name }; } catch {}
      }
      if (st.error) {
        r.fail = { id: st.id, at: st.finished * 1000 || Date.now(), error: st.error, profile: st.profile };
        r.history.unshift({ id: st.id, at: r.fail.at, profile: st.profile, compute: null, storage: null, error: st.error });
      } else {
        const ix = indexOf(results);
        r.last = { id: st.id, at: st.finished * 1000 || Date.now(), profile: st.profile, results, maxTemp: st.maxTemp || 0, tempAt: st.tempAt || '', throttle: !!st.throttle, ...ix };
        r.fail = null;
        r.history.unshift({ id: st.id, at: r.last.at, profile: st.profile, ...ix, error: '' });
      }
      r.history = r.history.slice(0, 50);
      try { r.inv = await s.call('inventory', { refresh: true }); } catch {}
      save();
    } finally { watching.delete(s.id); }
  }

  async function info(s) {
    const r = rec(s.id);
    let inv = r.inv, status = null;
    if (s.status === 'online') {
      try { inv = await s.call('inventory'); if (JSON.stringify(inv) !== JSON.stringify(r.inv)) { r.inv = inv; save(); } } catch {}
      try { status = await s.call('status'); if (status.running) watch(s, status.profile); } catch {}
    }
    const best = r.last ? r.last.results : null;
    return { id: s.id, name: s.name, status: s.status, inv: inv || null, bench: status, last: r.last || null, fail: r.fail || null, history: r.history, caps: capabilities(inv, best), neck: best ? bottleneck(best) : null, base: BASE };
  }

  router.get('/mon/power', wrap(async (req, res) => res.json(await info(src(req.query.node)))));

  router.post('/mon/power/bench', wrap(async (req, res) => {
    const s = src(req.body && req.body.node);
    if (s.status !== 'online') throw httpErr(409, 'node_offline');
    const profile = req.body.profile === 'full' ? 'full' : 'quick';
    const dir = s.node.local ? DATA_DIR : s.node.appsDir || '';
    let st;
    try { st = await s.call('start', { profile, dir, limits: limits() }); } catch (e) { if (/unknown_cmd|404/.test(e.message)) throw httpErr(409, 'agent_old'); throw e; }
    watch(s, profile);
    res.json(st);
  }));

  router.post('/mon/power/cancel', wrap(async (req, res) => {
    const s = src(req.body && req.body.node);
    res.json(await s.call('cancel'));
  }));

  router.get('/mon/power/fleet', wrap(async (req, res) => {
    sync();
    const list = await Promise.all([...sources.values()].map(async s => {
      const r = rec(s.id);
      if (s.status === 'online' && !r.inv) { try { r.inv = await s.call('inventory'); save(); } catch {} }
      const inv = r.inv;
      return {
        id: s.id, name: s.name, status: s.status, local: !!s.node.local,
        cpu: inv && inv.cpu ? { model: inv.cpu.model, cores: inv.cpu.cores, threads: inv.cpu.threads } : null,
        ram: inv ? inv.ram : 0, vram: inv ? (inv.gpus || []).reduce((a, g) => a + (g.vram || 0), 0) : 0, gpus: inv ? (inv.gpus || []).map(g => g.name) : [],
        results: r.last ? r.last.results : null, at: r.last ? r.last.at : 0, compute: r.last ? r.last.compute : null, storage: r.last ? r.last.storage : null,
        peak: inv ? inv.peak : null,
      };
    }));
    res.json({ base: BASE, nodes: list });
  }));
};
