'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const express = require('express');
const YAML = require('yaml');
const { httpErr, wrap, exists } = require('./util');
const { runJob, jlog } = require('./jobs');
const S = require('./spec');
const apps = require('./apps');

const UA = 'SolipOS';
const TIMEOUT = 20000;
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_DOWNLOAD = 2 * 1024 ** 3;
const README_LIMIT = 30000;
const COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
const ARCHIVE_RE = /\.(zip|tar|tar\.gz|tgz)(\?.*)?$/i;
const ARCH = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386', ppc64: 'ppc64le', s390x: 's390x' }[os.arch()] || os.arch();
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const RISKY_CAPS = ['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_PTRACE', 'DAC_READ_SEARCH'];
const SENSITIVE = /^\/(etc|root|boot|proc|sys|dev|var\/lib\/docker)?\/?$/;

async function request(url, { headers = {}, as = 'json', limit = MAX_TEXT } = {}) {
  let r;
  try {
    r = await fetch(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'follow' });
  } catch (e) {
    throw httpErr(502, 'fetch_failed');
  }
  if (as === 'raw') return r;
  if (!r.ok) throw Object.assign(httpErr(r.status === 404 ? 404 : 502, r.status === 404 ? 'not_found' : 'fetch_failed'), { http: r.status, res: r });
  const len = +r.headers.get('content-length') || 0;
  if (len > limit) throw httpErr(413, 'too_big');
  const text = await r.text();
  if (text.length > limit) throw httpErr(413, 'too_big');
  return as === 'text' ? text : JSON.parse(text);
}

const soft = p => p.catch(() => null);

function parseRef(ref) {
  let s = String(ref).trim().replace(/^docker:\/\//, '');
  let digest = '';
  const at = s.indexOf('@');
  if (at > 0) { digest = s.slice(at + 1); s = s.slice(0, at); }
  const parts = s.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) registry = parts.shift();
  let last = parts.pop();
  let tag = 'latest';
  const c = last.lastIndexOf(':');
  if (c > 0) { tag = last.slice(c + 1); last = last.slice(0, c); }
  parts.push(last);
  let repo = parts.join('/').toLowerCase();
  if (registry === 'docker.io' && !repo.includes('/')) repo = 'library/' + repo;
  if (!/^[a-z0-9]+([._/-][a-z0-9]+)*$/.test(repo)) throw httpErr(400, 'bad_link');
  const short = registry === 'docker.io' ? repo.replace(/^library\//, '') : `${registry}/${repo}`;
  return { registry, repo, tag, digest, ref: `${short}${digest ? '@' + digest : ':' + tag}`, short };
}

const registryBase = reg => {
  if (reg === 'docker.io') return 'https://registry-1.docker.io';
  return `${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(reg) ? 'http' : 'https'}://${reg}`;
};

async function registryGet(ref, pathname, accept, state) {
  const url = `${registryBase(ref.registry)}/v2/${ref.repo}/${pathname}`;
  const headers = { accept };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  let r = await request(url, { headers, as: 'raw' });
  if (r.status === 401 && !state.token) {
    const h = r.headers.get('www-authenticate') || '';
    const realm = (h.match(/realm="([^"]+)"/) || [])[1];
    if (!realm) throw httpErr(502, 'registry_auth');
    const q = new URLSearchParams();
    const service = (h.match(/service="([^"]+)"/) || [])[1];
    if (service) q.set('service', service);
    q.set('scope', (h.match(/scope="([^"]+)"/) || [])[1] || `repository:${ref.repo}:pull`);
    const tok = await request(`${realm}?${q}`);
    state.token = tok.token || tok.access_token;
    headers.authorization = `Bearer ${state.token}`;
    r = await request(url, { headers, as: 'raw' });
  }
  if (r.status === 404) throw httpErr(404, 'image_not_found');
  if (r.status === 401 || r.status === 403) throw httpErr(403, 'image_private');
  if (!r.ok) throw httpErr(502, 'fetch_failed');
  return r.json();
}

async function imageInfo(input) {
  const ref = typeof input === 'string' ? parseRef(input) : input;
  const state = {};
  let m = await registryGet(ref, `manifests/${ref.digest || ref.tag}`, ACCEPT, state);
  let archs = [];
  if (m.manifests) {
    const plat = m.manifests.filter(x => x.platform && x.platform.os !== 'unknown');
    archs = [...new Set(plat.map(x => x.platform.architecture + (x.platform.variant && x.platform.architecture === 'arm' ? '/' + x.platform.variant : '')))];
    const pick = plat.find(x => x.platform.os === 'linux' && x.platform.architecture === ARCH) || plat.find(x => x.platform.os === 'linux') || plat[0];
    if (!pick) throw httpErr(404, 'image_not_found');
    m = await registryGet(ref, `manifests/${pick.digest}`, ACCEPT, state);
  }
  const cfgBlob = m.config ? await soft(registryGet(ref, `blobs/${m.config.digest}`, '*/*', state)) : null;
  const cfg = (cfgBlob && cfgBlob.config) || {};
  if (!archs.length && cfgBlob) archs = [cfgBlob.architecture];
  const labels = cfg.Labels || {};
  const L = k => labels['org.opencontainers.image.' + k] || '';
  return {
    ref: ref.ref, registry: ref.registry, repo: ref.repo, short: ref.short, tag: ref.tag,
    archs, supported: !archs.length || archs.some(a => a.split('/')[0] === ARCH),
    size: (m.layers || []).reduce((a, l) => a + (l.size || 0), 0),
    created: (cfgBlob && cfgBlob.created) || '',
    ports: Object.keys(cfg.ExposedPorts || {}),
    volumes: Object.keys(cfg.Volumes || {}),
    env: (cfg.Env || []).filter(e => !e.startsWith('PATH=')),
    title: L('title'), description: L('description'), version: L('version'), source: L('source'),
    url: L('url'), licenses: L('licenses'), vendor: L('vendor'),
  };
}

async function hubInfo(ref) {
  if (ref.registry !== 'docker.io') return null;
  const h = await soft(request(`https://hub.docker.com/v2/repositories/${ref.repo}/`));
  if (!h) return null;
  return {
    description: h.description || '', readme: (h.full_description || '').slice(0, README_LIMIT), stars: h.star_count || 0,
    pulls: h.pull_count || 0, updated: h.last_updated || '', official: ref.repo.startsWith('library/'),
    page: ref.repo.startsWith('library/') ? `https://hub.docker.com/_/${ref.repo.slice(8)}` : `https://hub.docker.com/r/${ref.repo}`,
  };
}

function parseGithub(u) {
  const m = u.pathname.replace(/\.git$/, '').match(/^\/([^/]+)\/([^/]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], ref: m[3] || '', path: (m[4] || '').replace(/\/$/, '') };
}

async function githubInfo(g) {
  const api = `https://api.github.com/repos/${g.owner}/${g.repo}`;
  let r;
  try { r = await request(api, { headers: { accept: 'application/vnd.github+json' } }); } catch (e) {
    if (e.http === 403) throw httpErr(429, 'github_limit');
    if (e.http === 404) throw httpErr(404, 'repo_not_found');
    throw e;
  }
  const [rel, readme] = await Promise.all([
    soft(request(`${api}/releases/latest`, { headers: { accept: 'application/vnd.github+json' } })),
    soft(request(`${api}/readme${g.ref ? '?ref=' + encodeURIComponent(g.ref) : ''}`, { headers: { accept: 'application/vnd.github.raw' }, as: 'text' })),
  ]);
  return {
    title: r.name, description: r.description || '', stars: r.stargazers_count || 0, license: (r.license && r.license.spdx_id !== 'NOASSERTION' && r.license.spdx_id) || '',
    homepage: r.homepage || '', page: r.html_url, icon: r.owner && r.owner.avatar_url, updated: r.pushed_at || '', topics: r.topics || [],
    version: (rel && rel.tag_name) || '', branch: g.ref || r.default_branch, readme: (readme || '').slice(0, README_LIMIT), archived: !!r.archived,
  };
}

async function githubListing(g, dir, branch) {
  const url = `https://api.github.com/repos/${g.owner}/${g.repo}/contents/${dir}?ref=${encodeURIComponent(branch)}`;
  const list = await soft(request(url, { headers: { accept: 'application/vnd.github+json' } }));
  return Array.isArray(list) ? list : [];
}

async function githubApp(g, info) {
  const dirs = g.path ? [g.path] : ['', 'docker', 'deploy'];
  for (const dir of dirs) {
    const list = await githubListing(g, dir, info.branch);
    const names = list.map(x => x.name);
    const compose = COMPOSE_NAMES.find(n => names.includes(n));
    if (compose) {
      const file = list.find(x => x.name === compose);
      return { subdir: dir, compose: await request(file.download_url, { as: 'text' }) };
    }
    if (names.includes('Dockerfile')) return { subdir: dir, dockerfile: true };
  }
  throw httpErr(400, 'no_app_in_repo');
}

function analyzeCompose(text) {
  let doc;
  try { doc = YAML.parse(text); } catch { throw httpErr(400, 'bad_compose'); }
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') throw httpErr(400, 'bad_compose');
  const services = [], warnings = [];
  const warn = (code, service, detail = '') => warnings.push({ code, service, detail });
  for (const [name, svc] of Object.entries(doc.services)) {
    const sp = S.specFromService(svc || {}, '');
    const s = {
      name, image: sp.image, build: !!svc.build,
      ports: sp.ports.map(p => `${p.host ? p.host + ':' : ''}${p.container}${p.proto === 'udp' ? '/udp' : ''}`),
      volumes: sp.volumes.map(v => `${v.source ? v.source + ':' : ''}${v.target}${v.ro ? ':ro' : ''}`),
    };
    services.push(s);
    if (sp.privileged) warn('privileged', name);
    if (sp.network.mode === 'host') warn('hostnet', name);
    for (const v of sp.volumes) {
      if (/docker\.sock$/.test(v.source)) warn('sock', name, v.source);
      else if (SENSITIVE.test(v.source)) warn('rootfs', name, v.source);
    }
    const caps = sp.capAdd.filter(c => RISKY_CAPS.includes(c));
    if (caps.length) warn('caps', name, caps.join(', '));
    if (sp.devices.length) warn('devices', name, sp.devices.map(d => d.host).join(', '));
    if (svc.build) warn('build', name);
    if (svc.pid === 'host') warn('pidhost', name);
  }
  return { services, warnings, relative: services.some(s => s.volumes.some(v => /^\.\/[^:]+\.[a-z0-9]+:/i.test(v))) };
}

async function enrichServices(result) {
  const list = result.services.filter(s => s.image && !/\$\{/.test(s.image));
  await Promise.all(list.slice(0, 8).map(async s => {
    try {
      const i = await imageInfo(s.image);
      Object.assign(s, { archs: i.archs, supported: i.supported, size: i.size, version: i.version });
      if (!i.supported) result.warnings.push({ code: 'arch', service: s.name, detail: i.archs.join(', ') });
      s.meta = i;
    } catch (e) { s.error = e.message; }
  }));
}

function composeFromImage(name, img) {
  const spec = S.cleanSpec({
    name, image: img.ref, restart: 'unless-stopped',
    ports: img.ports.map(p => { const [c, proto] = p.split('/'); return { host: c, container: c, proto }; }),
    volumes: img.volumes.map(v => ({ source: `./${v.split('/').filter(Boolean).join('-') || 'data'}`, target: v })),
  }, { compose: true });
  spec.network = { mode: 'default', networks: [], container: '' };
  const doc = new YAML.Document({ services: { [name]: {} } });
  S.writeService(doc, name, { ...spec, name: '' }, { currentName: '', standalone: true });
  return doc.toString({ lineWidth: 0, nullStr: '' });
}

const safeName = s => apps.appName(s) || 'app';

async function fromImage(input) {
  const ref = parseRef(input);
  const [img, hub] = await Promise.all([imageInfo(ref), hubInfo(ref)]);
  let gh = null;
  const src = /github\.com\/([^/]+)\/([^/#?]+)/.exec(img.source || img.url || '');
  if (src) gh = await soft(githubInfo({ owner: src[1], repo: src[2].replace(/\.git$/, ''), ref: '' }));
  const name = safeName(ref.repo.split('/').pop());
  const yaml = composeFromImage(name, img);
  const res = { kind: 'compose', editable: true, name, yaml, ...analyzeCompose(yaml) };
  res.services[0].meta = img;
  Object.assign(res.services[0], { archs: img.archs, supported: img.supported, size: img.size, version: img.version });
  if (!img.supported) res.warnings.push({ code: 'arch', service: name, detail: img.archs.join(', ') });
  res.info = {
    title: img.title || ref.short.split('/').pop(), subtitle: ref.ref,
    description: (hub && hub.description) || img.description || (gh && gh.description) || '',
    readme: (hub && hub.readme) || (gh && gh.readme) || '', stars: hub ? hub.stars : gh ? gh.stars : 0, pulls: hub ? hub.pulls : 0,
    updated: (hub && hub.updated) || img.created, version: img.version || (gh && gh.version) || (ref.tag !== 'latest' ? ref.tag : ''),
    license: img.licenses || (gh && gh.license) || '', icon: (gh && gh.icon) || '', official: !!(hub && hub.official),
    page: (hub && hub.page) || (gh && gh.page) || img.url || '', homepage: (gh && gh.homepage) || img.url || '', source: 'image',
  };
  return res;
}

async function fromGithub(g) {
  const info = await githubInfo(g);
  const app = await githubApp(g, info);
  const name = safeName(g.repo);
  const res = { kind: 'repo', editable: false, name, url: `https://codeload.github.com/${g.owner}/${g.repo}/tar.gz/${encodeURIComponent(info.branch)}`, subdir: app.subdir, file: `${g.repo}.tar.gz` };
  if (app.compose) {
    Object.assign(res, analyzeCompose(app.compose), { yaml: app.compose });
    await enrichServices(res);
  } else {
    Object.assign(res, { services: [{ name, image: '', build: true, ports: [], volumes: [] }], warnings: [{ code: 'build', service: name, detail: '' }] });
  }
  res.info = { ...info, subtitle: `${g.owner}/${g.repo}${app.subdir ? '/' + app.subdir : ''}`, source: 'github', pulls: 0 };
  delete res.info.branch;
  return res;
}

async function fromComposeUrl(u) {
  const text = await request(u.href, { as: 'text' });
  const res = { kind: 'compose', editable: true, ...analyzeCompose(text), yaml: text };
  const base = path.posix.basename(path.posix.dirname(u.pathname)) || u.hostname;
  res.name = safeName(/^(compose|docker-compose)\.ya?ml$/i.test(path.posix.basename(u.pathname)) ? base : path.posix.basename(u.pathname).replace(/\.ya?ml$/i, ''));
  if (res.relative) res.warnings.push({ code: 'relfiles', service: '', detail: '' });
  await enrichServices(res);
  const first = res.services.find(s => s.meta) || {};
  const m = first.meta || {};
  res.info = { title: m.title || res.name, subtitle: u.href, description: m.description || '', version: m.version || '', license: m.licenses || '', page: u.href, source: 'compose' };
  return res;
}

async function fromArchiveUrl(u) {
  const r = await soft(fetch(u.href, { method: 'HEAD', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'follow' }));
  const file = decodeURIComponent(path.posix.basename(u.pathname)) || 'app.tar.gz';
  return {
    kind: 'archive', editable: false, name: safeName(file), url: u.href, file, services: [], warnings: [],
    info: { title: file, subtitle: u.hostname, size: r && r.ok ? +r.headers.get('content-length') || 0 : 0, page: u.href, source: 'archive' },
  };
}

async function inspect(raw) {
  const input = String(raw || '').trim();
  if (!input) throw httpErr(400, 'bad_link');
  if (!/^https?:\/\//i.test(input)) return fromImage(input);
  let u;
  try { u = new URL(input); } catch { throw httpErr(400, 'bad_link'); }
  const host = u.hostname.replace(/^www\./, '');
  if (host === 'hub.docker.com') {
    const m = u.pathname.match(/^\/(?:_\/([^/]+)|r\/([^/]+\/[^/]+)|repository\/docker\/([^/]+\/[^/]+))/);
    if (!m) throw httpErr(400, 'bad_link');
    const tag = u.searchParams.get('tag') || (u.pathname.match(/\/tags?\/([^/]+)/) || [])[1];
    return fromImage((m[1] || m[2] || m[3]) + (tag ? ':' + tag : ''));
  }
  if (host === 'github.com') {
    const p = u.pathname.split('/');
    if (p[3] === 'pkgs' && p[4] === 'container') return fromImage(`ghcr.io/${p[1]}/${decodeURIComponent(p[5])}`);
    if (p[3] === 'blob' && /\.ya?ml$/i.test(u.pathname)) return fromComposeUrl(new URL(`https://raw.githubusercontent.com/${p[1]}/${p[2]}/${p.slice(4).join('/')}`));
    const g = parseGithub(u);
    if (!g) throw httpErr(400, 'bad_link');
    return fromGithub(g);
  }
  if (ARCHIVE_RE.test(u.pathname)) return fromArchiveUrl(u);
  if (/\.ya?ml$/i.test(u.pathname)) return fromComposeUrl(u);
  if (['ghcr.io', 'quay.io', 'lscr.io', 'gcr.io', 'registry.gitlab.com', 'cr.hotio.dev'].includes(host)) return fromImage(host + u.pathname.replace(/\/$/, ''));
  throw httpErr(400, 'unknown_link');
}

async function download(j, url, dest) {
  jlog(j, `download ${url}\n`);
  const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30 * 60e3) });
  if (!r.ok || !r.body) throw new Error(`download failed: HTTP ${r.status}`);
  let n = 0, mark = 0;
  const body = Readable.fromWeb(r.body);
  body.on('data', c => {
    n += c.length;
    if (n > MAX_DOWNLOAD) body.destroy(new Error('too_big'));
    if (n - mark > 20 * 1024 ** 2) { mark = n; jlog(j, `  ${(n / 1024 ** 2).toFixed(0)} MB\n`); }
  });
  await pipeline(body, fs.createWriteStream(dest));
  jlog(j, `  ${(n / 1024 ** 2).toFixed(1)} MB\n`);
}

const router = express.Router();

router.post('/remote/inspect', wrap(async (req, res) => {
  const r = await inspect(req.body && req.body.url);
  r.taken = await exists(apps.appDir(r.name));
  r.arch = ARCH;
  res.json(r);
}));

router.post('/remote/install', wrap(async (req, res) => {
  const { url, name: raw, subdir = '', file = 'app.tar.gz', hold } = req.body || {};
  if (!/^https?:\/\//i.test(url || '')) throw httpErr(400, 'bad_link');
  if (!ARCHIVE_RE.test(file)) throw httpErr(400, 'bad_archive');
  const name = apps.checkName(apps.appName(raw));
  if (await exists(apps.appDir(name))) throw httpErr(409, 'app_exists');
  if (subdir && (subdir.includes('..') || path.isAbsolute(subdir))) throw httpErr(400, 'bad_path');
  const j = runJob(`install ${name}`, async jj => {
    const tmp = path.join(os.tmpdir(), `solipos-dl-${Date.now().toString(36)}-${path.basename(file)}`);
    try {
      await download(jj, url, tmp);
      await apps.installArchive(jj, name, tmp, file, { cfg: {}, subdir, hold: !!hold });
    } catch (e) {
      await apps.cleanupFailed(name);
      await fsp.rm(tmp, { force: true });
      throw e;
    }
  });
  res.json({ job: j.id, name });
}));

module.exports = { router, parseRef, analyzeCompose, inspect };
