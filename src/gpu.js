'use strict';
// GPU: who holds the video card (process → container → app) and how to make it let go without breaking the service.
//   free    – ask the service itself to drop its models (ComfyUI, Ollama, llama.cpp router / llama-swap, A1111).
//             It keeps running and loads them again on the next request.
//   restart – frees everything; a service that loads its model at start (plain llama-server) takes it back at once.
//   stop    – frees until "Start" (or until the app is opened again from SolipOS).
//   sleep   – stop it, and keep its ports open: the first request (opening it in the browser, an API call) starts it
//             again and is passed through once the service answers.
const path = require('path');
const express = require('express');
const { httpErr, wrap, readJson, writeJson } = require('./util');
const { DATA_DIR } = require('./config');
const { APP_LABEL } = require('./config');
const nodes = require('./nodes');

const mon = () => require('./monitor');
const callOn = (id, cmd, args, ms) => mon().src(id).call(cmd, args, ms);
const call = (cmd, args, ms) => mon().src(nodes.current().id).call(cmd, args, ms).catch(e => {
  if (/unknown_cmd/.test(e.message)) throw httpErr(409, 'agent_old');
  throw httpErr(e.status && e.status < 500 ? e.status : 409, e.message);
});

// service kinds that can unload on request; port = the service's usual port inside its container
const KINDS = [
  { kind: 'llamaswap', re: /llama-swap/i, port: 8080 },
  { kind: 'comfy', re: /comfy/i, port: 8188 },
  { kind: 'ollama', re: /ollama/i, port: 11434 },
  { kind: 'llama', re: /llama[._-]?cpp|llama-server|llamacpp/i, port: 8080 },
  { kind: 'a1111', re: /stable-diffusion-webui|automatic1111|a1111|sd-webui|webui-forge|sd-forge/i, port: 7860 },
];
const kindOf = (...s) => KINDS.find(k => s.some(x => x && k.re.test(x)));

const inspected = new Map(); // container id → GPU-related bits of its config (never changes for an id)
async function gpuConfig(c) {
  if (inspected.has(c.Id)) return inspected.get(c.Id);
  const d = await nodes.docker.getContainer(c.Id).inspect().catch(() => null);
  if (!d) return { gpu: false };
  const hc = d.HostConfig || {};
  const v = {
    // with nvidia as Docker's default runtime every container reports Runtime "nvidia"; it only gets a GPU when
    // NVIDIA_VISIBLE_DEVICES says so (CUDA images set it) or a device request asks for one
    gpu: (hc.DeviceRequests || []).some(r => r.Driver === 'nvidia' || (r.Capabilities || []).flat().includes('gpu'))
      || (d.Config.Env || []).some(e => /^NVIDIA_VISIBLE_DEVICES=(?!void$|none$|$)/.test(e)),
    cmd: [...(d.Config.Entrypoint || []), ...(d.Config.Cmd || [])].join(' '),
    host: hc.NetworkMode === 'host',
  };
  if (inspected.size > 2000) inspected.clear();
  inspected.set(c.Id, v);
  return v;
}

const appOf = c => (c.Labels || {})[APP_LABEL] || (c.Labels || {})['com.docker.compose.project'] || null;
const nameOf = c => c.Names[0].slice(1);

function baseUrl(c, conf, k) {
  const ports = (c.Ports || []).filter(p => p.Type === 'tcp');
  const priv = ports.find(p => p.PrivatePort === k.port) || ports[0];
  const port = priv ? priv.PrivatePort : k.port;
  if (conf.host) return `http://127.0.0.1:${port}`;
  const ip = Object.values((c.NetworkSettings || {}).Networks || {}).map(n => n.IPAddress).find(Boolean);
  if (ip) return `http://${ip}:${port}`;
  if (priv && priv.PublicPort) return `http://127.0.0.1:${priv.PublicPort}`;
  return null;
}

async function snapshot({ lite } = {}) {
  const r = await call('gpu.procs', lite ? { lite: true } : {}, 15000);
  if (lite || !r.nvidia) return { ...r, users: [] };
  const list = await nodes.docker.listContainers({ all: true }).catch(() => []);
  const byId = new Map(list.map(c => [c.Id, c]));
  const users = new Map();
  for (const p of r.procs || []) {
    const c = p.container && byId.get(p.container);
    const id = c ? c.Id : 'pid:' + p.pid;
    const u = users.get(id) || (c
      ? { id, container: nameOf(c), app: appOf(c), image: c.Image, state: c.State, mem: 0, sm: null, procs: [], self: false }
      : { id, container: null, app: null, name: p.name, pid: p.pid, state: 'host', mem: 0, sm: null, procs: [] });
    u.mem += p.mem > 0 ? p.mem : 0;
    if (p.sm >= 0) u.sm = (u.sm || 0) + p.sm;
    u.procs.push({ pid: p.pid, name: p.name, mem: p.mem, gpu: p.gpu });
    users.set(id, u);
  }
  // containers that are set up for the GPU but hold none of it right now (idle or stopped)
  await Promise.all(list.map(async c => {
    const conf = await gpuConfig(c);
    const u = users.get(c.Id);
    if (!conf.gpu && !u) return;
    const k = kindOf(c.Image, nameOf(c), conf.cmd);
    const x = u || { id: c.Id, container: nameOf(c), app: appOf(c), image: c.Image, state: c.State, mem: 0, sm: null, procs: [] };
    x.kind = k ? k.kind : null;
    x.ports = [...new Set((c.Ports || []).filter(p => p.PublicPort && p.Type === 'tcp').map(p => p.PublicPort))];
    users.set(c.Id, x);
  }));
  const sl = (await sleepers())[nodes.current().id] || {};
  for (const u of users.values()) if (sl[u.id] && u.state !== 'running') { u.state = 'sleeping'; u.wake = sl[u.id].ports; }
  for (const u of users.values()) if (!u.ports) u.ports = [];
  const out = [...users.values()].sort((a, b) => b.mem - a.mem || (a.state === 'running' ? -1 : 1));
  const A = await autoConf(), nid = nodes.current().id, seen = idle.get(nid) || new Map();
  for (const u of out) {
    if (!u.container) continue;
    u.keep = (A.keep[nid] || []).includes(u.container);
    u.autoHow = autoHow(u);
    const st = seen.get(u.container);
    if (A.enabled && u.state === 'running' && u.mem > 0 && u.autoHow && !u.keep && st && Date.now() - st.last > 45e3) u.autoIn = Math.max(0, st.last + A.minutes * 60e3 - Date.now()); // only once it has been idle for a while
  }
  return { gpus: r.gpus, nvidia: true, users: out, auto: { enabled: A.enabled, minutes: A.minutes } };
}

// --- unloading through the service's own API -----------------------------------------------------------------------
const http = (method, url, body) => call('gpu.http', { method, url, body: body ? JSON.stringify(body) : '' }, 30000);
const ok = r => r && r.status >= 200 && r.status < 300;
const json = r => { try { return JSON.parse(r.body); } catch { return null; } };

const FREE = {
  async comfy(base) {
    let r = await http('POST', base + '/free', { unload_models: true, free_memory: true });
    if (!r || !r.status) throw httpErr(409, 'gpu_unreachable');
    if (!ok(r)) r = await http('POST', base + '/api/free', { unload_models: true, free_memory: true });
    if (!ok(r)) throw httpErr(409, 'gpu_free_failed');
  },
  async ollama(base) {
    const ps = json(await http('GET', base + '/api/ps')) || {};
    for (const m of ps.models || []) await http('POST', base + '/api/generate', { model: m.name || m.model, keep_alive: 0 });
  },
  async llama(base) {
    const r = await http('GET', base + '/models');
    if (!r || !r.status) throw httpErr(409, 'gpu_unreachable');
    const d = ok(r) && json(r);
    // single-model llama-server has no /models: it cannot drop its model while running
    if (!d || !Array.isArray(d.data) || !d.data.some(m => m.status !== undefined)) throw httpErr(409, 'gpu_llama_single');
    for (const m of d.data) {
      const st = typeof m.status === 'object' ? m.status.value : m.status;
      if (st && st !== 'unloaded') await http('POST', base + '/models/unload', { model: m.id });
    }
  },
  async llamaswap(base) {
    const r = await http('GET', base + '/unload');
    if (!ok(r)) throw httpErr(409, 'gpu_free_failed');
  },
  async a1111(base) {
    const r = await http('POST', base + '/sdapi/v1/unload-checkpoint');
    if (!ok(r)) throw httpErr(409, 'gpu_free_failed');
  },
};

const router = express.Router();

// --- sleeping containers: remembered here, the ports are held by the agent of that machine ------------------------
const SFILE = path.join(DATA_DIR, 'gpu-sleep.json');
let sleepMap = null;
const sleepers = async () => { if (!sleepMap) sleepMap = await readJson(SFILE, {}); return sleepMap; };
const saveSleep = () => writeJson(SFILE, sleepMap);

async function sleepPorts(c, conf) {
  const pub = [...new Set((c.Ports || []).filter(p => p.PublicPort && p.Type === 'tcp' && !/:/.test(p.IP || '')).map(p => p.PublicPort))];
  if (pub.length) return pub;
  const k = kindOf(c.Image, nameOf(c), conf.cmd);
  return conf.host && k ? [k.port] : [];
}

// agents forget their held ports when they restart; re-hold them, and drop the ones whose container woke up
async function reconcile() {
  const all = await sleepers();
  for (const [nodeId, map] of Object.entries(all)) {
    if (!Object.keys(map).length) continue;
    const node = nodeId === 'local' ? nodes.local : nodes.find(nodeId);
    if (!node) { delete all[nodeId]; continue; }
    watchWakes(node);
    try {
      const held = new Set((await callOn(nodeId, 'gpu.parked', {}, 10000)).map(p => p.id));
      const list = await nodes.runIn(node, () => nodes.docker.listContainers({ all: true }));
      for (const [id, v] of Object.entries(map)) {
        const c = list.find(x => x.Id === id);
        if (!c || c.State === 'running') { delete map[id]; continue; }
        if (!held.has(id)) await callOn(nodeId, 'gpu.park', { id, ports: v.ports }, 10000).catch(() => {});
      }
    } catch { /* machine offline: try again later */ }
  }
  await saveSleep();
}
// --- making room for a service that wakes up --------------------------------------------------------------------
// The agent asks before starting a sleeping container. If the cards lack the memory it held last time, services that
// sit idle (no compute, no traffic for a minute or more, not pinned) are unloaded first, longest idle first. A service
// that is computing is never touched: then the waking one starts anyway and simply gets what is left.
const memPeak = new Map(); // node:container → largest VRAM seen (MiB)
const watching = new Set();
async function makeRoom(nid, id) {
  const all = await sleepers(), entry = (all[nid] || {})[id];
  const need = entry && entry.mem ? entry.mem * 1.1 + 256 : 0;
  if (!need) return;
  const snap = await snapshot();
  if (!snap.nvidia) return;
  // the cards it ran on last time (several cards with one model split across them: their free memory adds up)
  const on = entry.gpus && entry.gpus.length ? snap.gpus.filter(g => entry.gpus.includes(g.index)) : snap.gpus;
  const free = () => (entry.gpus && entry.gpus.length ? on.reduce((a, g) => a + g.memTotal - g.memUsed, 0) : Math.max(...on.map(g => g.memTotal - g.memUsed)));
  if (!on.length || free() >= need) return;
  const onIdx = new Set(on.map(g => g.index));
  const A = await autoConf(), seen = idle.get(nid) || new Map(), now = Date.now();
  const cand = snap.users.filter(u => u.container && u.state === 'running' && u.mem > 0 && u.autoHow && !u.keep && !((A.keep[nid] || []).includes(u.container))
    && (u.sm || 0) <= SM_BUSY && seen.has(u.container) && now - seen.get(u.container).last >= 60e3 && u.procs.some(p => onIdx.has(p.gpu)))
    .sort((a, b) => seen.get(a.container).last - seen.get(b.container).last);
  let got = free();
  const list = await nodes.docker.listContainers({ all: true });
  for (const u of cand) {
    if (got >= need) break;
    const c = list.find(x => x.Id === u.id); if (!c) continue;
    let how = u.autoHow;
    try {
      try { await act(c, how); } catch (e) { if (how === 'free' && ((u.ports || []).length || u.kind)) { how = 'sleep'; await act(c, how); } else throw e; }
      got += u.procs.filter(p => onIdx.has(p.gpu)).reduce((a, p) => a + Math.max(0, p.mem), 0);
      autoLog.unshift({ at: Date.now(), node: nid, name: u.app || u.container, how, mem: u.mem, for: entry.name });
      autoLog.length = Math.min(autoLog.length, 30);
    } catch { /* could not unload this one: try the next */ }
  }
}
async function watchWakes(node) {
  const nid = node.id || 'local';
  if (watching.has(nid)) return;
  watching.add(nid);
  try {
    while (Object.keys((await sleepers())[nid] || {}).length) {
      const ev = await nodes.runIn(node, () => callOn(nid, 'gpu.waitwake', { timeout: 25 }, 35000)).catch(() => null);
      if (!ev) { await new Promise(r => setTimeout(r, 10000)); continue; }
      if (!ev.id) continue;
      await nodes.runIn(node, () => makeRoom(nid, ev.id)).catch(() => {});
      await callOn(nid, 'gpu.go', { id: ev.id }, 10000).catch(() => {});
    }
  } finally { watching.delete(nid); }
}
setInterval(() => reconcile().catch(() => {}), 30000).unref();
setTimeout(() => reconcile().catch(() => {}), 8000).unref();

// --- automation: put a service to sleep after N minutes without use ------------------------------------------------
// "Without use" = no GPU compute (above a trace) and no network traffic to the container for the whole period, so a
// generation in progress, a chat answer or someone working in the app's page keeps it awake. Never something else:
// SolipOS does not take memory from one service to give it to another.
const AFILE = path.join(DATA_DIR, 'gpu-auto.json');
let autoCache = null;
const autoConf = async () => {
  if (!autoCache) autoCache = { enabled: true, minutes: 10, keep: {}, ...(await readJson(AFILE, {})) };
  return autoCache;
};
const saveAuto = () => writeJson(AFILE, autoCache);
const autoHow = u => (u.kind ? 'free' : (u.ports || []).length ? 'sleep' : null);
const idle = new Map(); // node id → Map(container name → { last, net, failAt })
const SM_BUSY = 3, NET_BUSY = 64 * 1024; // % compute, bytes per tick
const autoLog = [];

async function netBytes(id) {
  const st = await nodes.docker.getContainer(id).stats({ stream: false, 'one-shot': true }).catch(() => null);
  if (!st || !st.networks) return null; // host network: only the GPU tells
  return Object.values(st.networks).reduce((a, n) => a + (n.rx_bytes || 0) + (n.tx_bytes || 0), 0);
}

async function autoTick() {
  const A = await autoConf();
  if (!A.enabled) { idle.clear(); return; }
  const { appLock, locked } = require('./jobs');
  for (const node of [nodes.local, ...nodes.list().filter(n => !nodes.isOffline(n))]) {
    const nid = node.id || 'local';
    try {
      await nodes.runIn(node, async () => {
        const snap = await snapshot();
        if (!snap.nvidia) return;
        const seen = idle.get(nid) || new Map(); idle.set(nid, seen);
        const now = Date.now(), alive = new Set();
        for (const u of snap.users) {
          if (!u.container || u.state !== 'running') continue;
          alive.add(u.container);
          if (u.mem > 0) memPeak.set(nid + ':' + u.container, Math.max(memPeak.get(nid + ':' + u.container) || 0, u.mem));
          const net = await netBytes(u.id);
          const st = seen.get(u.container) || { last: now, net };
          const busy = (u.sm || 0) > SM_BUSY || (net != null && st.net != null && net - st.net > NET_BUSY) || !(u.mem > 0);
          if (busy) st.last = now;
          st.net = net;
          seen.set(u.container, st);
          if (busy || u.keep || !u.autoHow || now - st.last < A.minutes * 60e3) continue;
          if (st.failAt && now - st.failAt < 30 * 60e3) continue;
          if (locked(appLock(nid, u.app || u.container))) continue; // being updated, moved or backed up right now
          const c = (await nodes.docker.listContainers({ all: true })).find(x => x.Id === u.id);
          try {
            if (!c) continue;
            let how = u.autoHow;
            try { await act(c, how); }
            catch (e) { if (how === 'free' && ((u.ports || []).length || u.kind)) { how = 'sleep'; await act(c, how); } else throw e; }
            autoLog.unshift({ at: Date.now(), node: nid, name: u.app || u.container, how, mem: u.mem });
            autoLog.length = Math.min(autoLog.length, 30);
            st.last = Date.now();
          } catch (e) { st.failAt = Date.now(); autoLog.unshift({ at: Date.now(), node: nid, name: u.app || u.container, how: 'fail', error: e.message }); }
        }
        for (const k of seen.keys()) if (!alive.has(k)) seen.delete(k);
      });
    } catch { /* offline or no agent support: next tick */ }
  }
}
let ticking = false;
setInterval(() => { if (ticking) return; ticking = true; autoTick().catch(() => {}).finally(() => { ticking = false; }); }, 30000).unref();

router.put('/gpu/auto', wrap(async (req, res) => {
  const A = await autoConf(), b = req.body || {};
  if (typeof b.enabled === 'boolean') A.enabled = b.enabled;
  if (b.minutes != null) { const m = Math.round(+b.minutes); if (!(m >= 1 && m <= 1440)) throw httpErr(400, 'bad_request'); A.minutes = m; }
  await saveAuto();
  res.json({ enabled: A.enabled, minutes: A.minutes });
}));
router.post('/gpu/keep', wrap(async (req, res) => {
  const A = await autoConf(), nid = nodes.current().id, name = String((req.body || {}).name || '');
  if (!name) throw httpErr(400, 'bad_request');
  const set = new Set(A.keep[nid] || []);
  if ((req.body || {}).keep) set.add(name); else set.delete(name);
  A.keep[nid] = [...set];
  await saveAuto();
  res.json({ ok: true });
}));
router.get('/gpu/log', wrap(async (req, res) => res.json(autoLog)));

router.get('/gpu', wrap(async (req, res) => res.json(await snapshot({ lite: req.query.lite === '1' }))));

router.post('/gpu/:id/:how', wrap(async (req, res) => {
  const { id, how } = req.params;
  if (!/^[0-9a-f]{12,64}$/.test(id)) throw httpErr(400, 'bad_request');
  const c = (await nodes.docker.listContainers({ all: true })).find(x => x.Id.startsWith(id));
  if (!c) throw httpErr(404, 'container_not_found');
  await act(c, how);
  res.json({ ok: true });
}));

async function act(c, how) {
  const ct = nodes.docker.getContainer(c.Id);
  if (how === 'free') {
    const conf = await gpuConfig(c), k = kindOf(c.Image, nameOf(c), conf.cmd);
    if (!k) throw httpErr(409, 'gpu_free_unknown');
    if (c.State !== 'running') return;
    const base = baseUrl(c, conf, k);
    if (!base) throw httpErr(409, 'gpu_free_failed');
    await FREE[k.kind](base);
  } else if (how === 'sleep') {
    const ports = await sleepPorts(c, await gpuConfig(c));
    if (!ports.length) throw httpErr(409, 'gpu_sleep_noport');
    // how much it held: when it wakes up this is the room it will need
    const mine = await call('gpu.procs', { lite: false }, 15000).then(r => (r.procs || []).filter(p => p.container === c.Id)).catch(() => []);
    const held = mine.reduce((a, p) => a + Math.max(0, p.mem), 0), onGpus = [...new Set(mine.map(p => p.gpu))];
    await ct.stop({ t: 20 }).catch(e => { if (e.statusCode !== 304) throw e; });
    try { await call('gpu.park', { id: c.Id, ports }, 15000); }
    catch (e) { await ct.start().catch(() => {}); throw e.message === 'port_busy' ? httpErr(409, 'gpu_port_busy') : e; }
    const all = await sleepers(), nid = nodes.current().id;
    const prev = (all[nid] || {})[c.Id];
    (all[nid] = all[nid] || {})[c.Id] = { ports, name: nameOf(c), at: Date.now(), mem: Math.max(held, (prev && prev.mem) || 0, (memPeak.get(nid + ':' + nameOf(c)) || 0)), gpus: onGpus.length ? onGpus : (prev && prev.gpus) || [] };
    await saveSleep();
    watchWakes(nodes.current().local ? nodes.local : nodes.find(nid));
  } else {
    const all = await sleepers(), nid = nodes.current().id;
    if (all[nid] && all[nid][c.Id]) {
      await call('gpu.unpark', { id: c.Id }, 10000).catch(() => {});
      delete all[nid][c.Id]; await saveSleep();
    }
    if (how === 'restart') await ct.restart({ t: 20 });
    else if (how === 'stop') await ct.stop({ t: 20 }).catch(e => { if (e.statusCode !== 304) throw e; });
    else if (how === 'start') await ct.start().catch(e => { if (e.statusCode !== 304) throw e; });
    else throw httpErr(400, 'bad_request');
  }
  await new Promise(r => setTimeout(r, how === 'free' ? 1500 : 500)); // let the driver report the released memory
}

// a sleeping container is started from somewhere else (Containers, the app's Start): give its ports back first
async function release(match) {
  const all = await sleepers(), nid = nodes.current().id, map = all[nid];
  if (!map || !Object.keys(map).length) return;
  for (const id of Object.keys(map)) {
    if (!(await match(id, map[id]))) continue;
    await call('gpu.unpark', { id }, 10000).catch(() => {});
    delete map[id];
  }
  await saveSleep();
}
const wakeContainer = id => release(x => x.startsWith(id) || id.startsWith(x.slice(0, 12)));
const wakeProject = async name => {
  const map = ((await sleepers())[nodes.current().id]) || {};
  if (!Object.keys(map).length) return;
  const list = await nodes.docker.listContainers({ all: true }).catch(() => []);
  const ids = new Set(list.filter(c => appOf(c) === name).map(c => c.Id));
  return release(id => ids.has(id));
};

module.exports = { router, snapshot, wakeContainer, wakeProject };
