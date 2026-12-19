'use strict';
const path = require('path');
const fsp = require('fs').promises;
const { PassThrough } = require('stream');
const express = require('express');
const tar = require('tar');
const YAML = require('yaml');
const { FILES_ROOT } = require('./config');
const { httpErr, wrap, exists, writeJson } = require('./util');
const { runJob, jlog, appLock } = require('./jobs');
const nodes = require('./nodes');
const apps = require('./apps');
const S = require('./spec');

const HELPER = 'alpine:3.20';
const SKIP_BIND = /^\/(dev|proc|sys|run|var\/run)(\/|$)|^\/etc\/(localtime|timezone|hostname|hosts|resolv\.conf)$|^\/$/;
const isWin = n => !nodes.isLocal(n) && n.sep === '\\';
const virt = (n, p) => (isWin(n) ? '/' + p.replace(/\\/g, '/') : p);

async function readText(res) {
  let t = '';
  for await (const c of res) t += c;
  return t;
}

async function agentOk(res) {
  const t = await readText(res);
  if (res.statusCode >= 400) throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error');
}

const localPath = (p, direct) => (direct ? p : path.join(FILES_ROOT, p));

async function tarFrom(node, hostPath, direct = false) {
  if (nodes.isLocal(node)) {
    const p = localPath(hostPath, direct);
    if (!(await exists(p))) throw httpErr(404, `missing: ${hostPath}`);
    return tar.c({ gzip: true, cwd: p }, ['.']);
  }
  return nodes.agentRequest(node, 'GET', `/api/agent/tar?path=${encodeURIComponent(virt(node, hostPath))}`, { timeout: 0 }).then(res => {
    if (res.statusCode >= 400) return readText(res).then(t => { throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error'); });
    return res;
  });
}

async function tarInto(node, hostPath, stream, direct = false) {
  if (nodes.isLocal(node)) {
    const p = localPath(hostPath, direct);
    await fsp.mkdir(p, { recursive: true });
    await new Promise((res, rej) => stream.pipe(tar.x({ cwd: p, preserveOwner: true })).on('finish', res).on('error', rej));
    return;
  }
  await agentOk(await nodes.agentRequest(node, 'PUT', `/api/agent/untar?path=${encodeURIComponent(virt(node, hostPath))}`, { body: stream, timeout: 0, headers: { 'content-type': 'application/gzip' } }));
}

async function ensureImage(d, ref) {
  try { await d.getImage(ref).inspect(); return; } catch {}
  await new Promise((resolve, reject) => d.pull(ref, (err, s) => (err ? reject(err) : d.modem.followProgress(s, e => (e ? reject(e) : resolve())))));
}

async function copyVolume(j, src, dst, vol) {
  const sd = nodes.dockerFor(src), dd = nodes.dockerFor(dst);
  jlog(j, `volume ${vol}\n`);
  await Promise.all([ensureImage(sd, HELPER), ensureImage(dd, HELPER)]);
  await dd.createVolume({ Name: vol }).catch(() => {});
  const reader = await sd.createContainer({ Image: HELPER, Cmd: ['tar', 'czf', '-', '-C', '/v', '.'], AttachStdout: true, AttachStderr: true, HostConfig: { Binds: [`${vol}:/v:ro`] } });
  const writer = await dd.createContainer({ Image: HELPER, Cmd: ['tar', 'xzf', '-', '-C', '/v'], OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true, AttachStderr: true, HostConfig: { Binds: [`${vol}:/v`] } });
  try {
    const out = await reader.attach({ stream: true, stdout: true, stderr: true });
    const inp = await writer.attach({ stream: true, hijack: true, stdin: true, stdout: true, stderr: true });
    const data = new PassThrough();
    const errs = new PassThrough();
    sd.modem.demuxStream(out, data, errs);
    errs.on('data', d => jlog(j, d.toString()));
    out.on('end', () => data.end());
    await writer.start();
    await reader.start();
    data.pipe(inp);
    data.on('end', () => inp.end());
    const [r1, r2] = await Promise.all([reader.wait(), writer.wait()]);
    if (r1.StatusCode !== 0 || r2.StatusCode !== 0) throw new Error(`volume ${vol}: copy failed`);
  } finally {
    await reader.remove({ force: true }).catch(() => {});
    await writer.remove({ force: true }).catch(() => {});
  }
}

async function plan(meta, name) {
  const binds = [], volumes = [];
  const add = (source, top = {}) => {
    if (!source) return;
    if (/^[/.~]/.test(source)) {
      if (source.startsWith('.')) return;
      if (!SKIP_BIND.test(source)) binds.push(source);
      return;
    }
    const decl = (top || {})[source];
    volumes.push(decl && decl.name ? decl.name : decl && decl.external ? source : meta.type === 'compose' ? `${name}_${source}` : source);
  };
  if (meta.type === 'compose') {
    const doc = YAML.parse(await fsp.readFile(path.join(apps.appDir(name), meta.compose), 'utf8')) || {};
    for (const svc of Object.values(doc.services || {})) {
      for (const v of S.specFromService(svc || {}, name).volumes) add(v.source, doc.volumes);
    }
  } else {
    for (const line of String((meta.config || {}).volumes || '').split('\n').map(s => s.trim()).filter(Boolean)) add(line.split(':')[0]);
  }
  return { binds: [...new Set(binds)], volumes: [...new Set(volumes)] };
}

async function stopApp(j, meta, name) {
  if (meta.type === 'compose') return apps.compose(j, name, meta.compose, ['stop']);
  for (const c of await apps.appContainers(name, meta)) await nodes.docker.getContainer(c.Id).stop().catch(() => {});
}

async function startApp(j, meta, name) {
  if (meta.type === 'compose') return apps.compose(j, name, meta.compose, ['up', '-d', '--build', '--remove-orphans']);
  if (meta.type === 'dockerfile') await apps.dsh(j, ['build', '-t', meta.image, '.'], { cwd: apps.appDir(name) });
  return apps.deploySingle(j, name, meta.image, meta.config || {});
}

async function removeApp(j, meta, name) {
  if (meta.type === 'compose') await apps.composeDown(j, name, meta.compose, ['down', '-v', '--remove-orphans']).catch(e => jlog(j, `${e.message}\n`));
  else for (const c of await apps.appContainers(name, meta)) await nodes.docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
  await fsp.rm(apps.appDir(name), { recursive: true, force: true });
  if (!nodes.isLocal(nodes.current())) await nodes.agentJson(nodes.current(), 'DELETE', `/api/agent/apps/${name}`).catch(() => {});
}

async function copyDefinition(srcDir, dstDir, dataDirs) {
  await fsp.mkdir(dstDir, { recursive: true });
  const skip = new Set(dataDirs.map(d => path.join(srcDir, d)));
  await fsp.cp(srcDir, dstDir, { recursive: true, force: true, filter: p => ![...skip].some(s => p === s || p.startsWith(s + path.sep)) });
}

async function relativeData(meta, name) {
  const out = [];
  if (meta.type === 'compose') {
    const doc = YAML.parse(await fsp.readFile(path.join(apps.appDir(name), meta.compose), 'utf8')) || {};
    for (const svc of Object.values(doc.services || {})) for (const v of S.specFromService(svc || {}, name).volumes) if (v.source.startsWith('./')) out.push(path.normalize(v.source));
  } else {
    for (const line of String((meta.config || {}).volumes || '').split('\n')) { const s = line.trim().split(':')[0]; if (s.startsWith('./')) out.push(path.normalize(s)); }
  }
  return out;
}

async function transfer(j, { name, src, dst, copy }) {
  const meta = await nodes.runIn(src, () => apps.readMeta(name));
  const p = await nodes.runIn(src, () => plan(meta, name));
  const srcHostDir = nodes.runIn(src, () => apps.hostAppDir(name));
  const dstHostDir = nodes.runIn(dst, () => apps.hostAppDir(name));
  jlog(j, `${name}: ${src.name} → ${dst.name}${copy ? ' (copy)' : ''}\n`);
  if (isWin(dst)) for (const b of p.binds) jlog(j, `! ${b}: skipped, the target is Windows\n`);

  await nodes.runIn(src, () => stopApp(j, meta, name));
  let started = false;
  try {
    jlog(j, `app folder ${srcHostDir}\n`);
    await tarInto(dst, dstHostDir, await tarFrom(src, srcHostDir, true), true);
    if (!nodes.isLocal(dst)) {
      const data = await nodes.runIn(src, () => relativeData(meta, name));
      const from = nodes.runIn(src, () => apps.appDir(name));
      await copyDefinition(from, nodes.runIn(dst, () => apps.appDir(name)), data);
    }
    for (const b of isWin(dst) ? [] : p.binds) {
      jlog(j, `folder ${b}\n`);
      const s = await tarFrom(src, b).catch(e => { jlog(j, `! ${e.message}\n`); return null; });
      if (s) await tarInto(dst, b, s);
    }
    for (const v of p.volumes) await copyVolume(j, src, dst, v);
    if (meta.type === 'image' && meta.image) {
      jlog(j, `image ${meta.image}\n`);
      const img = await nodes.dockerFor(src).getImage(meta.image).get();
      await nodes.dockerFor(dst).loadImage(img);
    }
    await nodes.runIn(dst, async () => {
      await writeJson(apps.metaFile(name), { ...meta, updated: Date.now(), moved: { from: src.id, at: Date.now() } });
      started = true;
      await startApp(j, meta, name);
    });
  } catch (e) {
    jlog(j, `! ${e.message}\nrolling back\n`);
    if (started) await nodes.runIn(dst, () => removeApp(j, meta, name)).catch(() => {});
    else await nodes.runIn(dst, async () => {
      await fsp.rm(apps.appDir(name), { recursive: true, force: true });
      if (!nodes.isLocal(dst)) await nodes.agentJson(dst, 'DELETE', `/api/agent/apps/${name}`).catch(() => {});
    });
    await nodes.runIn(src, () => startApp(j, meta, name)).catch(() => {});
    throw e;
  }
  if (copy) await nodes.runIn(src, () => startApp(j, meta, name)).catch(e => jlog(j, `! ${e.message}\n`));
  else await nodes.runIn(src, () => removeApp(j, meta, name));
  jlog(j, `${name}: ${copy ? 'copied' : 'moved'}\n`);
}

const router = express.Router();

router.get('/apps/:name/move', wrap(async (req, res) => {
  const name = apps.checkName(req.params.name);
  const meta = await apps.readMeta(name);
  res.json({ ...(await plan(meta, name)), type: meta.type, supported: meta.type !== 'container' });
}));

router.post('/apps/:name/move', wrap(async (req, res) => {
  const name = apps.checkName(req.params.name);
  const src = nodes.current();
  const dst = nodes.find((req.body || {}).target);
  if (!dst) throw httpErr(404, 'node_not_found');
  if (dst.id === src.id) throw httpErr(400, 'same_node');
  const meta = await apps.readMeta(name);
  if (meta.type === 'container') throw httpErr(400, 'not_supported');
  if (await nodes.runIn(dst, () => exists(apps.appDir(name)))) throw httpErr(409, 'app_exists');
  if (!nodes.isLocal(dst)) await nodes.agentJson(dst, 'GET', '/api/agent/apps');
  const copy = !!(req.body || {}).copy;
  res.json({ job: runJob(`${copy ? 'copy' : 'move'} ${name}`, j => transfer(j, { name, src, dst, copy }), { lock: [appLock(src.id, name), appLock(dst.id, name)] }).id });
}));

module.exports = { router, tarFrom, tarInto, ensureImage, plan, stopApp, startApp, relativeData, isWin, HELPER };
