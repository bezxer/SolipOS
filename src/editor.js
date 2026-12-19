'use strict';
const path = require('path');
const fsp = require('fs').promises;
const express = require('express');
const { docker } = require('./nodes');
const { httpErr, wrap, writeJson } = require('./util');
const { runJob, jlog } = require('./jobs');
const { withTag, isSelf, pullImage } = require('./docker');
const { networkPlan, replaceContainer } = require('./recreate');
const S = require('./spec');
const apps = require('./apps');

async function ensureImage(j, ref) {
  try { return await docker.getImage(ref).inspect(); } catch {}
  jlog(j, `pull ${ref}\n`);
  await pullImage(withTag(ref));
  return docker.getImage(withTag(ref)).inspect();
}

function plan(spec, old) {
  const n = spec.network;
  const mode = n.mode === 'custom' ? n.networks[0] : n.mode === 'container' ? `container:${n.container}` : n.mode;
  return networkPlan(old, mode, n.mode === 'custom' ? n.networks : n.mode === 'bridge' ? ['bridge'] : []);
}

async function checkPorts(spec, selfId) {
  const used = new Map();
  for (const c of await docker.listContainers()) {
    if (c.Id === selfId) continue;
    for (const p of c.Ports) if (p.PublicPort) used.set(`${p.PublicPort}/${p.Type}`, c.Names[0].slice(1));
  }
  for (const p of spec.ports) {
    if (!p.host || p.host.includes('-')) continue;
    const who = used.get(`${p.host}/${p.proto}`);
    if (who) throw httpErr(409, `port_busy:${p.host}:${who}`);
  }
}

async function applyContainer(j, info, spec, ctx) {
  const img = await ensureImage(j, spec.image);
  const oldImg = await docker.getImage(info.Image).inspect().catch(() => ({ Config: {} }));
  const { cfg, host } = S.createBody(spec, info, oldImg.Config);
  const p = plan(spec, info);
  const name = spec.name || info.Name.slice(1);
  jlog(j, `${name}: recreate (${img.Id.slice(7, 19)})\n`);
  await replaceContainer(j, info, { name, ...cfg, HostConfig: host, NetworkingConfig: p.NetworkingConfig }, p.extra);
  const old = info.Name.slice(1);
  if (ctx.meta && ctx.meta.type === 'container' && old !== name) {
    const m = { ...ctx.meta, updated: Date.now() };
    if (m.containers) m.containers = m.containers.map(n => (n === old ? name : n)); else m.container = name;
    await writeJson(apps.metaFile(ctx.app), m);
  }
  jlog(j, `${name}: done\n`);
}

async function applyCompose(j, info, spec, ctx) {
  const { file, doc } = await S.readService(ctx);
  const vols = new Set(((await docker.listVolumes()).Volumes || []).map(v => v.Name));
  S.writeService(doc, ctx.service, spec, { project: ctx.project, currentName: info.Name.slice(1), volumes: vols });
  const text = doc.toString({ lineWidth: 0, nullStr: '' });
  await fsp.writeFile(file + '.bak', await fsp.readFile(file));
  await fsp.writeFile(file, text);
  jlog(j, `${path.basename(file)}: service ${ctx.service} updated\n`);
  const up = () => apps.compose(j, ctx.project, ctx.meta.compose, ['up', '-d', '--remove-orphans']);
  try {
    await up();
  } catch (e) {
    jlog(j, 'restore previous compose file\n');
    await fsp.rename(file + '.bak', file);
    await up().catch(() => {});
    throw e;
  }
  await fsp.rm(file + '.bak', { force: true });
  await writeJson(apps.metaFile(ctx.app), { ...ctx.meta, updated: Date.now() });
}

async function createContainer(j, spec) {
  await ensureImage(j, spec.image);
  const { cfg, host } = S.createBody(spec, null, null);
  const p = plan(spec, null);
  const c = await docker.createContainer({ name: spec.name || undefined, ...cfg, Image: spec.image, HostConfig: host, NetworkingConfig: p.NetworkingConfig });
  for (const n of p.extra) await docker.getNetwork(n.name).connect({ Container: c.id, EndpointConfig: n.cfg });
  await c.start();
  jlog(j, `${spec.name || c.id.slice(0, 12)}: started\n`);
}

const router = express.Router();

router.get('/containers/:id/spec', wrap(async (req, res) => res.json(await S.describe(req.params.id))));

router.put('/containers/:id/spec', wrap(async (req, res) => {
  const info = await docker.getContainer(req.params.id).inspect();
  if (isSelf(info.Id)) throw httpErr(400, 'self_edit');
  const ctx = await S.contextOf(info);
  const spec = S.cleanSpec(req.body && req.body.spec, { compose: ctx.kind === 'compose-app' });
  if (req.query.force !== '1') await checkPorts(spec, info.Id);
  const name = spec.name || info.Name.slice(1);
  const j = runJob('edit ' + name, jj => (ctx.kind === 'compose-app' ? applyCompose(jj, info, spec, ctx) : applyContainer(jj, info, spec, ctx)));
  res.json({ job: j.id, name });
}));

router.post('/containers', wrap(async (req, res) => {
  const spec = S.cleanSpec(req.body && req.body.spec);
  if (req.query.force !== '1') await checkPorts(spec, null);
  if (spec.name && (await docker.listContainers({ all: true, filters: { name: [`^/${spec.name}$`] } })).length) throw httpErr(409, 'name_taken');
  const j = runJob('create ' + (spec.name || spec.image), jj => createContainer(jj, spec));
  res.json({ job: j.id, name: spec.name });
}));

router.post('/spec/compose', wrap(async (req, res) => {
  res.json({ yaml: S.serviceYaml(S.cleanSpec(req.body && req.body.spec, { compose: true })) });
}));

router.get('/image-info', wrap(async (req, res) => {
  const ref = String(req.query.ref || '').trim();
  if (!ref) throw httpErr(400, 'image_required');
  const img = await docker.getImage(ref).inspect().catch(() => docker.getImage(withTag(ref)).inspect()).catch(() => null);
  if (!img) return res.json({ local: false });
  res.json({ local: true, ...S.imageHints(img) });
}));

router.post('/image-info/pull', wrap(async (req, res) => {
  const ref = String((req.body && req.body.ref) || '').trim();
  if (!ref) throw httpErr(400, 'image_required');
  await pullImage(withTag(ref));
  res.json({ local: true, ...S.imageHints(await docker.getImage(withTag(ref)).inspect()) });
}));

router.get('/volumes', wrap(async (req, res) => {
  const r = await docker.listVolumes();
  res.json((r.Volumes || []).map(v => ({ name: v.Name, project: (v.Labels || {})['com.docker.compose.project'] || '' })).sort((a, b) => a.name.localeCompare(b.name)));
}));

router.get('/networks', wrap(async (req, res) => {
  const list = await docker.listNetworks();
  res.json(list.filter(n => !['host', 'none', 'bridge'].includes(n.Name)).map(n => ({ name: n.Name, driver: n.Driver })).sort((a, b) => a.name.localeCompare(b.name)));
}));

module.exports = { router };
