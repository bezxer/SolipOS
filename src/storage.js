'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Transform } = require('stream');
const express = require('express');
const tar = require('tar');
const { DATA_DIR, FILES_ROOT } = require('./config');
const { httpErr, wrap, writeJson, exists } = require('./util');
const { runJob, jlog } = require('./jobs');
const nodes = require('./nodes');
const { filesRouter } = require('./files');

const FILE = path.join(DATA_DIR, 'storage.json');
const MNT = path.join(DATA_DIR, 'mnt');
const HELPER = 'alpine:3.20';
const KEEP = '__keep__';
const TYPES = ['nfs', 'smb', 'folder'];

let db = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })();
db.storages = db.storages || [];
const save = () => writeJson(FILE, db, 0o600);
const status = new Map();

const find = id => db.storages.find(s => s.id === id);
const hostPathOf = p => (FILES_ROOT === '/host' ? p : path.join(FILES_ROOT, p));
const root = st => (st.type === 'folder' ? path.join(FILES_ROOT, st.path) : path.join(MNT, st.id));
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'nas';

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || err.message || '').trim()), { code: err.code, killed: err.killed }));
      resolve(stdout);
    });
  });
}

function mountErr(e) {
  const m = e.message || '';
  if (e.killed) return 'storage_timeout';
  if (/ENOENT/.test(e.code) || /unknown filesystem type|wrong fs type|bad option|helper program/i.test(m)) return 'storage_tools';
  if (/permission denied|access denied|error\(13\)|logon failure|error\(1\)/i.test(m)) return 'storage_auth';
  if (/no such file|does not exist|error\(2\)|not found/i.test(m)) return 'storage_path';
  if (/resolve|unreachable|no route|timed out|refused|could not|error\(11[0-3]\)|error\(101\)/i.test(m)) return 'storage_host';
  if (/only root|must be superuser|not permitted/i.test(m)) return 'storage_root';
  return m.split('\n').pop().slice(0, 200) || 'storage_error';
}

function mountedAt(dir) {
  try {
    const want = path.resolve(dir);
    return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(l => (l.split(' ')[4] || '').replace(/\\040/g, ' ') === want);
  } catch { return false; }
}

function sharePath(st) {
  const p = String(st.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return st.type === 'nfs' ? '/' + p : p;
}

async function credFile(st) {
  const f = path.join(MNT, `.cred-${st.id}`);
  await fsp.mkdir(MNT, { recursive: true });
  const lines = [`username=${st.user || 'guest'}`, `password=${st.pass || ''}`];
  if (st.domain) lines.push(`domain=${st.domain}`);
  await fsp.writeFile(f, lines.join('\n') + '\n', { mode: 0o600 });
  return f;
}

async function mount(st, dir = root(st)) {
  if (st.type === 'folder') {
    if (!(await exists(dir))) throw httpErr(400, 'storage_path');
    return;
  }
  await fsp.mkdir(dir, { recursive: true });
  if (mountedAt(dir)) return;
  const args = st.type === 'nfs'
    ? ['-t', 'nfs', '-o', st.opts || 'nfsvers=4,soft,timeo=150,retrans=2', `${st.host}:${sharePath(st)}`, dir]
    : ['-t', 'cifs', '-o', [`credentials=${await credFile(st)}`, 'vers=3.0', 'uid=0', 'gid=0', 'file_mode=0664', 'dir_mode=0775', 'soft', ...(st.opts ? [st.opts] : [])].join(','), `//${st.host}/${sharePath(st)}`, dir];
  try { await run('mount', args, 25000); } catch (e) { throw httpErr(400, mountErr(e)); }
}

async function unmount(st, dir = root(st)) {
  if (st.type === 'folder') return;
  if (mountedAt(dir)) await run('umount', ['-l', dir]).catch(() => {});
  await fsp.rmdir(dir).catch(() => {});
  await fsp.rm(path.join(MNT, `.cred-${st.id}`), { force: true });
}

async function space(dir) {
  try {
    const out = await run('stat', ['-f', '-c', '%b %a %S', dir], 8000);
    const [b, a, s] = out.trim().split(/\s+/).map(Number);
    return { total: b * s, free: a * s };
  } catch (e) { return { error: e.killed ? 'storage_timeout' : 'storage_error' }; }
}

async function check(st) {
  const s = { at: Date.now(), volumes: (status.get(st.id) || {}).volumes || {} };
  try {
    await mount(st);
    const sp = await space(root(st));
    if (sp.error) throw httpErr(502, sp.error);
    Object.assign(s, { ok: true, ...sp });
  } catch (e) { Object.assign(s, { ok: false, error: e.message }); }
  status.set(st.id, s);
  return s;
}

async function ready(id) {
  const st = find(id);
  if (!st) throw httpErr(404, 'storage_not_found');
  let s = status.get(id);
  if (!s || !s.ok || Date.now() - s.at > 60000) s = await check(st);
  if (!s.ok) throw httpErr(502, s.error || 'storage_error');
  return { st, dir: root(st) };
}

function volumeBody(st, node) {
  const name = st.volume;
  if (st.type === 'nfs') return { Name: name, Driver: 'local', DriverOpts: { type: 'nfs', o: `addr=${st.host},${st.opts || 'nfsvers=4,soft,timeo=150,retrans=2'},rw`, device: `:${sharePath(st)}` } };
  if (st.type === 'smb') {
    const o = [`addr=${st.host}`, `username=${st.user || 'guest'}`, `password=${st.pass || ''}`, 'vers=3.0', 'file_mode=0777', 'dir_mode=0777'];
    if (st.domain) o.push(`domain=${st.domain}`);
    if (st.opts) o.push(st.opts);
    return { Name: name, Driver: 'local', DriverOpts: { type: 'cifs', o: o.join(','), device: `//${st.host}/${sharePath(st)}` } };
  }
  if (!nodes.isLocal(node)) throw httpErr(400, 'storage_folder_local');
  return { Name: name, Driver: 'local', DriverOpts: { type: 'none', o: 'bind', device: hostPathOf(st.path) } };
}

async function ensureImage(d) {
  try { await d.getImage(HELPER).inspect(); return; } catch {}
  await new Promise((resolve, reject) => d.pull(HELPER, (err, s) => (err ? reject(err) : d.modem.followProgress(s, e => (e ? reject(e) : resolve())))));
}

async function attach(st, node) {
  const d = nodes.dockerFor(node);
  const body = volumeBody(st, node);
  const cur = await d.getVolume(body.Name).inspect().catch(() => null);
  if (cur && JSON.stringify(cur.Options || {}) !== JSON.stringify(body.DriverOpts)) {
    try { await d.getVolume(body.Name).remove(); } catch { throw httpErr(409, 'volume_in_use'); }
  }
  if (!cur || JSON.stringify(cur.Options || {}) !== JSON.stringify(body.DriverOpts)) await d.createVolume({ ...body, Labels: { 'solipos.storage': st.id } });
  await ensureImage(d);
  const c = await d.createContainer({ Image: HELPER, Cmd: ['true'], HostConfig: { Binds: [`${body.Name}:/v`] }, Labels: { 'solipos.helper': '1' } });
  try {
    await c.start();
    await c.wait();
  } catch (e) {
    const m = (e.json && e.json.message) || e.message || '';
    if (/mount|volume|nfs|cifs|permission|denied|host|connection|refused|timed out/i.test(m)) throw httpErr(502, mountErr({ message: m }));
  } finally { await c.remove({ force: true }).catch(() => {}); }
}

async function detach(st, node, name = st.volume) {
  const d = nodes.dockerFor(node);
  const v = await d.getVolume(name).inspect().catch(() => null);
  if (!v) return;
  try { await d.getVolume(name).remove(); } catch { throw httpErr(409, 'volume_in_use'); }
}

async function syncVolumes(st, prev) {
  const s = status.get(st.id) || { volumes: {} };
  s.volumes = {};
  const all = [nodes.local, ...nodes.list()];
  const was = new Set(prev ? prev.machines : []);
  for (const n of all) {
    const want = st.machines.includes(n.id);
    if (!want && !was.has(n.id)) continue;
    try {
      if (!want) await detach(prev, n, prev.volume);
      else {
        if (prev && prev.volume !== st.volume && was.has(n.id)) await detach(prev, n, prev.volume).catch(() => {});
        await attach(st, n);
        s.volumes[n.id] = { ok: true };
      }
    } catch (e) { if (want) s.volumes[n.id] = { ok: false, error: e.message }; }
  }
  status.set(st.id, s);
}

function clean(body, old) {
  const b = body || {};
  const type = TYPES.includes(b.type) ? b.type : 'nfs';
  const st = {
    id: old ? old.id : crypto.randomBytes(5).toString('hex'),
    name: String(b.name || '').trim().slice(0, 60),
    type,
    host: type === 'folder' ? '' : String(b.host || '').trim().replace(/^(smb|nfs):\/\//i, '').replace(/[/\\].*$/, ''),
    path: String(b.path || '').trim(),
    user: type === 'smb' ? String(b.user || '').trim() : '',
    pass: type === 'smb' ? (b.pass === KEEP && old ? old.pass : String(b.pass || '')) : '',
    domain: type === 'smb' ? String(b.domain || '').trim() : '',
    opts: String(b.opts || '').trim().replace(/[\s'"]/g, ''),
    volume: slug(b.volume || b.name || 'nas'),
    machines: Array.isArray(b.machines) ? b.machines.filter(id => nodes.find(id)) : [],
    backups: b.backups !== false,
    added: old ? old.added : Date.now(),
  };
  if (!st.name) st.name = type === 'folder' ? path.basename(st.path) || 'folder' : st.host;
  if (type !== 'folder' && !/^[\w.-]+$/.test(st.host)) throw httpErr(400, 'storage_host_bad');
  if (!st.path) throw httpErr(400, 'storage_path_empty');
  if (type === 'folder') st.path = path.posix.normalize('/' + st.path.replace(/\\/g, '/'));
  if (type === 'folder') st.machines = st.machines.filter(id => id === 'local');
  return st;
}

const pub = st => {
  const s = status.get(st.id) || {};
  return { ...st, pass: st.pass ? KEEP : '', status: { ok: !!s.ok, error: s.error || '', total: s.total || 0, free: s.free || 0, at: s.at || 0, volumes: s.volumes || {} } };
};

async function testMount(st) {
  if (st.type === 'folder') { const sp = await space(root(st)); if (!(await exists(root(st)))) throw httpErr(400, 'storage_path'); return sp; }
  const dir = path.join(MNT, `.test-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await mount({ ...st, id: 'test-' + path.basename(dir) }, dir);
    const sp = await space(dir);
    const probe = path.join(dir, `.solipos-${Date.now()}`);
    try { await fsp.writeFile(probe, 'ok'); await fsp.rm(probe); sp.writable = true; } catch { sp.writable = false; }
    return sp;
  } finally {
    await unmount({ ...st, id: 'test-' + path.basename(dir) }, dir);
  }
}

const router = express.Router();

router.get('/storage', wrap(async (req, res) => {
  await Promise.all(db.storages.filter(st => !status.has(st.id) || Date.now() - status.get(st.id).at > 30000).map(check));
  res.json(db.storages.map(pub));
}));

router.post('/storage/test', wrap(async (req, res) => {
  const old = req.body && req.body.id ? find(req.body.id) : null;
  res.json(await testMount(clean(req.body, old)));
}));

router.post('/storage', wrap(async (req, res) => {
  const st = clean(req.body);
  if (db.storages.some(x => x.volume === st.volume)) st.volume += '-' + st.id.slice(0, 4);
  await mount(st);
  db.storages.push(st);
  await save();
  await check(st);
  await syncVolumes(st);
  res.json(pub(st));
}));

router.put('/storage/:id', wrap(async (req, res) => {
  const old = find(req.params.id);
  if (!old) throw httpErr(404, 'storage_not_found');
  const st = clean(req.body, old);
  const conn = ['type', 'host', 'path', 'user', 'pass', 'domain', 'opts'].some(k => st[k] !== old[k]);
  if (conn) { await unmount(old); try { await mount(st); } catch (e) { await mount(old).catch(() => {}); throw e; } }
  db.storages[db.storages.indexOf(old)] = st;
  await save();
  await check(st);
  await syncVolumes(st, old);
  res.json(pub(st));
}));

router.delete('/storage/:id', wrap(async (req, res) => {
  const st = find(req.params.id);
  if (!st) throw httpErr(404, 'storage_not_found');
  const busy = [];
  for (const id of st.machines) { const n = nodes.find(id); if (n) await detach(st, n).catch(() => busy.push(n.local ? 'local' : n.name)); }
  if (busy.length && !(req.query.force === '1')) throw Object.assign(httpErr(409, 'volume_in_use'), { busy });
  await unmount(st);
  db.storages = db.storages.filter(x => x !== st);
  status.delete(st.id);
  await save();
  res.json({ ok: true });
}));

router.post('/storage/:id/remount', wrap(async (req, res) => {
  const st = find(req.params.id);
  if (!st) throw httpErr(404, 'storage_not_found');
  await unmount(st).catch(() => {});
  await check(st);
  await syncVolumes(st);
  res.json(pub(st));
}));

router.use(filesRouter('/storage/:id/files', async req => (await ready(req.params.id)).dir));

function placeOf(p) {
  if (!p) throw httpErr(400, 'bad_place');
  if (p.storage) return { kind: 'storage', id: p.storage };
  const n = nodes.find(p.node || 'local');
  if (!n) throw httpErr(404, 'node_not_found');
  return { kind: 'node', node: n };
}

const join = (a, b) => path.posix.join('/', a || '/', b || '');

async function localDir(place, p) {
  if (place.kind === 'storage') { const { dir } = await ready(place.id); return path.join(dir, path.posix.normalize('/' + p)); }
  return path.join(FILES_ROOT, path.posix.normalize('/' + p));
}

async function packItem(place, dir, item) {
  const full = join(dir, item.name);
  if (place.kind === 'node' && !nodes.isLocal(place.node)) {
    const res = await nodes.agentRequest(place.node, 'GET', `/api/agent/tar?path=${encodeURIComponent(full)}`, { timeout: 0 });
    if (res.statusCode >= 400) { let t = ''; for await (const c of res) t += c; throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error'); }
    return res;
  }
  const abs = await localDir(place, full);
  return item.dir ? tar.c({ gzip: true, cwd: abs }, ['.']) : tar.c({ gzip: true, cwd: path.dirname(abs) }, [path.basename(abs)]);
}

async function unpackItem(place, dest, stream) {
  if (place.kind === 'node' && !nodes.isLocal(place.node)) {
    const res = await nodes.agentRequest(place.node, 'PUT', `/api/agent/untar?path=${encodeURIComponent(dest)}`, { body: stream, timeout: 0, headers: { 'content-type': 'application/gzip' } });
    let t = '';
    for await (const c of res) t += c;
    if (res.statusCode >= 400) throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error');
    return;
  }
  const abs = await localDir(place, dest);
  await fsp.mkdir(abs, { recursive: true });
  await new Promise((resolve, reject) => stream.on('error', reject).pipe(tar.x({ cwd: abs, preserveOwner: true })).on('finish', resolve).on('error', reject));
}

async function removeItem(place, full) {
  if (place.kind === 'node' && !nodes.isLocal(place.node)) {
    const res = await nodes.agentRequest(place.node, 'DELETE', `/api/files?path=${encodeURIComponent(full)}`);
    res.resume();
    return;
  }
  await fsp.rm(await localDir(place, full), { recursive: true, force: true });
}

function counter() {
  const t = new Transform({ transform(chunk, enc, cb) { t.bytes += chunk.length; cb(null, chunk); } });
  t.bytes = 0;
  return t;
}

const placeName = p => (p.kind === 'storage' ? (find(p.id) || {}).name : p.node.local ? require('os').hostname() : p.node.name);

router.post('/xfer', wrap(async (req, res) => {
  const b = req.body || {};
  const from = placeOf(b.from), to = placeOf(b.to);
  const items = (b.items || []).filter(i => i && i.name && !/[/\\]/.test(i.name));
  if (!items.length) throw httpErr(400, 'nothing');
  const fromDir = String(b.fromDir || '/'), toDir = String(b.toDir || '/');
  if (from.kind === to.kind && (from.id || from.node.id) === (to.id || to.node.id) && path.posix.normalize(fromDir) === path.posix.normalize(toDir)) throw httpErr(400, 'same_place');
  const j = runJob(`${b.move ? 'move' : 'copy'} → ${placeName(to)}`, async j => {
    for (const it of items) {
      jlog(j, `${join(fromDir, it.name)} → ${placeName(to)}:${join(toDir, it.dir ? it.name : '')}\n`);
      const c = counter();
      (await packItem(from, fromDir, it)).on('error', e => c.destroy(e)).pipe(c);
      await unpackItem(to, it.dir ? join(toDir, it.name) : join(toDir, ''), c);
      jlog(j, `  ${(c.bytes / 1048576).toFixed(1)} MB\n`);
      if (b.move) await removeItem(from, join(fromDir, it.name));
    }
  });
  res.json({ job: j.id });
}));

setTimeout(() => db.storages.forEach(st => check(st).catch(() => {})), 1500).unref();
setInterval(() => db.storages.forEach(st => check(st).catch(() => {})), 60000).unref();

module.exports = { router, ready, find, list: () => db.storages, root, counter, packItem, unpackItem, placeOf };
