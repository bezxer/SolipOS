'use strict';
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const express = require('express');
const tar = require('tar');
const { DATA_DIR } = require('./config');
const { httpErr, wrap, writeJson, exists, readJson } = require('./util');
const { runJob, jlog, appLock } = require('./jobs');
const nodes = require('./nodes');
const apps = require('./apps');
const move = require('./move');
const storage = require('./storage');
const health = require('./monitor/health');
const notify = require('./monitor/notify');

const FILE = path.join(DATA_DIR, 'backups.json');
const LOCAL_ROOT = path.join(DATA_DIR, 'backups');
const DIR_NAME = 'SolipOS backups';
const SKIP_DATA = new Set(['metrics', 'collector', 'mnt', 'backups']);

let db = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })();
db.jobs = db.jobs || [];
const save = () => writeJson(FILE, db);
let running = null;

const safe = s => String(s || '').normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'x';
const stamp = (d = new Date()) => { const z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}-${z(d.getSeconds())}`; };
const nodeName = n => (n.local ? os.hostname() : n.name);
const itemDir = (item, n) => path.join(`${safe(nodeName(n))}-${n.id}`, item.kind === 'app' ? `app-${safe(item.name)}` : item.kind === 'folder' ? `folder-${safe(item.path)}` : 'solipos');

async function destRoot(dest) {
  if (dest && dest.storage) {
    const { dir } = await storage.ready(dest.storage);
    return path.join(dir, DIR_NAME);
  }
  return LOCAL_ROOT;
}

async function writeStream(stream, file) {
  const c = storage.counter();
  stream.on('error', e => c.destroy(e));
  await pipeline(stream, c, fs.createWriteStream(file));
  return c.bytes;
}

function demux(d, container, out) {
  return container.attach({ stream: true, stdout: true, stderr: true }).then(s => {
    const err = new PassThrough();
    let msg = '';
    err.on('data', b => { msg += b; });
    d.modem.demuxStream(s, out, err);
    s.on('end', () => out.end());
    return () => msg;
  });
}

async function volumeOut(node, vol, file) {
  const d = nodes.dockerFor(node);
  await move.ensureImage(d, move.HELPER);
  const c = await d.createContainer({ Image: move.HELPER, Cmd: ['tar', 'czf', '-', '-C', '/v', '.'], AttachStdout: true, AttachStderr: true, HostConfig: { Binds: [`${vol}:/v:ro`] }, Labels: { 'solipos.helper': '1' } });
  try {
    const out = new PassThrough();
    const errMsg = await demux(d, c, out);
    const write = writeStream(out, file);
    await c.start();
    const [r, size] = await Promise.all([c.wait(), write]);
    if (r.StatusCode !== 0) throw new Error(`volume ${vol}: ${errMsg().trim() || 'tar failed'}`);
    return size;
  } finally { await c.remove({ force: true }).catch(() => {}); }
}

async function volumeIn(node, vol, file) {
  const d = nodes.dockerFor(node);
  await move.ensureImage(d, move.HELPER);
  const v = await d.getVolume(vol).inspect().catch(() => null);
  if (v) {
    try { await d.getVolume(vol).remove(); } catch {
      const w = await d.createContainer({ Image: move.HELPER, Cmd: ['find', '/v', '-mindepth', '1', '-delete'], HostConfig: { Binds: [`${vol}:/v`] }, Labels: { 'solipos.helper': '1' } });
      try { await w.start(); await w.wait(); } finally { await w.remove({ force: true }).catch(() => {}); }
    }
  }
  await d.createVolume({ Name: vol, Labels: v ? v.Labels || {} : {} }).catch(() => {});
  const c = await d.createContainer({ Image: move.HELPER, Cmd: ['tar', 'xzf', '-', '-C', '/v'], OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true, AttachStderr: true, HostConfig: { Binds: [`${vol}:/v`] }, Labels: { 'solipos.helper': '1' } });
  try {
    const inp = await c.attach({ stream: true, hijack: true, stdin: true, stdout: true, stderr: true });
    await c.start();
    fs.createReadStream(file).pipe(inp);
    const r = await c.wait();
    if (r.StatusCode !== 0) throw new Error(`volume ${vol}: restore failed`);
  } finally { await c.remove({ force: true }).catch(() => {}); }
}

async function appPlan(meta, name) {
  if (meta.type !== 'container') return move.plan(meta, name);
  const binds = [], volumes = [];
  for (const c of await apps.appContainers(name, meta)) {
    const info = await nodes.docker.getContainer(c.Id).inspect();
    for (const m of info.Mounts || []) {
      if (m.Type === 'bind' && !/^\/(dev|proc|sys|run|var\/run)(\/|$)|^\/etc\//.test(m.Source)) binds.push(m.Source);
      if (m.Type === 'volume' && m.Name) volumes.push(m.Name);
    }
  }
  return { binds: [...new Set(binds)], volumes: [...new Set(volumes)] };
}

async function pauseApp(j, meta, name) {
  if (meta.type === 'compose') return move.stopApp(j, meta, name);
  for (const c of await apps.appContainers(name, meta)) await nodes.docker.getContainer(c.Id).stop().catch(() => {});
}

async function resumeApp(j, meta, name) {
  if (meta.type === 'compose') return apps.compose(j, name, meta.compose, ['start']);
  for (const c of await apps.appContainers(name, meta)) await nodes.docker.getContainer(c.Id).start().catch(() => {});
}

async function snapApp(j, job, item, node, dir) {
  const name = apps.checkName(item.name);
  return nodes.runIn(node, async () => {
    const meta = await apps.readMeta(name);
    const p = await appPlan(meta, name);
    const parts = [];
    let size = 0, stopped = false;
    const running = (await apps.appContainers(name, meta).catch(() => [])).some(c => c.State === 'running');
    if (job.stop && running) { jlog(j, `  stop ${name}\n`); await pauseApp(j, meta, name); stopped = true; }
    try {
      if (meta.type !== 'container') {
        jlog(j, '  app folder\n');
        size += await writeStream(await move.tarFrom(node, apps.hostAppDir(name), true), path.join(dir, 'app.tgz'));
        parts.push({ type: 'appdir', file: 'app.tgz', source: apps.hostAppDir(name) });
      }
      let i = 0;
      for (const b of move.isWin(node) ? [] : p.binds) {
        jlog(j, `  folder ${b}\n`);
        const f = `bind-${i++}.tgz`;
        try { size += await writeStream(await move.tarFrom(node, b), path.join(dir, f)); parts.push({ type: 'bind', file: f, source: b }); }
        catch (e) { jlog(j, `  ! ${b}: ${e.message}\n`); }
      }
      for (const v of p.volumes) {
        jlog(j, `  volume ${v}\n`);
        const f = `volume-${safe(v)}.tgz`;
        size += await volumeOut(node, v, path.join(dir, f));
        parts.push({ type: 'volume', file: f, source: v });
      }
    } finally {
      if (stopped) { jlog(j, `  start ${name}\n`); await resumeApp(j, meta, name).catch(e => jlog(j, `  ! ${e.message}\n`)); }
    }
    return { size, parts, meta, plan: p, stopped };
  });
}

async function snapFolder(j, item, node, dir) {
  jlog(j, `  folder ${item.path}\n`);
  const size = await writeStream(await move.tarFrom(node, item.path), path.join(dir, 'folder.tgz'));
  return { size, parts: [{ type: 'folder', file: 'folder.tgz', source: item.path }] };
}

async function snapSolipos(j, dir) {
  jlog(j, '  SolipOS settings\n');
  const list = (await fsp.readdir(DATA_DIR)).filter(n => !SKIP_DATA.has(n) && !n.endsWith('.tmp'));
  const size = await writeStream(tar.c({ gzip: true, cwd: DATA_DIR }, list), path.join(dir, 'solipos.tgz'));
  return { size, parts: [{ type: 'solipos', file: 'solipos.tgz', source: DATA_DIR }] };
}

async function prune(base, job) {
  const keep = Math.max(1, job.keep || 7);
  const snaps = [];
  for (const s of await fsp.readdir(base).catch(() => [])) {
    const m = await readJson(path.join(base, s, 'manifest.json'), null);
    if (m && m.job && m.job.id === job.id) snaps.push(s);
  }
  snaps.sort();
  for (const s of snaps.slice(0, Math.max(0, snaps.length - keep))) await fsp.rm(path.join(base, s), { recursive: true, force: true });
}

async function runBackup(j, job) {
  const t0 = Date.now();
  const rootDir = await destRoot(job.dest);
  const errors = [];
  let total = 0;
  for (const item of job.items) {
    const node = item.kind === 'solipos' ? nodes.local : nodes.find(item.node);
    const label = item.kind === 'app' ? item.name : item.kind === 'folder' ? item.path : 'SolipOS';
    jlog(j, `${label}${node ? ' · ' + nodeName(node) : ''}\n`);
    if (!node) { errors.push(`${label}: node_not_found`); jlog(j, '  ! node_not_found\n'); continue; }
    const base = path.join(rootDir, itemDir(item, node));
    const dir = path.join(base, stamp());
    const it0 = Date.now();
    try {
      await fsp.mkdir(dir, { recursive: true });
      const r = item.kind === 'app' ? await snapApp(j, job, item, node, dir) : item.kind === 'folder' ? await snapFolder(j, item, node, dir) : await snapSolipos(j, dir);
      const manifest = { v: 1, kind: item.kind, node: { id: node.id, name: nodeName(node), os: node.local ? 'linux' : node.os, sep: node.sep || '/' }, app: item.name || null, path: item.path || null, meta: r.meta || null, plan: r.plan || null, parts: r.parts, size: r.size, stopped: !!r.stopped, created: Date.now(), duration: Date.now() - it0, job: { id: job.id, name: job.name }, by: os.hostname() };
      await writeJson(path.join(dir, 'manifest.json'), manifest);
      total += r.size;
      jlog(j, `  ${(r.size / 1048576).toFixed(1)} MB\n`);
      await prune(base, job);
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
      jlog(j, `  ! ${e.message}\n`);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  job.last = { at: Date.now(), ok: !errors.length, error: errors.join('; '), size: total, duration: Date.now() - t0, run: j.id };
  await save();
  if (errors.length) { if (job.notify !== 'none') notify.sendRaw(2, 'bk.n.fail', { n: job.name, e: errors.join('; ').slice(0, 300) }); throw new Error(errors.join('; ')); }
  if (job.notify === 'all') notify.sendRaw(0, 'bk.n.ok', { n: job.name, s: `${(total / 1048576).toFixed(1)} MB` });
}

let chain = Promise.resolve();
const pending = new Map();

function start(job) {
  if (pending.has(job.id)) return pending.get(job.id);
  const run = runJob(`backup ${job.name}`, j => {
    const p = chain.then(async () => {
      running = { jobId: job.id, run: j };
      try { await runBackup(j, job); } finally { running = null; pending.delete(job.id); }
    });
    chain = p.catch(() => {});
    return p;
  });
  pending.set(job.id, run);
  return run;
}

function tzParts(d = new Date()) {
  const tz = health.cfg().notify.timezone || undefined;
  try {
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour12: false }).formatToParts(d);
    const g = k => (f.find(p => p.type === k) || {}).value;
    return { hm: `${g('hour')}:${g('minute')}`, day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), date: `${g('year')}-${g('month')}-${g('day')}` };
  } catch { return { hm: d.toTimeString().slice(0, 5), day: d.getDay(), date: d.toISOString().slice(0, 10) }; }
}

function due(job, now = new Date()) {
  const s = job.schedule || {};
  if (!job.enabled || !s.type || s.type === 'manual') return false;
  const last = job.last ? job.last.at : job.created || 0;
  if (s.type === 'hours') return now - last >= Math.max(1, s.every || 6) * 3600e3 - 30e3;
  const p = tzParts(now), lp = tzParts(new Date(last));
  if (p.hm < (s.time || '03:00')) return false;
  if (lp.date === p.date && lp.hm >= (s.time || '03:00')) return false;
  if (s.type === 'weekly' && p.day !== (s.day ?? 1)) return false;
  if (s.type === 'weekly' && now - last < 6 * 86400e3) return false;
  return true;
}

function nextRun(job) {
  const s = job.schedule || {};
  if (!job.enabled || !s.type || s.type === 'manual') return 0;
  if (s.type === 'hours') return (job.last ? job.last.at : Date.now()) + Math.max(1, s.every || 6) * 3600e3;
  for (let m = 1; m <= 8 * 24 * 60; m += 1) {
    const d = new Date(Math.ceil(Date.now() / 60000) * 60000 + m * 60000);
    const p = tzParts(d);
    if (p.hm === (s.time || '03:00') && (s.type === 'daily' || p.day === (s.day ?? 1))) return d.getTime();
  }
  return 0;
}

setInterval(() => { for (const job of db.jobs) if (due(job)) start(job); }, 30000).unref();

function cleanJob(b, old) {
  const items = [];
  for (const it of (b && b.items) || []) {
    if (it.kind === 'app' && nodes.find(it.node) && /^[a-z0-9][a-z0-9_.-]*$/i.test(it.name || '')) items.push({ kind: 'app', node: it.node, name: it.name });
    else if (it.kind === 'folder' && nodes.find(it.node) && typeof it.path === 'string' && it.path.startsWith('/') && it.path.length > 1) items.push({ kind: 'folder', node: it.node, path: path.posix.normalize(it.path) });
    else if (it.kind === 'solipos' && !items.some(x => x.kind === 'solipos')) items.push({ kind: 'solipos' });
  }
  if (!items.length) throw httpErr(400, 'backup_empty');
  const dest = b.dest && b.dest.storage ? { storage: b.dest.storage } : { local: true };
  if (dest.storage && !storage.find(dest.storage)) throw httpErr(404, 'storage_not_found');
  const sc = b.schedule || {};
  const type = ['manual', 'hours', 'daily', 'weekly'].includes(sc.type) ? sc.type : 'manual';
  return {
    id: old ? old.id : crypto.randomBytes(5).toString('hex'),
    name: String(b.name || '').trim().slice(0, 80) || 'Backup',
    items, dest,
    schedule: { type, every: [1, 3, 6, 12].includes(+sc.every) ? +sc.every : 6, time: /^\d\d:\d\d$/.test(sc.time || '') ? sc.time : '03:00', day: Math.max(0, Math.min(6, +sc.day || 0)) },
    keep: Math.max(1, Math.min(365, +b.keep || 7)),
    stop: b.stop !== false,
    notify: ['fail', 'all', 'none'].includes(b.notify) ? b.notify : 'fail',
    enabled: b.enabled !== false,
    created: old ? old.created : Date.now(),
    last: old ? old.last : null,
  };
}

const pubJob = job => ({ ...job, next: nextRun(job), running: !!(running && running.jobId === job.id), queued: pending.has(job.id) && !(running && running.jobId === job.id), runId: pending.has(job.id) ? pending.get(job.id).id : null });

async function roots() {
  const out = [{ id: 'local', name: os.hostname(), dir: LOCAL_ROOT, local: true }];
  for (const st of storage.list()) {
    try { const { dir } = await storage.ready(st.id); out.push({ id: st.id, name: st.name, dir: path.join(dir, DIR_NAME) }); } catch (e) { out.push({ id: st.id, name: st.name, error: e.message }); }
  }
  return out;
}

async function scan() {
  const items = new Map(), errors = [];
  for (const r of await roots()) {
    if (r.error) { errors.push({ storage: r.id, name: r.name, error: r.error }); continue; }
    for (const nd of await fsp.readdir(r.dir).catch(() => [])) {
      for (const it of await fsp.readdir(path.join(r.dir, nd)).catch(() => [])) {
        for (const sn of await fsp.readdir(path.join(r.dir, nd, it)).catch(() => [])) {
          const m = await readJson(path.join(r.dir, nd, it, sn, 'manifest.json'), null);
          if (!m) continue;
          const key = `${r.id}:${nd}/${it}`;
          if (!items.has(key)) items.set(key, { key, storage: { id: r.id, name: r.name }, kind: m.kind, node: { ...m.node, exists: !!nodes.find(m.node.id) }, app: m.app, path: m.path, label: m.label || null, snapshots: [] });
          items.get(key).snapshots.push({ id: `${r.id}:${nd}/${it}/${sn}`, created: m.created, size: m.size, parts: m.parts.map(p => ({ type: p.type, source: p.source })), job: m.job, stopped: m.stopped });
        }
      }
    }
  }
  const list = [...items.values()];
  for (const i of list) i.snapshots.sort((a, b) => b.created - a.created);
  list.sort((a, b) => b.snapshots[0].created - a.snapshots[0].created);
  return { items: list, errors };
}

async function snapDir(id) {
  const m = String(id || '').match(/^([\w-]+):([^/]+\/[^/]+\/[^/]+)$/);
  if (!m || m[2].split('/').some(s => s === '..' || s === '.')) throw httpErr(400, 'bad_snapshot');
  const r = m[1] === 'local' ? LOCAL_ROOT : path.join((await storage.ready(m[1])).dir, DIR_NAME);
  const dir = path.join(r, m[2]);
  const man = await readJson(path.join(dir, 'manifest.json'), null);
  if (!man) throw httpErr(404, 'snapshot_not_found');
  return { dir, man };
}

async function restoreApp(j, dir, man, node) {
  const name = apps.checkName(man.app);
  const meta = man.meta;
  if (move.isWin(node) && man.parts.some(p => p.type === 'bind')) jlog(j, '! external folders are not restored on Windows\n');
  await nodes.runIn(node, async () => {
    const has = await exists(apps.metaFile(name));
    if (has) {
      const cur = await apps.readMeta(name);
      jlog(j, `stop ${name}\n`);
      if (cur.type === 'compose') await apps.composeDown(j, name, cur.compose).catch(e => jlog(j, `! ${e.message}\n`));
      else if (cur.type !== 'container') for (const c of await apps.appContainers(name, cur)) await nodes.docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
      else await pauseApp(j, cur, name);
    }
    for (const p of man.parts) {
      const file = path.join(dir, p.file);
      if (p.type === 'appdir') {
        jlog(j, 'app folder\n');
        const host = apps.hostAppDir(name);
        if (nodes.isLocal(node)) await fsp.rm(host, { recursive: true, force: true });
        else await nodes.agentJson(node, 'DELETE', `/api/agent/apps/${name}`).catch(() => {});
        await move.tarInto(node, host, fs.createReadStream(file), true);
        if (!nodes.isLocal(node)) {
          const mirror = apps.appDir(name);
          await fsp.rm(mirror, { recursive: true, force: true });
          await fsp.mkdir(mirror, { recursive: true });
          await pipeline(fs.createReadStream(file), tar.x({ cwd: mirror }));
          for (const d of await move.relativeData(meta, name).catch(() => [])) await fsp.rm(path.join(mirror, d), { recursive: true, force: true });
        }
      } else if (p.type === 'bind') {
        if (move.isWin(node)) continue;
        jlog(j, `folder ${p.source}\n`);
        await move.tarInto(node, p.source, fs.createReadStream(file));
      } else if (p.type === 'volume') {
        jlog(j, `volume ${p.source}\n`);
        await volumeIn(node, p.source, file);
      }
    }
    await writeJson(apps.metaFile(name), { ...meta, updated: Date.now(), restored: { at: Date.now(), from: man.created } });
    jlog(j, `start ${name}\n`);
    if (meta.type === 'container') await resumeApp(j, meta, name);
    else await move.startApp(j, meta, name);
  });
}

async function rollbackSnapshot(j, dir, man) {
  const su = require('./safeupdate');
  const node = nodes.current();
  await su.stopAll(man.images.map(i => i.name));
  jlog(j, 'images\n');
  await su.retag(j, man.images);
  jlog(j, 'data\n');
  await su.restoreParts(j, dir, man, node);
  const meta = man.app ? await apps.readMeta(man.app).catch(() => null) : null;
  if (meta && meta.type === 'compose') { await apps.compose(j, man.app, meta.compose, ['up', '-d', '--remove-orphans']); return; }
  if (meta && meta.type === 'dockerfile') { await apps.deploySingle(j, man.app, meta.image, meta.config || {}); return; }
  const { respawn } = require('./updates');
  for (const im of man.images) {
    const c = (await nodes.docker.listContainers({ all: true })).find(x => x.Names[0] === '/' + im.name);
    if (c) await respawn(j, await nodes.docker.getContainer(c.Id).inspect(), im.ref, im.running);
  }
}

async function wipeFolder(node, p) {
  if (nodes.isLocal(node)) {
    const abs = path.join(require('./config').FILES_ROOT, p);
    for (const n of await fsp.readdir(abs).catch(() => [])) await fsp.rm(path.join(abs, n), { recursive: true, force: true });
    return;
  }
  const res = await nodes.agentRequest(node, 'DELETE', `/api/files?path=${encodeURIComponent(p)}`);
  res.resume();
}

const router = express.Router();

router.get('/backup/jobs', (req, res) => res.json(db.jobs.map(pubJob)));
router.post('/backup/jobs', wrap(async (req, res) => { const job = cleanJob(req.body); db.jobs.push(job); await save(); res.json(pubJob(job)); }));
router.put('/backup/jobs/:id', wrap(async (req, res) => {
  const i = db.jobs.findIndex(x => x.id === req.params.id);
  if (i < 0) throw httpErr(404, 'backup_not_found');
  db.jobs[i] = cleanJob(req.body, db.jobs[i]);
  await save();
  res.json(pubJob(db.jobs[i]));
}));
router.delete('/backup/jobs/:id', wrap(async (req, res) => { db.jobs = db.jobs.filter(x => x.id !== req.params.id); await save(); res.json({ ok: true }); }));
router.post('/backup/jobs/:id/run', wrap(async (req, res) => {
  const job = db.jobs.find(x => x.id === req.params.id);
  if (!job) throw httpErr(404, 'backup_not_found');
  res.json({ job: start(job).id });
}));

router.get('/backup/dests', wrap(async (req, res) => {
  const list = await roots();
  res.json(list.map(r => ({ id: r.id, name: r.name, local: !!r.local, error: r.error || '' })));
}));

router.get('/backup/points', wrap(async (req, res) => res.json(await scan())));

router.get('/backup/snapshot', wrap(async (req, res) => {
  const { man } = await snapDir(req.query.id);
  const n = nodes.find(man.node.id);
  let present = false;
  if (man.kind === 'app' && n) present = await nodes.runIn(n, () => exists(apps.metaFile(man.app))).catch(() => false);
  res.json({ ...man, present, nodeExists: !!n });
}));

router.delete('/backup/snapshot', wrap(async (req, res) => {
  const { dir, man } = await snapDir(req.query.id);
  await fsp.rm(dir, { recursive: true, force: true });
  if (man.kind === 'update') await require('./safeupdate').forget(req.query.id);
  res.json({ ok: true });
}));

router.post('/backup/restore', wrap(async (req, res) => {
  const b = req.body || {};
  const { dir, man } = await snapDir(b.id);
  if (running) throw httpErr(409, 'backup_busy');
  if (man.kind === 'solipos') {
    const file = path.join(dir, 'solipos.tgz');
    const j = runJob('restore SolipOS', async j => {
      jlog(j, 'SolipOS settings\n');
      await pipeline(fs.createReadStream(file), tar.x({ cwd: DATA_DIR }));
      jlog(j, 'restart\n');
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 1500);
    });
    return res.json({ job: j.id, restart: true });
  }
  const node = nodes.find(b.node || man.node.id);
  if (!node) throw httpErr(404, 'node_not_found');
  if (man.kind === 'app') return res.json({ job: runJob(`restore ${man.app}`, j => restoreApp(j, dir, man, node), { lock: appLock(node.id, man.app) }).id });
  if (man.kind === 'update') {
    if (node.id !== man.node.id) throw httpErr(400, 'same_node_only');
    return res.json({ job: runJob(`restore ${man.label}`, j => nodes.runIn(node, () => rollbackSnapshot(j, dir, man))).id });
  }
  const target = String(b.path || man.path);
  if (!target.startsWith('/')) throw httpErr(400, 'bad_path');
  res.json({
    job: runJob(`restore ${target}`, async j => {
      if (b.wipe) { jlog(j, `clean ${target}\n`); await wipeFolder(node, target); }
      jlog(j, `folder ${target}\n`);
      await move.tarInto(node, target, fs.createReadStream(path.join(dir, 'folder.tgz')));
    }).id,
  });
}));

module.exports = { router, volumeIn, restoreApp, snapDir, scan, pauseApp };
