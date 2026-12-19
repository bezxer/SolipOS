// Files inside a container: browse, download, upload (resumable, same protocol as the Files window), edit, mkdir,
// rename, delete. Works through the Docker API, so it is the same for local and remote nodes:
//  - listing runs a small sh script with exec (fast, sees symlink targets); images without a shell and stopped
//    containers are read from the archive endpoint instead (tar headers only, capped so "/" of a big image stays quick);
//  - content goes in and out with GET/PUT /containers/{id}/archive, which also works on stopped containers;
//  - rename and delete need a shell in the image; without one they answer "noshell".
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pipeline } = require('stream/promises');
const { PassThrough } = require('stream');
const tar = require('tar-stream');
const nodes = require('./nodes');
const { docker } = nodes;
const { httpErr, wrap } = require('./util');
const { DATA_DIR } = require('./config');

const router = express.Router();
const UP_DIR = path.join(DATA_DIR, 'ctup');
const MAX_EDIT = 2 << 20;
const LIST_CAP = 64 << 20;
const SHELLS = ['/bin/sh', '/busybox/sh', '/bin/bash'];
const shellCache = new Map(); // container id -> shell path | null

const P = p => {
  const n = path.posix.normalize('/' + String(p || '/').replace(/\\/g, '/'));
  if (n.split('/').includes('..')) throw httpErr(400, 'bad_path');
  return n.length > 1 ? n.replace(/\/$/, '') : '/';
};
const ctrOf = req => {
  if (!/^[\w.-]+$/.test(req.params.id)) throw httpErr(400, 'bad_id');
  return docker.getContainer(req.params.id);
};
const dockerErr = e => {
  if (e.status === 404 || e.statusCode === 404) return httpErr(404, 'not_found');
  const m = (e.json && e.json.message) || e.message || '';
  if (/read-only/i.test(m)) return httpErr(409, 'read_only');
  return httpErr(e.statusCode || e.status || 500, m);
};

// run a command in the container, without a tty; resolves with stdout/stderr/exit code
async function run(ctr, cmd, input) {
  const exec = await ctr.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, AttachStdin: !!input, Tty: false });
  const stream = await exec.start({ hijack: true, stdin: !!input });
  const out = [], err = [];
  const o = new PassThrough(), e = new PassThrough();
  o.on('data', d => out.push(d)); e.on('data', d => err.push(d));
  docker.modem.demuxStream(stream, o, e);
  if (input) stream.end(input);
  await new Promise((res, rej) => { stream.on('end', res); stream.on('close', res); stream.on('error', rej); setTimeout(res, 30000); });
  const { ExitCode } = await exec.inspect();
  return { out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), code: ExitCode };
}

async function shellOf(ctr) {
  const info = await ctr.inspect().catch(e => { throw dockerErr(e); });
  if (!info.State.Running) return { info, sh: null };
  if (shellCache.has(info.Id)) return { info, sh: shellCache.get(info.Id) };
  let sh = null;
  for (const s of SHELLS) {
    const r = await run(ctr, [s, '-c', 'echo ok']).catch(() => null);
    if (r && r.code === 0 && r.out.trim() === 'ok') { sh = s; break; }
  }
  shellCache.set(info.Id, sh);
  setTimeout(() => shellCache.delete(info.Id), 10 * 60e3).unref();
  return { info, sh };
}

const LS = `cd -- "$1" 2>/dev/null || { echo "ERR nodir"; exit 3; }
for f in * .[!.]* ..?*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  s=$(stat -c '%f %s %Y' -- "$f" 2>/dev/null) || s="0 0 0"
  d=0; [ -d "$f" ] && d=1
  printf '%s %s %s\\n' "$s" "$d" "$f"
done`;

async function listShell(ctr, sh, dir) {
  const r = await run(ctr, [sh, '-c', LS, 'sh', dir]);
  if (/^ERR nodir/m.test(r.out)) throw httpErr(404, 'not_found');
  const entries = [];
  for (const line of r.out.split('\n')) {
    const m = line.match(/^([0-9a-f]+) (\d+) (\d+) ([01]) (.+)$/);
    if (!m) continue;
    const mode = parseInt(m[1], 16), link = (mode & 0xf000) === 0xa000;
    entries.push({ name: m[5], dir: m[4] === '1', link, size: +m[2], mtime: +m[3] * 1000, mode: (mode & 0o777).toString(8) });
  }
  return { entries, partial: false };
}

// tar headers of the first level only; the archive is streamed and dropped after LIST_CAP bytes
async function listArchive(ctr, dir) {
  const stream = await ctr.getArchive({ path: dir }).catch(e => { throw dockerErr(e); });
  const ex = tar.extract(), seen = new Map();
  let bytes = 0, partial = false, base = null;
  ex.on('entry', (h, s, next) => {
    const name = h.name.replace(/^(\.?\/)+/, '').replace(/\/$/, '');
    if (!name) { s.on('end', next); s.resume(); return; }
    if (base == null) base = dir === '/' ? '' : name; // the folder itself comes first; "/" has no wrapper folder
    const rel = !base ? name : name === base ? '' : name.startsWith(base + '/') ? name.slice(base.length + 1) : name;
    if (rel && !rel.includes('/')) {
      seen.set(rel, { name: rel, dir: h.type === 'directory', link: h.type === 'symlink', size: h.type === 'file' ? h.size : 0, mtime: h.mtime ? +h.mtime : null, mode: (h.mode & 0o777).toString(8) });
    } else if (rel.includes('/') && !seen.has(rel.split('/')[0])) {
      const top = rel.split('/')[0];
      seen.set(top, { name: top, dir: true, link: false, size: 0, mtime: null, mode: null });
    }
    bytes += h.size || 0;
    if (bytes > LIST_CAP) { partial = true; stream.destroy(); ex.destroy(); return; }
    s.on('end', next); s.resume();
  });
  await new Promise(res => { ex.on('finish', res); ex.on('close', res); ex.on('error', res); stream.on('error', res); stream.on('close', () => setTimeout(res, 50)); stream.pipe(ex); });
  if (base == null) throw httpErr(404, 'not_found');
  return { entries: [...seen.values()], partial };
}

// first file of the archive of `p` (a file path)
async function fileStream(ctr, p) {
  const stream = await ctr.getArchive({ path: p }).catch(e => { throw dockerErr(e); });
  const ex = tar.extract();
  return new Promise((res, rej) => {
    let got = false;
    ex.on('entry', (h, s, next) => {
      if (got) { s.resume(); return next(); }
      got = true;
      if (h.type === 'directory') { stream.destroy(); return rej(httpErr(400, 'is_dir')); }
      if (h.type !== 'file') { stream.destroy(); return rej(httpErr(400, 'not_file')); }
      res({ h, s, done: () => { stream.destroy(); ex.destroy(); } });
      s.on('end', next);
    });
    ex.on('finish', () => !got && rej(httpErr(404, 'not_found')));
    ex.on('error', e => !got && rej(e));
    stream.on('error', e => !got && rej(e));
    stream.pipe(ex);
  });
}

// put one file (body stream or buffer) at dir/rel; tar creates missing folders on the way
async function putFile(ctr, dir, rel, size, body, mode = 0o644) {
  const pack = tar.pack();
  const done = ctr.putArchive(pack, { path: dir }).catch(e => { throw dockerErr(e); });
  if (Buffer.isBuffer(body)) pack.entry({ name: rel, size, mode, mtime: new Date() }, body);
  else {
    const e = pack.entry({ name: rel, size, mode, mtime: new Date() });
    await pipeline(body, e);
  }
  pack.finalize();
  await done;
}

const base = '/containers/:id/fs';

router.get(base, wrap(async (req, res) => {
  const ctr = ctrOf(req), dir = P(req.query.path);
  const { sh } = await shellOf(ctr);
  const r = sh ? await listShell(ctr, sh, dir) : await listArchive(ctr, dir);
  r.entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  res.json({ path: dir, entries: r.entries, partial: r.partial, shell: !!sh });
}));

router.get(base + '/download', wrap(async (req, res) => {
  const ctr = ctrOf(req), p = P(req.query.path);
  const name = path.posix.basename(p) || 'root';
  try {
    const f = await fileStream(ctr, p);
    res.set('Content-Length', f.h.size);
    res.attachment(name);
    await pipeline(f.s, res).catch(() => {});
    f.done();
  } catch (e) {
    if (e.message !== 'is_dir') throw e;
    // a folder comes as .tar
    const stream = await ctr.getArchive({ path: p }).catch(er => { throw dockerErr(er); });
    res.attachment(name + '.tar');
    await pipeline(stream, res).catch(() => {});
  }
}));

router.get(base + '/read', wrap(async (req, res) => {
  const f = await fileStream(ctrOf(req), P(req.query.path));
  if (f.h.size > MAX_EDIT) { f.done(); throw httpErr(413, 'too_big'); }
  const chunks = [];
  for await (const c of f.s) chunks.push(c);
  f.done();
  const buf = Buffer.concat(chunks);
  if (buf.subarray(0, 8000).includes(0)) throw httpErr(415, 'binary');
  res.json({ content: buf.toString('utf8') });
}));

router.put(base + '/write', wrap(async (req, res) => {
  const ctr = ctrOf(req), p = P(req.body && req.body.path);
  if (p === '/') throw httpErr(400, 'bad_path');
  const buf = Buffer.from(String((req.body && req.body.content) || ''), 'utf8');
  let mode = 0o644;
  if (req.body.create) {
    const exists = await fileStream(ctr, p).then(f => (f.done(), true), () => false);
    if (exists) throw httpErr(409, 'exists');
  } else {
    // keep the permissions of the file being replaced
    const f = await fileStream(ctr, p).catch(() => null);
    if (f) { mode = f.h.mode & 0o7777; f.done(); }
  }
  await putFile(ctr, path.posix.dirname(p), path.posix.basename(p), buf.length, buf, mode);
  res.json({ ok: true });
}));

router.post(base + '/mkdir', wrap(async (req, res) => {
  const ctr = ctrOf(req), p = P(req.body && req.body.path);
  const pack = tar.pack();
  const done = ctr.putArchive(pack, { path: '/' }).catch(e => { throw dockerErr(e); });
  pack.entry({ name: p.slice(1) + '/', type: 'directory', mode: 0o755, mtime: new Date() });
  pack.finalize();
  await done;
  res.json({ ok: true });
}));

const needShell = async req => {
  const ctr = ctrOf(req), { sh, info } = await shellOf(ctr);
  if (!sh) throw httpErr(409, info.State.Running ? 'noshell' : 'stopped');
  return { ctr, sh };
};

router.post(base + '/rename', wrap(async (req, res) => {
  const { ctr, sh } = await needShell(req);
  const from = P(req.body && req.body.from), to = P(req.body && req.body.to);
  if (from === '/' || to === '/') throw httpErr(400, 'bad_path');
  const r = await run(ctr, [sh, '-c', '[ -e "$2" ] || [ -L "$2" ] && { echo EXISTS; exit 9; }; mv -- "$1" "$2"', 'sh', from, to]);
  if (r.code === 9) throw httpErr(409, 'exists');
  if (r.code) throw httpErr(400, r.err.trim() || 'failed');
  res.json({ ok: true });
}));

router.delete(base, wrap(async (req, res) => {
  const { ctr, sh } = await needShell(req);
  const p = P(req.query.path);
  if (p === '/') throw httpErr(400, 'root');
  const r = await run(ctr, [sh, '-c', 'rm -rf -- "$1"', 'sh', p]);
  if (r.code) throw httpErr(400, r.err.trim() || 'failed');
  res.json({ ok: true });
}));

// Resumable upload, the same protocol as /api/files/chunk: pieces gather in a temp file on the server, and the
// finished file is sent into the container in one tar. "<key>.done" remembers a finished upload for a client whose
// last answer got lost.
const partOf = (req, q) => {
  const rel = path.posix.normalize('/' + String(q.name || '').replace(/\\/g, '/')).slice(1);
  if (!rel || rel.startsWith('..') || !/^[a-z0-9]{8,40}$/.test(String(q.id || ''))) throw httpErr(400, 'bad_request');
  ctrOf(req);
  const key = `${nodes.current().id}-${req.params.id.slice(0, 24)}-${q.id}`;
  return { dir: P(q.path), rel, part: path.join(UP_DIR, key + '.part'), done: path.join(UP_DIR, key + '.done') };
};
const sizeOf = f => fsp.stat(f).then(s => s.size, () => 0);
const has = f => fsp.access(f).then(() => true, () => false);

router.get(base + '/chunk', wrap(async (req, res) => {
  const u = partOf(req, req.query);
  if (await has(u.done)) return res.json({ size: +req.query.total });
  res.json({ size: await sizeOf(u.part) });
}));
router.put(base + '/chunk', wrap(async (req, res) => {
  const u = partOf(req, req.query), offset = +req.query.offset, total = +req.query.total;
  if (!(offset >= 0) || !(total >= 0) || offset > total) throw httpErr(400, 'bad_request');
  await fsp.mkdir(UP_DIR, { recursive: true });
  const have = await sizeOf(u.part);
  if (offset !== have) { req.resume(); return res.status(409).json({ error: 'offset', size: have }); }
  await pipeline(req, fs.createWriteStream(u.part, { flags: offset ? 'r+' : 'w', start: offset })).catch(() => {});
  if (req.aborted || !req.complete) return;
  const size = await sizeOf(u.part);
  if (size > total) { await fsp.rm(u.part, { force: true }); throw httpErr(400, 'too_long'); }
  if (size === total) {
    await putFile(ctrOf(req), u.dir, u.rel, total, fs.createReadStream(u.part));
    await fsp.rm(u.part, { force: true });
    await fsp.writeFile(u.done, '');
  }
  res.json({ size });
}));
router.delete(base + '/chunk', wrap(async (req, res) => {
  const u = partOf(req, req.query);
  await fsp.rm(u.part, { force: true });
  res.json({ ok: true });
}));

// leftovers of abandoned uploads
setInterval(async () => {
  const names = await fsp.readdir(UP_DIR).catch(() => []);
  for (const n of names) {
    const f = path.join(UP_DIR, n), st = await fsp.stat(f).catch(() => null);
    if (st && Date.now() - st.mtimeMs > (n.endsWith('.done') ? 3600e3 : 2 * 86400e3)) fsp.rm(f, { force: true }).catch(() => {});
  }
}, 3600e3).unref();

module.exports = { router };
