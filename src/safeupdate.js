'use strict';
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { DATA_DIR } = require('./config');
const { writeJson, readJson } = require('./util');
const { jlog } = require('./jobs');
const nodes = require('./nodes');

const HIST = path.join(DATA_DIR, 'update-history.json');
const LOCAL_ROOT = path.join(DATA_DIR, 'backups');
const SKIP_BIND = /^\/(dev|proc|sys|run|var\/run|tmp)(\/|$)|^\/etc\/|\.sock$|^\/$/;
const CAP = 4 * 1024 ** 3;

const lazy = () => ({ backup: require('./backup'), move: require('./move'), apps: require('./apps'), notify: require('./monitor/notify') });
const safe = s => String(s || '').normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'x';
const stamp = (d = new Date()) => { const z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}-${z(d.getSeconds())}`; };
const nodeName = n => (n.local ? os.hostname() : n.name);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function opts() {
  const s = await readJson(path.join(DATA_DIR, 'settings.json'), {});
  const u = s.updates || {};
  return { snapshot: u.snapshot !== false, rollback: u.rollback !== false, wait: [30, 60, 180, 300].includes(+u.wait) ? +u.wait : 60 };
}

let hist = null;
async function history() { if (!hist) hist = await readJson(HIST, []); return hist; }
async function record(e) {
  const h = await history();
  h.unshift(e);
  if (h.length > 200) h.length = 200;
  await writeJson(HIST, h);
}

function capped(limit) {
  const t = new Transform({ transform(chunk, enc, cb) { t.bytes += chunk.length; if (t.bytes > limit) return cb(Object.assign(new Error('too_big'), { tooBig: true })); cb(null, chunk); } });
  t.bytes = 0;
  return t;
}

async function toFile(stream, file, limit) {
  const c = capped(limit);
  stream.on('error', e => c.destroy(e));
  try { await pipeline(stream, c, fs.createWriteStream(file)); }
  catch (e) { if (stream.destroy) stream.destroy(); await fsp.rm(file, { force: true }); throw e; }
  return c.bytes;
}

async function volumeOut(node, vol, file, limit) {
  const { move } = lazy();
  const d = nodes.dockerFor(node);
  await move.ensureImage(d, move.HELPER);
  const c = await d.createContainer({ Image: move.HELPER, Cmd: ['tar', 'czf', '-', '-C', '/v', '.'], AttachStdout: true, AttachStderr: true, HostConfig: { Binds: [`${vol}:/v:ro`] }, Labels: { 'solipos.helper': '1' } });
  try {
    const s = await c.attach({ stream: true, stdout: true, stderr: true });
    const { PassThrough } = require('stream');
    const out = new PassThrough();
    d.modem.demuxStream(s, out, new PassThrough());
    s.on('end', () => out.end());
    const write = toFile(out, file, limit);
    await c.start();
    const [r, size] = await Promise.all([c.wait(), write]);
    if (r.StatusCode !== 0) throw new Error(`volume ${vol}: tar failed`);
    return size;
  } finally { await c.remove({ force: true }).catch(() => {}); }
}

const mountsOf = infos => {
  const binds = new Set(), volumes = new Set();
  for (const i of infos) for (const m of i.Mounts || []) {
    if (m.Type === 'bind' && m.Source && !SKIP_BIND.test(m.Source)) binds.add(m.Source);
    if (m.Type === 'volume' && m.Name) volumes.add(m.Name);
  }
  return { binds: [...binds], volumes: [...volumes] };
};

async function snapshot(j, scope, infos) {
  const { move } = lazy();
  const node = scope.node;
  const dir = path.join(LOCAL_ROOT, `${safe(nodeName(node))}-${node.id}`, `update-${safe(scope.label)}`, stamp());
  await fsp.mkdir(dir, { recursive: true });
  const { binds, volumes } = mountsOf(infos);
  const parts = [], skipped = [];
  let size = 0, i = 0;
  jlog(j, 'snapshot\n');
  for (const b of move.isWin(node) ? [] : binds) {
    const f = `bind-${i++}.tgz`;
    try { size += await toFile(await move.tarFrom(node, b), path.join(dir, f), CAP); parts.push({ type: 'bind', file: f, source: b }); jlog(j, `  folder ${b}\n`); }
    catch (e) { skipped.push(b); jlog(j, `  - ${b}: ${e.tooBig ? 'skipped, over 4 GB' : e.message}\n`); }
  }
  for (const v of volumes) {
    const f = `volume-${safe(v)}.tgz`;
    try { size += await volumeOut(node, v, path.join(dir, f), CAP); parts.push({ type: 'volume', file: f, source: v }); jlog(j, `  volume ${v}\n`); }
    catch (e) { skipped.push(v); jlog(j, `  - ${v}: ${e.tooBig ? 'skipped, over 4 GB' : e.message}\n`); }
  }
  const images = infos.map(i => ({ name: i.Name.slice(1), ref: i.Config.Image, image: i.Image, running: i.State.Running }));
  const man = { v: 1, kind: 'update', node: { id: node.id, name: nodeName(node), os: node.local ? 'linux' : node.os, sep: node.sep || '/' }, app: scope.app || null, label: scope.label, images, parts, skipped, size, created: Date.now(), job: { id: 'update', name: scope.label }, by: os.hostname() };
  await writeJson(path.join(dir, 'manifest.json'), man);
  jlog(j, `  ${(size / 1048576).toFixed(1)} MB\n`);
  return { dir, man, id: `local:${path.relative(LOCAL_ROOT, dir).split(path.sep).join('/')}` };
}

function splitRef(ref) {
  const at = ref.lastIndexOf(':');
  return at > ref.lastIndexOf('/') ? { repo: ref.slice(0, at), tag: ref.slice(at + 1) } : { repo: ref, tag: 'latest' };
}

async function retag(j, images) {
  for (const im of images) {
    if (!im.ref || im.ref.startsWith('sha256:')) continue;
    const ok = await nodes.docker.getImage(im.image).inspect().then(() => true, () => false);
    if (!ok) { jlog(j, `  ! ${im.ref}: old image is gone\n`); continue; }
    await nodes.docker.getImage(im.image).tag(splitRef(im.ref));
    jlog(j, `  ${im.ref} → ${im.image.slice(7, 19)}\n`);
  }
}

async function restoreParts(j, dir, man, node) {
  const { backup, move } = lazy();
  for (const p of man.parts) {
    const file = path.join(dir, p.file);
    if (p.type === 'bind') { jlog(j, `  folder ${p.source}\n`); await move.tarInto(node, p.source, fs.createReadStream(file)); }
    else if (p.type === 'volume') { jlog(j, `  volume ${p.source}\n`); await backup.volumeIn(node, p.source, file); }
  }
}

async function stopAll(names) {
  const all = await nodes.docker.listContainers({ all: true });
  for (const n of names) {
    const c = all.find(x => x.Names[0] === '/' + n);
    if (c && c.State === 'running') await nodes.docker.getContainer(c.Id).stop().catch(() => {});
  }
}

async function verify(j, names, wait) {
  const t0 = Date.now(), stable = Math.min(20000, wait * 1000);
  jlog(j, `check (${wait} s)\n`);
  const base = {};
  for (;;) {
    const all = await nodes.docker.listContainers({ all: true });
    let ready = true;
    for (const n of names) {
      const c = all.find(x => x.Names[0] === '/' + n);
      if (!c) return `${n}: missing`;
      const i = await nodes.docker.getContainer(c.Id).inspect();
      const st = i.State;
      if (base[n] == null) base[n] = i.RestartCount || 0;
      if (st.Restarting || (i.RestartCount || 0) > base[n]) return `${n}: restarting`;
      if (!st.Running) { if (st.ExitCode === 0 && st.Status === 'exited') continue; return `${n}: exited (${st.ExitCode})`; }
      const h = st.Health && st.Health.Status;
      if (h === 'unhealthy') return `${n}: unhealthy`;
      if (h === 'starting') ready = false;
    }
    const spent = Date.now() - t0;
    if (ready && spent >= stable) return null;
    if (spent >= wait * 1000) return ready ? null : 'health check did not pass in time';
    await sleep(2000);
  }
}

async function guard(j, scope) {
  const { notify } = lazy();
  const o = await opts();
  const node = nodes.current();
  scope.node = node;
  const changed = await scope.prepare();
  if (!changed) { jlog(j, `${scope.label}: already up to date\n`); return false; }
  const infos = [];
  for (const id of await scope.ids()) infos.push(await nodes.docker.getContainer(id).inspect());
  const names = infos.filter(i => i.State.Running).map(i => i.Name.slice(1));
  let snap = null;
  if (o.snapshot) {
    for (const i of infos) if (i.State.Running) await nodes.docker.getContainer(i.Id).stop().catch(() => {});
    try { snap = await snapshot(j, scope, infos); }
    catch (e) { jlog(j, `! snapshot: ${e.message}\n`); for (const i of infos) if (i.State.Running) await nodes.docker.getContainer(i.Id).start().catch(() => {}); throw e; }
  }
  const entry = { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), node: { id: node.id, name: nodeName(node) }, label: scope.label, app: scope.app || null, from: infos.map(i => ({ name: i.Name.slice(1), image: i.Image.slice(7, 19) })), snapshot: snap ? snap.id : null, size: snap ? snap.man.size : 0 };
  let fail = null;
  try { await scope.apply(); } catch (e) { fail = e.message; }
  if (!fail && names.length) fail = await verify(j, names, o.wait);
  if (!fail) {
    jlog(j, `${scope.label}: updated\n`);
    if (snap) { await fsp.rm(snap.dir, { recursive: true, force: true }).catch(() => {}); entry.snapshot = null; }
    await record({ ...entry, status: 'ok' });
    return true;
  }
  jlog(j, `! ${scope.label}: ${fail}\n`);
  if (!o.rollback || !snap) {
    await record({ ...entry, status: 'failed', error: fail });
    notify.sendRaw(2, 'up.n.fail', { n: scope.label, e: fail });
    throw Object.assign(new Error('update_failed'), { detail: fail });
  }
  jlog(j, 'rolling back\n');
  try {
    await stopAll(snap.man.images.map(i => i.name));
    await retag(j, snap.man.images);
    await restoreParts(j, snap.dir, snap.man, node);
    await scope.rollback(snap.man);
    jlog(j, `${scope.label}: rolled back\n`);
    await record({ ...entry, status: 'rolled_back', error: fail });
    notify.sendRaw(1, 'up.n.back', { n: scope.label, e: fail });
  } catch (e) {
    jlog(j, `! rollback: ${e.message}\n`);
    await record({ ...entry, status: 'rollback_failed', error: `${fail}; ${e.message}` });
    notify.sendRaw(2, 'up.n.fail', { n: scope.label, e: `${fail}; rollback: ${e.message}` });
    throw Object.assign(new Error('rollback_failed'), { detail: e.message });
  }
  throw Object.assign(new Error('update_rolled_back'), { detail: fail });
}

async function forget(snapshotId) {
  const h = await history();
  let n = 0;
  for (const e of h) if (e.snapshot === snapshotId) { e.snapshot = null; e.removed = Date.now(); n++; }
  if (n) await writeJson(HIST, h);
}

module.exports = { guard, history, opts, retag, restoreParts, stopAll, forget };
