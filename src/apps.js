'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const tar = require('tar');
const YAML = require('yaml');
const { APPS_DIR, FILES_ROOT, APP_LABEL, LEGACY_LABEL } = require('./config');
const nodes = require('./nodes');
const { docker } = nodes;
const { httpErr, wrap, exists, uploadName, readJson, writeJson } = require('./util');
const { runJob, jlog, sh, appLock } = require('./jobs');
const { containerLogs, containerAct, listByLabel, buildSpec, tcpPorts, isSelf } = require('./docker');
const { Updates, updateMany } = require('./updates');
const { guard } = require('./safeupdate');

const META = '.solipos.json';
const LEGACY_META = '.minicasa.json';
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];
const ARCHIVE_RE = /\.(zip|tar|tar\.gz|tgz)$/i;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const appName = s => String(s || '').toLowerCase().replace(ARCHIVE_RE, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40);
const appsRoot = () => {
  const n = nodes.current();
  if (nodes.isLocal(n)) return APPS_DIR;
  const d = path.join(APPS_DIR, '.nodes', n.id);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const appDir = name => path.join(appsRoot(), name);
const hostAppDir = name => {
  const n = nodes.current();
  return nodes.isLocal(n) ? appDir(name) : n.appsDir + n.sep + name;
};
const dsh = (j, args, opts = {}) => sh(j, 'docker', args, { ...opts, env: { ...(opts.env || {}), ...nodes.cliEnv() } });
const metaFile = name => path.join(appDir(name), META);
const writeMeta = (name, m) => writeJson(metaFile(name), m);

async function readMeta(name) {
  const m = await readJson(metaFile(name), null);
  if (!m) throw httpErr(404, 'app_not_found');
  return m;
}

function checkName(name) {
  if (!NAME_RE.test(name || '')) throw httpErr(400, 'bad_app_name');
  return name;
}

for (const d of fs.readdirSync(APPS_DIR)) {
  const legacy = path.join(APPS_DIR, d, LEGACY_META);
  if (fs.existsSync(legacy) && !fs.existsSync(metaFile(d))) fs.renameSync(legacy, metaFile(d));
}

async function extractArchive(file, name, dest) {
  await fsp.mkdir(dest, { recursive: true });
  if (/\.zip$/i.test(name)) {
    for (const e of new AdmZip(file).getEntries()) {
      const target = path.resolve(dest, e.entryName);
      if (!target.startsWith(dest + path.sep)) throw httpErr(400, 'Unsafe path in archive: ' + e.entryName);
      if (e.isDirectory) { await fsp.mkdir(target, { recursive: true }); continue; }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, e.getData());
    }
  } else if (/\.(tar|tar\.gz|tgz)$/i.test(name)) {
    await tar.x({ file, cwd: dest, strict: true });
  } else throw httpErr(400, 'bad_archive');
}

// What an archive holds. The app may sit in a subfolder (repo/deploy/docker-compose.yml, project/docker/compose.yml):
// look up to 5 levels down, skipping dependency and VCS folders. A compose file wins over a Dockerfile anywhere; the
// shallowest one wins, and for compose the whole archive is kept so paths like "build: .." still resolve.
const SKIP_DIRS = new Set(['node_modules', '.git', '__MACOSX', 'vendor', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target']);
async function detect(dir) {
  // strip wrapper folders (repo-main/…) first
  for (let i = 0; i < 4; i++) {
    const names = (await fsp.readdir(dir)).filter(n => n !== '__MACOSX' && !n.startsWith('.'));
    if (names.some(n => COMPOSE_FILES.includes(n) || n === 'Dockerfile' || n === 'manifest.json')) break;
    if (names.length === 1 && (await fsp.stat(path.join(dir, names[0]))).isDirectory()) { dir = path.join(dir, names[0]); continue; }
    break;
  }
  const top = (await fsp.readdir(dir)).filter(n => n !== '__MACOSX');
  if (top.includes('manifest.json') && (top.includes('repositories') || top.includes('oci-layout'))) return { root: dir, type: 'image' };
  const found = { compose: null, dockerfile: null };
  let level = [dir];
  for (let depth = 0; depth <= 5 && level.length && !found.compose; depth++) {
    const next = [];
    for (const d of level.sort()) {
      let ents;
      try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
      const files = ents.filter(e => e.isFile()).map(e => e.name);
      const c = COMPOSE_FILES.find(n => files.includes(n));
      if (c && !found.compose) found.compose = path.join(d, c);
      if (files.includes('Dockerfile') && !found.dockerfile) found.dockerfile = d;
      for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) next.push(path.join(d, e.name));
    }
    level = next;
  }
  if (found.compose) return { root: dir, type: 'compose', compose: path.relative(dir, found.compose).split(path.sep).join('/') };
  if (found.dockerfile) return { root: found.dockerfile, type: 'dockerfile' };
  throw httpErr(400, 'no_app_in_archive');
}

const ownContainers = async name => [...await listByLabel(`${APP_LABEL}=${name}`), ...await listByLabel(`${LEGACY_LABEL}=${name}`)];

async function appContainers(name, meta) {
  if (meta && meta.type === 'container') {
    const want = new Set((meta.containers || [meta.container]).map(n => '/' + n));
    return (await docker.listContainers({ all: true })).filter(c => want.has(c.Names[0]));
  }
  const all = [...await listByLabel(`com.docker.compose.project=${name}`), ...await ownContainers(name)];
  const seen = new Set();
  return all.filter(c => !seen.has(c.Id) && seen.add(c.Id));
}

async function removeSingle(j, name) {
  for (const c of await ownContainers(name)) {
    jlog(j, `remove container ${c.Names[0]}\n`);
    await docker.getContainer(c.Id).remove({ force: true });
  }
}

async function deploySingle(j, name, image, cfg) {
  await require('./gpu').wakeProject(name).catch(() => {});
  await removeSingle(j, name);
  const spec = buildSpec({ ...cfg, image, name }, hostAppDir(name));
  spec.Labels = { [APP_LABEL]: name };
  const c = await docker.createContainer(spec);
  await c.start();
  jlog(j, `container ${name} started (${image})\n`);
}

async function loadBundledImages(j, dir) {
  for (const sub of ['', 'images']) {
    const d = path.join(dir, sub);
    if (!(await exists(d))) continue;
    for (const n of await fsp.readdir(d)) if (/\.tar$/i.test(n)) await dsh(j, ['load', '-i', path.join(d, n)]);
  }
}

async function syncToNode(name) {
  const n = nodes.current();
  const stream = tar.c({ gzip: true, cwd: appDir(name), portable: true }, ['.']);
  const res = await nodes.agentRequest(n, 'PUT', `/api/agent/apps/${name}`, { body: stream, timeout: 120000, fresh: true, headers: { 'content-type': 'application/gzip' } });
  let t = '';
  for await (const c of res) t += c;
  if (res.statusCode >= 400) throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error');
}

// `docker compose down` validates the whole file first, so a broken compose file used to make an app impossible to
// remove. If it fails, take the project apart by its compose label instead: containers, networks, and (with -v) volumes.
async function composeDown(j, name, file, args = ['down', '--remove-orphans']) {
  try { return await compose(j, name, file, args); }
  catch (e) {
    jlog(j, `! ${e.message}\n  removing project "${name}" by its Docker labels instead\n`);
    const label = `com.docker.compose.project=${name}`;
    const cs = await docker.listContainers({ all: true, filters: { label: [label] } });
    for (const c of cs) { jlog(j, `remove container ${c.Names[0].slice(1)}\n`); await docker.getContainer(c.Id).remove({ force: true }).catch(x => jlog(j, `! ${x.message}\n`)); }
    for (const n of await docker.listNetworks({ filters: { label: [label] } }).catch(() => [])) { jlog(j, `remove network ${n.Name}\n`); await docker.getNetwork(n.Id).remove().catch(x => jlog(j, `! ${x.message}\n`)); }
    if (args.includes('-v')) for (const v of ((await docker.listVolumes({ filters: { label: [label] } }).catch(() => ({}))).Volumes || [])) { jlog(j, `remove volume ${v.Name}\n`); await docker.getVolume(v.Name).remove().catch(x => jlog(j, `! ${x.message}\n`)); }
    if (!cs.length && /validat|must be|yaml|no such file|not found|invalid/i.test((e.out || '') + e.message)) jlog(j, '  nothing was running\n');
  }
}

async function compose(j, name, file, args) {
  if (args.some(x => ['up', 'start', 'restart'].includes(x))) await require('./gpu').wakeProject(name).catch(() => {});
  if (nodes.isLocal(nodes.current())) return sh(j, 'docker', ['compose', '-p', name, '-f', file, ...args], { cwd: appDir(name) });
  await syncToNode(name);
  jlog(j, `$ docker compose -p ${name} -f ${file} ${args.join(' ')}  [${nodes.current().name}]\n`);
  let out = '';
  const code = await nodes.agentStream(nodes.current(), 'POST', `/api/agent/apps/${name}/compose`, { project: name, file, args }, s => { out += s; jlog(j, s); });
  if (code !== 0) throw Object.assign(new Error(`docker compose exited with code ${code}`), { out });
  return out;
}
const composeUp = (j, name, file) => compose(j, name, file, ['up', '-d', '--build', '--remove-orphans']);

async function deploy(j, name, det, { cfg, uploaded, isUpdate, hold }) {
  const prev = isUpdate ? await readMeta(name) : null;
  const meta = prev || { name, installed: Date.now(), version: 0, config: cfg || {} };
  if (prev && prev.type === 'compose' && det.type !== 'compose') await composeDown(j, name, prev.compose).catch(() => {});
  if (prev && prev.type !== 'compose' && det.type === 'compose') await removeSingle(j, name);
  meta.type = det.type;
  meta.updated = Date.now();
  meta.version = (meta.version || 0) + 1;
  if (det.compose) meta.compose = det.compose;
  delete meta.held;

  // "edit compose before the first start": files are in place, nothing runs until the compose is applied
  if (det.type === 'compose' && hold) {
    meta.held = true;
    jlog(j, `compose saved (${meta.compose}); not started — edit it and press Apply\n`);
  } else if (det.type === 'compose') {
    await loadBundledImages(j, appDir(name));
    await composeUp(j, name, meta.compose);
  } else if (det.type === 'dockerfile') {
    meta.image = `solipos/${name}:latest`;
    await dsh(j, ['build', '-t', `solipos/${name}:v${meta.version}`, '-t', meta.image, '.'], { cwd: appDir(name) });
    await deploySingle(j, name, meta.image, meta.config);
  } else {
    const out = await dsh(j, ['load', '-i', uploaded]);
    const m = out.match(/Loaded image: (\S+)/) || out.match(/Loaded image ID: (\S+)/);
    if (!m) throw new Error('docker load: image name not found');
    meta.image = m[1];
    await deploySingle(j, name, meta.image, meta.config);
  }
  await writeMeta(name, meta);
}

async function installArchive(j, name, file, fileName, opts) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'solipos-x-'));
  try {
    jlog(j, `extract ${fileName}\n`);
    await extractArchive(file, fileName, tmp);
    let base = tmp;
    if (opts.subdir) {
      const top = (await fsp.readdir(tmp)).filter(n => !n.startsWith('.') && n !== '__MACOSX');
      base = path.join(top.length === 1 ? path.join(tmp, top[0]) : tmp, opts.subdir);
      if (!base.startsWith(tmp + path.sep) || !(await exists(base))) throw httpErr(400, 'no_app_in_archive');
    }
    const det = await detect(base);
    jlog(j, `type: ${det.type}${det.compose && det.compose.includes("/") ? ` (${det.compose})` : ""}\n`);
    await fsp.mkdir(appDir(name), { recursive: true });
    if (det.type !== 'image') await fsp.cp(det.root, appDir(name), { recursive: true, force: true });
    await deploy(j, name, det, { ...opts, uploaded: file });
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
    await fsp.rm(file, { force: true });
  }
}

async function cleanupFailed(name) {
  if (!(await exists(metaFile(name)))) await fsp.rm(appDir(name), { recursive: true, force: true });
}

async function checkedUpload(req, check) {
  if (!req.file) throw httpErr(400, 'archive_required');
  try {
    if (!ARCHIVE_RE.test(uploadName(req.file))) throw httpErr(400, 'bad_archive');
    return await check();
  } catch (e) {
    await fsp.rm(req.file.path, { force: true });
    throw e;
  }
}

async function composeMeta(name) {
  const meta = await readMeta(checkName(name));
  if (meta.type !== 'compose') throw httpErr(400, 'not_compose');
  return meta;
}

const PROJECT = 'com.docker.compose.project';
const hostFile = p => path.join(FILES_ROOT, p);
const ctxPath = p => (nodes.isLocal(nodes.current()) ? hostFile(p) : p);

async function readHost(p) {
  const n = nodes.current();
  if (nodes.isLocal(n)) return fsp.readFile(hostFile(p), 'utf8');
  return (await nodes.agentJson(n, 'GET', `/api/files/read?path=${encodeURIComponent(p)}`)).content;
}
const hostExists = p => readHost(p).then(() => true, () => false);

function rewriteCompose(doc, wd) {
  const copies = new Set(['.env']);
  const abs = p => (typeof p === 'string' && p.startsWith('.') ? path.posix.resolve(wd, p) : p);
  const local = p => (typeof p === 'string' && !p.startsWith('/') ? ctxPath(path.posix.resolve(wd, p)) : typeof p === 'string' ? ctxPath(p) : p);
  const services = doc.get('services');
  if (!services || !services.items) return copies;
  for (const pair of services.items) {
    const svc = pair.value;
    if (!svc || !svc.get) continue;
    const vols = svc.get('volumes');
    if (vols && vols.items) {
      vols.items.forEach((it, i) => {
        if (YAML.isScalar(it) && typeof it.value === 'string') {
          const [src, ...rest] = it.value.split(':');
          if (rest.length && src.startsWith('.')) vols.set(i, [abs(src), ...rest].join(':'));
        } else if (YAML.isMap(it) && it.get('source')) it.set('source', abs(it.get('source')));
      });
    }
    const build = svc.get('build');
    if (typeof build === 'string') svc.set('build', local(build));
    else if (YAML.isMap(build)) build.set('context', local(build.get('context') || '.'));
    const envFile = svc.get('env_file');
    const keepEnv = p => { if (typeof p !== 'string') return p; if (p.startsWith('/')) return ctxPath(p); copies.add(path.posix.normalize(p)); return p; };
    if (typeof envFile === 'string') svc.set('env_file', keepEnv(envFile));
    else if (envFile && envFile.items) {
      envFile.items.forEach((it, i) => {
        if (YAML.isScalar(it)) envFile.set(i, keepEnv(it.value));
        else if (YAML.isMap(it)) it.set('path', keepEnv(it.get('path')));
      });
    }
  }
  for (const top of ['secrets', 'configs']) {
    const m = doc.get(top);
    if (m && m.items) for (const pair of m.items) if (YAML.isMap(pair.value) && pair.value.get('file')) pair.value.set('file', abs(pair.value.get('file')));
  }
  return copies;
}

async function managedSets() {
  const projects = new Set(), names = new Set();
  for (const d of await fsp.readdir(appsRoot())) {
    const m = await readJson(metaFile(d), null);
    if (!m) continue;
    if (m.type === 'compose') projects.add(m.name);
    if (m.type === 'container') for (const n of m.containers || [m.container]) names.add(n);
    projects.add(m.name);
  }
  return { projects, names };
}

async function candidates() {
  const { projects, names } = await managedSets();
  const stacks = new Map(), loose = [];
  for (const c of await docker.listContainers({ all: true })) {
    const l = c.Labels || {};
    const name = c.Names[0].slice(1);
    if (isSelf(c.Id) || l[APP_LABEL] || l[LEGACY_LABEL]) continue;
    if (l[PROJECT]) {
      if (projects.has(l[PROJECT])) continue;
      const s = stacks.get(l[PROJECT]) || { project: l[PROJECT], containers: [], running: 0, files: (l['com.docker.compose.project.config_files'] || '').split(',').filter(Boolean), dir: l['com.docker.compose.project.working_dir'] || '' };
      s.containers.push(name);
      if (c.State === 'running') s.running++;
      stacks.set(l[PROJECT], s);
    } else if (!names.has(name)) loose.push({ id: c.Id, name, image: c.Image, state: c.State, app: appName(name) });
  }
  const out = [];
  for (const s of stacks.values()) {
    let problem = '';
    if (!s.files.length) problem = 'no_compose_file';
    else if (s.files.length > 1) problem = 'multi_compose';
    else if (!(await hostExists(s.files[0]))) problem = 'compose_unreadable';
    else if (!NAME_RE.test(s.project)) problem = 'bad_app_name';
    out.push({ ...s, problem, taken: await exists(appDir(s.project)) });
  }
  for (const c of loose) c.taken = !c.app || await exists(appDir(c.app));
  return { stacks: out.sort((a, b) => a.project.localeCompare(b.project)), containers: loose.sort((a, b) => a.name.localeCompare(b.name)) };
}

async function adoptStack(project) {
  checkName(project);
  if (await exists(appDir(project))) throw httpErr(409, 'app_exists');
  const cs = await listByLabel(`${PROJECT}=${project}`);
  if (!cs.length) throw httpErr(404, 'app_not_found');
  const l = cs[0].Labels;
  const files = (l['com.docker.compose.project.config_files'] || '').split(',').filter(Boolean);
  const now = Date.now();
  const asGroup = async () => {
    await fsp.mkdir(appDir(project), { recursive: true });
    await writeMeta(project, { name: project, type: 'container', containers: cs.map(c => c.Names[0].slice(1)), project, adopted: true, installed: now, updated: now, version: 1, config: {} });
    return project;
  };
  if (files.length !== 1) return asGroup();
  const wd = l['com.docker.compose.project.working_dir'] || path.posix.dirname(files[0]);
  let text;
  try { text = await readHost(files[0]); } catch { return asGroup(); }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) return asGroup();
  const copies = rewriteCompose(doc, wd);
  await fsp.mkdir(appDir(project), { recursive: true });
  await fsp.writeFile(path.join(appDir(project), 'compose.yml'), doc.toString({ lineWidth: 0, nullStr: '' }));
  for (const rel of copies) {
    if (rel.startsWith('..')) continue;
    const dst = path.join(appDir(project), rel);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await readHost(path.posix.join(wd, rel)).then(t => fsp.writeFile(dst, t), () => {});
  }
  await writeMeta(project, { name: project, type: 'compose', compose: 'compose.yml', adopted: true, source: { file: files[0], dir: wd }, installed: now, updated: now, version: 1, config: {} });
  return project;
}

async function adoptContainer(ref, wanted) {
  const info = await docker.getContainer(ref).inspect();
  if (isSelf(info.Id)) throw httpErr(400, 'self_edit');
  const cname = info.Name.slice(1);
  const name = checkName(appName(wanted || cname));
  if (await exists(appDir(name))) throw httpErr(409, 'app_exists');
  await fsp.mkdir(appDir(name), { recursive: true });
  const now = Date.now();
  await writeMeta(name, { name, type: 'container', container: cname, image: info.Config.Image, adopted: true, installed: now, updated: now, version: 1, config: {} });
  return name;
}

const archiveUpload = multer({ dest: path.join(os.tmpdir(), 'solipos-up') });

const router = express.Router();

router.get('/apps', wrap(async (req, res) => {
  const out = [];
  for (const d of await fsp.readdir(appsRoot(), { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const meta = await readJson(metaFile(d.name), null);
    if (!meta) continue;
    const cs = await appContainers(d.name, meta).catch(() => []);
    out.push({
      ...meta,
      total: cs.length,
      running: cs.filter(c => c.State === 'running').length,
      ports: [...new Set(cs.flatMap(tcpPorts))].sort((a, b) => a - b),
      update: cs.some(c => Updates.needs(c)),
      ids: cs.map(c => c.Id),
    });
  }
  res.json(out.sort((a, b) => a.name.localeCompare(b.name)));
}));

router.get('/apps/candidates', wrap(async (req, res) => res.json(await candidates())));

router.post('/apps/adopt', wrap(async (req, res) => {
  const { kind, ref, name } = req.body || {};
  const out = kind === 'stack' ? await adoptStack(String(ref || '')) : await adoptContainer(String(ref || ''), name);
  res.json({ ok: true, name: out });
}));

router.post('/apps/install', archiveUpload.single('archive'), wrap(async (req, res) => {
  const name = await checkedUpload(req, async () => {
    const n = checkName(appName(req.body.name || uploadName(req.file)));
    if (await exists(appDir(n))) throw httpErr(409, 'app_exists');
    return n;
  });
  const b = req.body;
  const cfg = { ports: b.ports || '', env: b.env || '', volumes: b.volumes || '', restart: b.restart || 'unless-stopped' };
  const j = runJob(`install ${name}`, j => installArchive(j, name, req.file.path, uploadName(req.file), { cfg, hold: b.hold === '1' })
    .catch(async e => { await cleanupFailed(name); throw e; }));
  res.json({ job: j.id, name });
}));

router.post('/apps/compose', wrap(async (req, res) => {
  const { yaml, name: raw } = req.body || {};
  const name = checkName(appName(raw));
  if (!yaml || !yaml.trim()) throw httpErr(400, 'compose_empty');
  if (await exists(appDir(name))) throw httpErr(409, 'app_exists');
  const j = runJob(`install ${name}`, async j => {
    try {
      await fsp.mkdir(appDir(name), { recursive: true });
      await fsp.writeFile(path.join(appDir(name), 'compose.yml'), yaml);
      await deploy(j, name, { type: 'compose', compose: 'compose.yml' }, {});
    } catch (e) { await cleanupFailed(name); throw e; }
  }, { lock: appLock(nodes.current().id, name) });
  res.json({ job: j.id, name });
}));

router.post('/apps/:name/update', archiveUpload.single('archive'), wrap(async (req, res) => {
  const name = req.params.name;
  await checkedUpload(req, async () => {
    const m = await readMeta(checkName(name));
    if (m.type === 'container') throw httpErr(400, 'not_supported');
    return m;
  });
  const j = runJob(`update ${name}`, j => installArchive(j, name, req.file.path, uploadName(req.file), { isUpdate: true }));
  res.json({ job: j.id, name });
}));

const PREV = '.solipos-compose.prev';
router.get('/apps/:name/compose', wrap(async (req, res) => {
  const meta = await composeMeta(req.params.name), dir = appDir(meta.name);
  res.json({
    yaml: await fsp.readFile(path.join(dir, meta.compose), 'utf8'),
    file: meta.compose, held: !!meta.held,
    prev: await fsp.readFile(path.join(dir, PREV), 'utf8').catch(() => null),
  });
}));

router.put('/apps/:name/compose', wrap(async (req, res) => {
  const name = req.params.name;
  const meta = await composeMeta(name);
  const yaml = (req.body && req.body.yaml) || '';
  if (!yaml.trim()) throw httpErr(400, 'compose_empty');
  // check first (docker compose config), then start; if either fails the previous file is put back (and started
  // again if it was running), so a typo never leaves the app down. The editor keeps the new text to fix and retry.
  const j = runJob(`update ${name}`, async j => {
    const file = path.join(appDir(name), meta.compose), old = await fsp.readFile(file, 'utf8');
    await fsp.writeFile(file, yaml);
    try { await compose(j, name, meta.compose, ['config', '-q']); }
    catch (e) { await fsp.writeFile(file, old); jlog(j, '\n! compose is not valid, nothing changed\n'); throw Object.assign(new Error('compose_invalid'), { out: e.out }); }
    try { await deploy(j, name, { type: 'compose', compose: meta.compose }, { isUpdate: true }); }
    catch (e) {
      jlog(j, '\n! start failed, putting the previous compose back\n');
      await fsp.writeFile(file, old);
      if (!meta.held) await composeUp(j, name, meta.compose).catch(() => {});
      throw e;
    }
    if (old !== yaml) await fsp.writeFile(path.join(appDir(name), PREV), old);
  }, { lock: appLock(nodes.current().id, name) });
  res.json({ job: j.id, name });
}));

router.post('/apps/:name/pull', wrap(async (req, res) => {
  const name = checkName(req.params.name);
  const meta = await readMeta(name);
  res.json({ job: runJob('pull ' + name, async j => {
    if (meta.type === 'container') { await updateMany(j, (await appContainers(name, meta)).map(c => c.Id)); return; }
    const imagesNow = async () => {
      const m = {};
      for (const c of await appContainers(name, meta)) m[c.Id] = c.ImageID;
      return m;
    };
    let before = {};
    try {
      await guard(j, {
        label: name, app: name,
        prepare: async () => {
          before = await imagesNow();
          if (meta.type === 'compose') {
            await compose(j, name, meta.compose, ['pull', '--ignore-buildable']).catch(() => compose(j, name, meta.compose, ['pull']));
            for (const c of await appContainers(name, meta)) {
              const ref = (await docker.getContainer(c.Id).inspect()).Config.Image;
              const img = await docker.getImage(ref).inspect().catch(() => null);
              if (img && img.Id !== c.ImageID) return true;
            }
            return Object.keys(before).length === 0;
          }
          await dsh(j, ['build', '--pull', '-t', meta.image, '.'], { cwd: appDir(name) });
          const img = await docker.getImage(meta.image).inspect().catch(() => null);
          return !img || !Object.values(before).includes(img.Id);
        },
        ids: async () => Object.keys(before),
        apply: async () => {
          if (meta.type === 'compose') await composeUp(j, name, meta.compose);
          else await deploySingle(j, name, meta.image, meta.config);
        },
        rollback: async () => {
          if (meta.type === 'compose') await compose(j, name, meta.compose, ['up', '-d', '--remove-orphans']);
          else await deploySingle(j, name, meta.image, meta.config);
        },
      });
    } finally { Updates.recheck(); }
  }, { lock: appLock(nodes.current().id, name) }).id });
}));

router.post('/apps/:name/:action(start|stop|restart)', wrap(async (req, res) => {
  const name = checkName(req.params.name);
  const act = req.params.action;
  const meta = await readMeta(name);
  res.json({ job: runJob(`${act} ${name}`, async j => {
    if (meta.type === 'compose' && meta.held && act !== 'stop') return deploy(j, name, { type: 'compose', compose: meta.compose }, { isUpdate: true });
    if (meta.type === 'compose') return compose(j, name, meta.compose, [act]);
    for (const c of await appContainers(name, meta)) { jlog(j, `${act} ${c.Names[0]}\n`); await containerAct(c.Id, act); }
  }, { lock: appLock(nodes.current().id, name) }).id });
}));

router.delete('/apps/:name', wrap(async (req, res) => {
  const name = checkName(req.params.name);
  const meta = await readMeta(name);
  const remote = !nodes.isLocal(nodes.current());
  const dropRemote = () => (remote ? nodes.agentJson(nodes.current(), 'DELETE', `/api/agent/apps/${name}`).catch(() => {}) : null);
  if (req.query.keep === '1') {
    if (meta.adopted) { await fsp.rm(appDir(name), { recursive: true, force: true }); await dropRemote(); }
    else await fsp.rm(metaFile(name), { force: true });
    return res.json({ ok: true });
  }
  res.json({ job: runJob(`remove ${name}`, async j => {
    if (meta.type === 'compose') await composeDown(j, name, meta.compose);
    else if (meta.type === 'container') {
      for (const c of await appContainers(name, meta)) { jlog(j, `remove container ${c.Names[0]}\n`); await docker.getContainer(c.Id).remove({ force: true }); }
    } else await removeSingle(j, name);
    if (req.query.files === '1' || meta.adopted || remote) {
      jlog(j, `delete ${hostAppDir(name)}\n`);
      await fsp.rm(appDir(name), { recursive: true, force: true });
      if (req.query.files === '1' || meta.adopted) await dropRemote();
    } else await fsp.rm(metaFile(name), { force: true });
  }, { lock: appLock(nodes.current().id, name) }).id });
}));

router.get('/apps/:name/logs', wrap(async (req, res) => {
  const name = checkName(req.params.name);
  const meta = await readMeta(name);
  const tail = Math.min(+req.query.tail || 300, 10000);
  let text = '';
  if (meta.type === 'compose') {
    text = await compose(null, name, meta.compose, ['logs', '--no-color', '--tail', String(tail)]).catch(e => e.out || e.message);
  } else {
    for (const c of await appContainers(name, meta)) text += await containerLogs(c.Id, { tail });
  }
  res.type('text/plain; charset=utf-8').send(text);
}));

module.exports = { router, appName, appDir, appsRoot, hostAppDir, checkName, installArchive, cleanupFailed, compose, composeDown, readMeta, writeMeta, appContainers, deploySingle, dsh, metaFile };
