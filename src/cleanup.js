'use strict';
const path = require('path');
const express = require('express');
const { DATA_DIR } = require('./config');
const { httpErr, wrap, writeJson, readJson } = require('./util');
const { runJob, jlog } = require('./jobs');
const nodes = require('./nodes');

const STATE = path.join(DATA_DIR, 'cleanup-state.json');
const GB = 1024 ** 3;
const cache = new Map();
let state = null;
const loadState = async () => { if (!state) state = await readJson(STATE, {}); return state; };
const saveState = () => writeJson(STATE, state);

async function opts() {
  const s = await readJson(path.join(DATA_DIR, 'settings.json'), {});
  const c = s.cleanup || {};
  return { notify: [0, 20, 50, 100].includes(+c.notify) ? +c.notify : 50, auto: !!c.auto, autoImages: !!c.autoImages };
}

const anonVol = n => /^[0-9a-f]{64}$/.test(n);

async function protectedImages(nodeId) {
  const h = await require('./safeupdate').history().catch(() => []);
  const out = new Set();
  for (const e of h) if (e.snapshot && e.node && e.node.id === nodeId) for (const f of e.from || []) out.add(f.image);
  return out;
}

async function usage() {
  const d = nodes.docker, node = nodes.current();
  const dfOr = Promise.race([d.df(), new Promise((_, rej) => setTimeout(() => rej(new Error('df_timeout')), 25000))]).catch(async () => {
    const imgs = await d.listImages({ all: false });
    return { Images: imgs.map(i => ({ ...i, SharedSize: -1 })), Containers: [], Volumes: [], BuildCache: [], LayersSize: 0, partial: true };
  });
  const [df, cts, keep] = await Promise.all([dfOr, d.listContainers({ all: true }), protectedImages(node.id)]);
  const users = new Map();
  for (const c of cts) {
    const k = c.ImageID;
    if (!users.has(k)) users.set(k, []);
    users.get(k).push({ name: c.Names[0].slice(1), running: c.State === 'running' });
  }
  const images = (df.Images || []).map(i => {
    const tags = (i.RepoTags || []).filter(x => x !== '<none>:<none>');
    const used = users.get(i.Id) || [];
    const unique = i.SharedSize >= 0 ? Math.max(0, i.Size - i.SharedSize) : i.Size;
    return { id: i.Id, tags, created: i.Created * 1000, size: i.Size, unique, used, dangling: !tags.length, keep: keep.has(i.Id.slice(7, 19)) ? 'snapshot' : null };
  });
  const containers = (df.partial ? cts.map(c => ({ ...c, SizeRw: 0 })) : (df.Containers || [])).filter(c => c.State !== 'running' && c.State !== 'restarting' && c.State !== 'paused').map(c => ({
    id: c.Id, name: c.Names[0].slice(1), image: c.Image, state: c.State, status: c.Status, size: c.SizeRw || 0, created: c.Created * 1000,
    app: (c.Labels || {})['com.docker.compose.project'] || (c.Labels || {})['solipos.app'] || null,
  }));
  const volumes = (df.Volumes || []).filter(v => v.UsageData && v.UsageData.RefCount === 0).map(v => ({
    name: v.Name, size: Math.max(0, v.UsageData.Size || 0), anon: anonVol(v.Name), created: v.CreatedAt ? Date.parse(v.CreatedAt) : 0,
    app: (v.Labels || {})['com.docker.compose.project'] || null,
  }));
  const bc = df.BuildCache || [];
  const build = { size: bc.filter(b => !b.Shared).reduce((a, b) => a + (b.Size || 0), 0), free: bc.filter(b => !b.InUse && !b.Shared).reduce((a, b) => a + (b.Size || 0), 0), count: bc.length, shared: bc.filter(b => b.Shared).reduce((a, b) => a + (b.Size || 0), 0) };
  const unused = images.filter(i => !i.used.length && !i.keep);
  const sum = l => l.reduce((a, b) => a + b, 0);
  const summary = {
    images: { count: unused.length, size: sum(unused.map(i => i.unique)) },
    dangling: { count: unused.filter(i => i.dangling).length, size: sum(unused.filter(i => i.dangling).map(i => i.unique)) },
    build: { count: build.count, size: build.free },
    containers: { count: containers.length, size: sum(containers.map(c => c.size)) },
    volumes: { count: volumes.length, size: sum(volumes.map(v => v.size)) },
    total: { images: images.length, layers: df.LayersSize || 0 },
  };
  summary.reclaim = summary.images.size + summary.build.size + summary.containers.size;
  const r = { at: Date.now(), summary, images, containers, volumes, build, partial: !!df.partial };
  cache.set(node.id, r);
  return r;
}

async function clean(j, sel) {
  const d = nodes.docker;
  const before = await d.df();
  let freedBuild = 0, n = 0, failed = 0;
  const volSize = new Map((before.Volumes || []).map(v => [v.Name, (v.UsageData && v.UsageData.Size) || 0]));
  const ctSize = new Map((before.Containers || []).map(c => [c.Id, c.SizeRw || 0]));
  let extra = 0;
  for (const id of sel.containers || []) {
    try { await d.getContainer(id).remove({ v: false }); extra += ctSize.get(id) || 0; n++; jlog(j, `container ${id.slice(0, 12)}\n`); }
    catch (e) { failed++; jlog(j, `! container ${id.slice(0, 12)}: ${e.json && e.json.message || e.message}\n`); }
  }
  for (const id of sel.images || []) {
    try { await d.getImage(id).remove({ force: false, noprune: false }); n++; jlog(j, `image ${id.slice(7, 19)}\n`); }
    catch (e) {
      const m = (e.json && e.json.message) || e.message;
      if (/must be forced|referenced in multiple repositories/i.test(m)) {
        try { await d.getImage(id).remove({ force: true }); n++; jlog(j, `image ${id.slice(7, 19)}\n`); continue; } catch {}
      }
      failed++; jlog(j, `! image ${id.slice(7, 19)}: ${m}\n`);
    }
  }
  for (const name of sel.volumes || []) {
    try { await d.getVolume(name).remove(); extra += volSize.get(name) || 0; n++; jlog(j, `volume ${name}\n`); }
    catch (e) { failed++; jlog(j, `! volume ${name}: ${e.json && e.json.message || e.message}\n`); }
  }
  if (sel.build) {
    try {
      const r = await new Promise((res, rej) => d.modem.dial({ path: '/build/prune?', method: 'POST', options: { all: true }, statusCodes: { 200: true, 500: 'server error' } }, (e, x) => e ? rej(e) : res(x)));
      freedBuild = r.SpaceReclaimed || 0; jlog(j, `build cache: ${(r.CachesDeleted || []).length}\n`);
    }
    catch (e) { failed++; jlog(j, `! build cache: ${e.json && e.json.message || e.message}\n`); }
  }
  const after = await d.df().catch(() => before);
  const freed = Math.max(0, (before.LayersSize || 0) - (after.LayersSize || 0)) + freedBuild + extra;
  jlog(j, `\nfreed ${(freed / GB).toFixed(2)} GB\n`);
  cache.delete(nodes.current().id);
  return { freed, n, failed };
}

function safeSelection(u, withImages) {
  const old = Date.now() - 14 * 86400e3;
  return {
    images: u.images.filter(i => !i.used.length && !i.keep && (i.dangling || (withImages && i.created < old))).map(i => i.id),
    build: true,
  };
}

const router = express.Router();

router.get('/cleanup', wrap(async (req, res) => {
  const node = nodes.current();
  const c = cache.get(node.id);
  if (c && req.query.fresh !== '1' && Date.now() - c.at < 60e3) return res.json(c);
  res.json(await usage());
}));

router.get('/cleanup/summary', wrap(async (req, res) => {
  const node = nodes.current();
  const c = cache.get(node.id);
  if (c && Date.now() - c.at < 10 * 60e3) return res.json({ at: c.at, ...c.summary });
  if (c) { usage().catch(() => {}); return res.json({ at: c.at, ...c.summary }); }
  const u = await usage();
  res.json({ at: u.at, ...u.summary });
}));

router.post('/cleanup', wrap(async (req, res) => {
  const b = req.body || {};
  const sel = {
    images: Array.isArray(b.images) ? b.images.map(String) : [],
    containers: Array.isArray(b.containers) ? b.containers.map(String) : [],
    volumes: Array.isArray(b.volumes) ? b.volumes.map(String) : [],
    build: !!b.build,
  };
  if (!sel.images.length && !sel.containers.length && !sel.volumes.length && !sel.build) throw httpErr(400, 'nothing');
  const j = runJob('cleanup', async j => { j.result = await clean(j, sel); });
  res.json({ job: j.id });
}));

async function sweep() {
  const o = await opts();
  if (!o.notify && !o.auto) return;
  const st = await loadState();
  const notify = require('./monitor/notify');
  for (const n of [nodes.local, ...nodes.list()]) {
    const pub = nodes.publicNode(n);
    if (!pub.online) continue;
    const s = st[n.id] || (st[n.id] = {});
    try {
      await nodes.runIn(n, async () => {
        let u = await usage();
        if (o.auto && Date.now() - (s.auto || 0) > 7 * 86400e3) {
          const sel = safeSelection(u, o.autoImages);
          const j = { log: '' };
          const r = await clean(j, sel);
          s.auto = Date.now(); s.autoFreed = r.freed;
          if (r.freed > GB) notify.sendRaw(0, 'cl.n.auto', { m: pub.name || 'server', s: (r.freed / GB).toFixed(1) });
          u = await usage();
        }
        const gb = u.summary.reclaim / GB;
        if (o.notify && gb >= o.notify && Date.now() - (s.notified || 0) > 24 * 3600e3) {
          s.notified = Date.now();
          notify.sendRaw(1, 'cl.n.much', { m: pub.name || 'server', s: gb.toFixed(0) });
        }
      });
    } catch {}
  }
  await saveState();
}

setTimeout(() => { sweep().catch(() => {}); setInterval(() => sweep().catch(() => {}), 6 * 3600e3).unref(); }, 120e3).unref();

module.exports = { router, usage };
