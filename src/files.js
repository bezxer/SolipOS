'use strict';
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { pipeline } = require('stream/promises');
const express = require('express');
const multer = require('multer');
const { FILES_ROOT } = require('./config');
const { httpErr, wrap, exists, uploadName } = require('./util');

const MAX_EDIT = 5 * 1024 * 1024;

function resolverFor(root) {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p => {
    const abs = path.join(root, path.posix.normalize('/' + (p || '')));
    if (abs !== root && !abs.startsWith(prefix)) throw httpErr(400, 'bad_path');
    return abs;
  };
}

const relName = f => path.posix.normalize('/' + uploadName(f).replace(/\\/g, '/')).slice(1);

async function entry(dir, d) {
  let st = null;
  try { st = await fsp.stat(path.join(dir, d.name)); } catch {}
  return {
    name: d.name, dir: st ? st.isDirectory() : d.isDirectory(), link: d.isSymbolicLink(),
    size: st ? st.size : null, mtime: st ? st.mtimeMs : null, mode: st ? (st.mode & 0o777).toString(8) : null,
  };
}

function filesRouter(base, rootOf) {
  const router = express.Router();
  const R = async req => { const root = await rootOf(req); return { root, resolve: resolverFor(root) }; };
  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        R(req).then(({ resolve }) => {
          const dir = resolve(path.posix.join(req.query.path || '/', path.posix.dirname(relName(file))));
          fs.mkdir(dir, { recursive: true }, err => cb(err, dir));
        }).catch(cb);
      },
      filename: (req, file, cb) => cb(null, path.posix.basename(relName(file))),
    }),
    preservePath: true,
  });

  router.get(base, wrap(async (req, res) => {
    const { root, resolve } = await R(req);
    const dir = resolve(req.query.path);
    const entries = await Promise.all((await fsp.readdir(dir, { withFileTypes: true })).map(d => entry(dir, d)));
    entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    res.json({ path: '/' + path.relative(root, dir).split(path.sep).join('/'), entries });
  }));

  router.get(base + '/read', wrap(async (req, res) => {
    const f = (await R(req)).resolve(req.query.path);
    const st = await fsp.stat(f);
    if (st.isDirectory()) throw httpErr(400, 'is_dir');
    if (st.size > MAX_EDIT) throw httpErr(413, 'too_big');
    const buf = await fsp.readFile(f);
    if (buf.subarray(0, 8000).includes(0)) throw httpErr(415, 'binary');
    res.json({ content: buf.toString('utf8') });
  }));

  router.put(base + '/write', wrap(async (req, res) => {
    const { path: p, content = '', create } = req.body || {};
    await fsp.writeFile((await R(req)).resolve(p), content, { flag: create ? 'wx' : 'w' });
    res.json({ ok: true });
  }));

  router.post(base + '/mkdir', wrap(async (req, res) => {
    await fsp.mkdir((await R(req)).resolve(req.body && req.body.path), { recursive: true });
    res.json({ ok: true });
  }));

  router.post(base + '/rename', wrap(async (req, res) => {
    const { from, to } = req.body || {};
    const { resolve } = await R(req);
    const dst = resolve(to);
    if (await exists(dst)) throw httpErr(409, 'exists');
    await fsp.rename(resolve(from), dst);
    res.json({ ok: true });
  }));

  router.delete(base, wrap(async (req, res) => {
    const { root, resolve } = await R(req);
    const f = resolve(req.query.path);
    if (f === root) throw httpErr(400, 'root');
    await fsp.rm(f, { recursive: true });
    res.json({ ok: true });
  }));

  router.get(base + '/download', wrap(async (req, res) => {
    const f = (await R(req)).resolve(req.query.path);
    if ((await fsp.stat(f)).isDirectory()) throw httpErr(400, 'dir_download');
    res.download(f);
  }));

  // Resumable upload, one file in pieces: the browser sends chunks at the offset the server already has, so a dropped
  // connection (laptop locked, Wi-Fi gone) resumes where it stopped instead of starting over. The data goes to a
  // hidden ".name.solipos-<id>.part" next to the target and is renamed into place when complete.
  const partOf = async (req, q) => {
    const { resolve } = await R(req);
    const rel = path.posix.normalize('/' + String(q.name || '').replace(/\\/g, '/')).slice(1);
    if (!rel || rel.startsWith('..') || !/^[a-z0-9]{8,40}$/.test(String(q.id || ''))) throw httpErr(400, 'bad_request');
    const dst = resolve(path.posix.join(q.path || '/', rel));
    return { dst, part: path.join(path.dirname(dst), `.${path.basename(dst)}.solipos-${q.id}.part`) };
  };
  const sizeOf = f => fsp.stat(f).then(s => s.size, () => 0);
  router.get(base + '/chunk', wrap(async (req, res) => {
    const { dst, part } = await partOf(req, req.query);
    const done = +req.query.total > 0 && !(await exists(part)) && (await sizeOf(dst)) === +req.query.total && req.query.check === 'done';
    res.json({ size: done ? +req.query.total : await sizeOf(part) });
  }));
  router.put(base + '/chunk', wrap(async (req, res) => {
    const { dst, part } = await partOf(req, req.query);
    const offset = +req.query.offset, total = +req.query.total;
    if (!(offset >= 0) || !(total >= 0) || offset > total) throw httpErr(400, 'bad_request');
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    const have = await sizeOf(part);
    if (offset !== have) { req.resume(); return res.status(409).json({ error: 'offset', size: have }); }
    // an interrupted chunk keeps what arrived; the next GET reports it and the browser continues from there
    await pipeline(req, fs.createWriteStream(part, { flags: offset ? 'r+' : 'w', start: offset })).catch(() => {});
    if (req.aborted || !req.complete) return;
    const size = await sizeOf(part);
    if (size > total) { await fsp.rm(part, { force: true }); throw httpErr(400, 'too_long'); }
    if (size === total) await fsp.rename(part, dst);
    res.json({ size });
  }));
  router.delete(base + '/chunk', wrap(async (req, res) => {
    const { part } = await partOf(req, req.query);
    await fsp.rm(part, { force: true });
    res.json({ ok: true });
  }));

  router.post(base + '/upload', (req, res, next) => R(req).then(() => next(), e => res.status(e.status || 500).json({ error: e.message })), upload.array('files'), (req, res) => res.json({ ok: true, count: (req.files || []).length }));
  return router;
}

const router = filesRouter('/files', () => FILES_ROOT);

module.exports = { router, filesRouter, resolverFor };
