'use strict';
const path = require('path');
const express = require('express');
const { DATA_DIR } = require('./config');
const { httpErr, wrap, writeJson, readJson, exists } = require('./util');
const { runJob, jlog } = require('./jobs');
const nodes = require('./nodes');
const apps = require('./apps');
const backup = require('./backup');
const notify = require('./monitor/notify');

const FILE = path.join(DATA_DIR, 'recovered.json');
let db = null;
const load = async () => { if (!db) db = await readJson(FILE, {}); return db; };
const save = () => writeJson(FILE, db);

async function candidates(nodeId) {
  const { items } = await backup.scan();
  return items.filter(i => i.kind === 'app' && i.node.id === nodeId).map(i => ({ app: i.app, snapshot: i.snapshots[0].id, created: i.snapshots[0].created, size: i.snapshots[0].size, storage: i.storage.name, count: i.snapshots.length }));
}

nodes.events.on('up', async n => {
  try {
    const d = await load();
    const list = (d[n.id] || []).filter(r => !r.handled);
    if (!list.length) return;
    const running = await nodes.runIn(n, async () => {
      const out = [];
      for (const r of list) {
        const cs = await apps.appContainers(r.app, await apps.readMeta(r.app).catch(() => ({ type: 'compose' }))).catch(() => []);
        if (cs.some(c => c.State === 'running')) out.push(r.app);
      }
      return out;
    });
    for (const r of list) r.back = Date.now(), r.running = running.includes(r.app);
    await save();
    if (running.length) notify.sendRaw(1, 'rc.n.back', { m: n.name, a: running.join(', ') });
  } catch {}
});

const router = express.Router();

router.get('/recover', wrap(async (req, res) => {
  const d = await load();
  const out = {};
  for (const [id, list] of Object.entries(d)) {
    const open = list.filter(r => !r.handled);
    if (open.length && nodes.find(id)) out[id] = open;
  }
  res.json(out);
}));

router.get('/recover/:node', wrap(async (req, res) => {
  const n = nodes.find(req.params.node);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  res.json({ apps: await candidates(n.id) });
}));

router.post('/recover', wrap(async (req, res) => {
  const b = req.body || {};
  const from = nodes.find(b.from), to = nodes.find(b.to);
  if (!from || from.local) throw httpErr(404, 'node_not_found');
  if (!to || to.id === from.id) throw httpErr(400, 'bad_target');
  const pub = nodes.publicNode(to);
  if (!pub.online) throw httpErr(409, 'node_offline');
  const want = new Set(b.apps || []);
  const list = (await candidates(from.id)).filter(c => want.has(c.app));
  if (!list.length) throw httpErr(400, 'nothing');
  const j = runJob(`recover ${from.name}`, async j => {
    const d = await load();
    const done = [], failed = [];
    for (const c of list) {
      jlog(j, `${c.app} → ${pub.name}\n`);
      try {
        const taken = await nodes.runIn(to, () => exists(apps.metaFile(c.app)));
        if (taken) throw new Error('app_exists');
        const { dir, man } = await backup.snapDir(c.snapshot);
        await backup.restoreApp(j, dir, man, to);
        done.push(c.app);
        d[from.id] = (d[from.id] || []).filter(r => r.app !== c.app);
        d[from.id].push({ app: c.app, to: to.id, toName: pub.name, at: Date.now(), from: c.created });
        await save();
      } catch (e) { failed.push(c.app); jlog(j, `! ${c.app}: ${e.message}\n`); }
    }
    jlog(j, `\n${done.length} / ${list.length}\n`);
    if (failed.length) throw new Error(done.length ? 'some_failed' : 'recover_failed');
  });
  res.json({ job: j.id });
}));

router.post('/recover/:node/stop', wrap(async (req, res) => {
  const n = nodes.find(req.params.node);
  if (!n) throw httpErr(404, 'node_not_found');
  const d = await load();
  const list = (d[n.id] || []).filter(r => !r.handled);
  const j = runJob(`stop on ${n.name}`, async j => {
    await nodes.runIn(n, async () => {
      for (const r of list) {
        const meta = await apps.readMeta(r.app).catch(() => null);
        if (!meta) continue;
        jlog(j, `stop ${r.app}\n`);
        await backup.pauseApp(j, meta, r.app).catch(e => jlog(j, `! ${e.message}\n`));
      }
    });
    for (const r of list) r.handled = Date.now();
    await save();
  });
  res.json({ job: j.id });
}));

router.post('/recover/:node/dismiss', wrap(async (req, res) => {
  const d = await load();
  for (const r of d[req.params.node] || []) r.handled = Date.now();
  await save();
  res.json({ ok: true });
}));

module.exports = { router };
