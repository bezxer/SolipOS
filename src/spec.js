'use strict';
const path = require('path');
const fsp = require('fs').promises;
const os = require('os');
const YAML = require('yaml');
const { docker } = require('./nodes');
const { httpErr } = require('./util');

const RESTARTS = ['no', 'always', 'unless-stopped', 'on-failure'];
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const PORT_RE = /^\d{1,5}(-\d{1,5})?$/;
const KEY_RE = /^[^=\s]+$/;

const str = v => (v == null ? '' : String(v));
const quoteArg = a => (/[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const joinArgs = v => (Array.isArray(v) ? v.map(quoteArg).join(' ') : str(v));
const splitArgs = s => (s.match(/(?:[^\s"']+|"(?:\\.|[^"])*"|'[^']*')+/g) || []).map(a => a.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/\\"/g, '"'));
const sameArgs = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
const isBindSource = s => /^[/.~]/.test(s);

function parseMem(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  const m = String(v).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/);
  if (!m) return 0;
  return Math.round(+m[1] * 1024 ** ' kmgt'.indexOf(m[2] || ' '));
}

function fmtMem(b) {
  if (!b) return undefined;
  const g = 1024 ** 3, mb = 1024 ** 2;
  return b % g === 0 ? `${b / g}g` : `${Math.round(b / mb)}m`;
}

function portRow(s) {
  if (typeof s === 'number') return { ip: '', host: '', container: String(s), proto: 'tcp' };
  if (s && typeof s === 'object') {
    return { ip: str(s.host_ip), host: str(s.published), container: str(s.target), proto: s.protocol === 'udp' ? 'udp' : 'tcp' };
  }
  const [body, proto] = str(s).split('/');
  const parts = body.split(':');
  const container = parts.pop();
  const host = parts.pop() || '';
  return { ip: parts.join(':').replace(/^\[|\]$/g, ''), host, container, proto: proto === 'udp' ? 'udp' : 'tcp' };
}

function volumeRow(v) {
  if (v && typeof v === 'object') {
    return { source: str(v.source), target: str(v.target), ro: !!v.read_only };
  }
  const parts = str(v).split(':');
  if (parts.length === 1) return { source: '', target: parts[0], ro: false };
  const opts = parts.length > 2 ? parts.slice(2).join(':').split(',') : [];
  return { source: parts[0], target: parts[1], ro: opts.includes('ro') };
}

function deviceRow(d) {
  if (d && typeof d === 'object') return { host: str(d.source || d.PathOnHost), container: str(d.target || d.PathInContainer) };
  const [hostPath, container] = str(d).split(':');
  return { host: hostPath, container: container || hostPath };
}

function envRows(env) {
  if (!env) return [];
  if (Array.isArray(env)) return env.map(e => { const i = String(e).indexOf('='); return i < 0 ? { key: String(e), value: '' } : { key: e.slice(0, i), value: e.slice(i + 1) }; });
  return Object.entries(env).map(([key, value]) => ({ key, value: str(value) }));
}

function imageHints(img) {
  const c = (img && img.Config) || {};
  return {
    env: envRows(c.Env).filter(e => e.key !== 'PATH'),
    ports: Object.keys(c.ExposedPorts || {}).map(k => { const [p, proto] = k.split('/'); return { container: p, proto: proto || 'tcp' }; }),
    volumes: Object.keys(c.Volumes || {}),
    cmd: joinArgs(c.Cmd), entrypoint: joinArgs(c.Entrypoint), user: str(c.User), workdir: str(c.WorkingDir),
  };
}

function emptySpec() {
  return {
    name: '', image: '', restart: 'unless-stopped', command: '', entrypoint: '', hostname: '', user: '',
    ports: [], volumes: [], env: [], network: { mode: 'bridge', networks: [], container: '' },
    devices: [], privileged: false, capAdd: [], memory: 0, cpus: 0,
  };
}

function specFromInspect(info, img) {
  const c = info.Config, hc = info.HostConfig, ic = (img && img.Config) || {};
  const s = emptySpec();
  s.name = info.Name.slice(1);
  s.image = c.Image;
  s.restart = hc.RestartPolicy && RESTARTS.includes(hc.RestartPolicy.Name) ? hc.RestartPolicy.Name : 'no';
  s.command = sameArgs(c.Cmd, ic.Cmd) ? '' : joinArgs(c.Cmd);
  s.entrypoint = sameArgs(c.Entrypoint, ic.Entrypoint) ? '' : joinArgs(c.Entrypoint);
  s.hostname = c.Hostname === info.Id.slice(0, 12) ? '' : str(c.Hostname);
  s.user = c.User === (ic.User || '') ? '' : str(c.User);

  const seen = new Set();
  for (const [k, binds] of Object.entries(hc.PortBindings || {})) {
    const [container, proto] = k.split('/');
    for (const b of binds || [{}]) {
      const ip = b.HostIp && b.HostIp !== '0.0.0.0' && b.HostIp !== '::' ? b.HostIp : '';
      const key = [ip, b.HostPort, container, proto].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      s.ports.push({ ip, host: str(b.HostPort), container, proto: proto === 'udp' ? 'udp' : 'tcp' });
    }
  }

  const targets = new Set();
  for (const b of hc.Binds || []) { const v = volumeRow(b); s.volumes.push(v); targets.add(v.target); }
  for (const m of hc.Mounts || []) {
    if (m.Type !== 'bind' && m.Type !== 'volume') continue;
    s.volumes.push({ source: str(m.Source), target: m.Target, ro: !!m.ReadOnly });
    targets.add(m.Target);
  }
  for (const m of info.Mounts || []) {
    if (m.Type === 'volume' && !targets.has(m.Destination)) s.volumes.push({ source: m.Name, target: m.Destination, ro: !m.RW });
  }

  const imgEnv = new Set(ic.Env || []);
  s.env = envRows((c.Env || []).filter(e => !imgEnv.has(e)));

  const mode = hc.NetworkMode || 'default';
  const nets = Object.keys((info.NetworkSettings || {}).Networks || {});
  if (mode === 'host' || mode === 'none') s.network.mode = mode;
  else if (mode.startsWith('container:')) Object.assign(s.network, { mode: 'container', container: mode.slice(10) });
  else if (mode === 'default' || mode === 'bridge') Object.assign(s.network, { mode: 'bridge', networks: nets.filter(n => n !== 'bridge') });
  else Object.assign(s.network, { mode: 'custom', networks: [mode, ...nets.filter(n => n !== mode)] });
  if (s.network.mode === 'bridge' && s.network.networks.length) s.network = { mode: 'custom', networks: nets, container: '' };

  s.devices = (hc.Devices || []).map(deviceRow);
  s.privileged = !!hc.Privileged;
  s.capAdd = hc.CapAdd || [];
  s.memory = hc.Memory || 0;
  s.cpus = hc.NanoCpus ? hc.NanoCpus / 1e9 : hc.CpuQuota > 0 && hc.CpuPeriod > 0 ? hc.CpuQuota / hc.CpuPeriod : 0;
  return s;
}

function specFromService(svc, project) {
  const s = emptySpec();
  s.image = str(svc.image);
  s.name = str(svc.container_name);
  s.restart = RESTARTS.includes(svc.restart) ? svc.restart : 'no';
  s.command = joinArgs(svc.command);
  s.entrypoint = joinArgs(svc.entrypoint);
  s.hostname = str(svc.hostname);
  s.user = str(svc.user);
  s.ports = (svc.ports || []).map(portRow);
  s.volumes = (svc.volumes || []).filter(v => typeof v !== 'object' || v.type === 'bind' || v.type === 'volume' || !v.type).map(volumeRow);
  s.env = envRows(svc.environment);
  if (svc.network_mode === 'host' || svc.network_mode === 'none') s.network.mode = svc.network_mode;
  else if (/^(container|service):/.test(str(svc.network_mode))) Object.assign(s.network, { mode: 'container', container: svc.network_mode.replace(/^\w+:/, '') });
  else if (svc.networks) {
    const names = Array.isArray(svc.networks) ? svc.networks : Object.keys(svc.networks);
    Object.assign(s.network, { mode: 'custom', networks: names.map(n => `${project}_${n}`) });
  } else s.network.mode = 'default';
  s.devices = (svc.devices || []).map(deviceRow);
  s.privileged = !!svc.privileged;
  s.capAdd = svc.cap_add || [];
  s.memory = parseMem(svc.mem_limit || (((svc.deploy || {}).resources || {}).limits || {}).memory);
  s.cpus = +(svc.cpus || (((svc.deploy || {}).resources || {}).limits || {}).cpus || 0) || 0;
  return s;
}

function cleanSpec(raw, { compose = false } = {}) {
  const s = { ...emptySpec(), ...(raw || {}) };
  s.name = str(s.name).trim();
  s.image = str(s.image).trim();
  if (!s.image && !compose) throw httpErr(400, 'image_required');
  if (s.name && !NAME_RE.test(s.name)) throw httpErr(400, 'bad_name');
  if (!RESTARTS.includes(s.restart)) s.restart = 'no';
  for (const k of ['command', 'entrypoint', 'hostname', 'user']) s[k] = str(s[k]).trim();

  s.ports = (s.ports || []).map(p => ({ ip: str(p.ip).trim(), host: str(p.host).trim(), container: str(p.container).trim(), proto: p.proto === 'udp' ? 'udp' : 'tcp' })).filter(p => p.container || p.host);
  for (const p of s.ports) if (!PORT_RE.test(p.container) || (p.host && !PORT_RE.test(p.host))) throw httpErr(400, 'bad_port');

  s.volumes = (s.volumes || []).map(v => ({ source: str(v.source).trim(), target: str(v.target).trim(), ro: !!v.ro })).filter(v => v.source || v.target);
  for (const v of s.volumes) if (!v.target.startsWith('/')) throw httpErr(400, 'bad_volume');

  s.env = (s.env || []).map(e => ({ key: str(e.key).trim(), value: str(e.value) })).filter(e => e.key);
  for (const e of s.env) if (!KEY_RE.test(e.key)) throw httpErr(400, 'bad_env');

  const n = s.network || {};
  const modes = compose ? ['default', 'bridge', 'host', 'none', 'custom', 'container'] : ['bridge', 'host', 'none', 'custom', 'container'];
  s.network = { mode: modes.includes(n.mode) ? n.mode : modes[0], networks: (n.networks || []).map(str).filter(Boolean), container: str(n.container) };
  if (s.network.mode === 'custom' && !s.network.networks.length) s.network.mode = compose ? 'default' : 'bridge';

  s.devices = (s.devices || []).map(d => ({ host: str(d.host).trim(), container: str(d.container).trim() })).filter(d => d.host);
  s.privileged = !!s.privileged;
  s.capAdd = [...new Set((s.capAdd || []).map(c => str(c).trim().toUpperCase().replace(/^CAP_/, '')).filter(Boolean))];
  s.memory = Math.max(0, Math.round(+s.memory || 0));
  s.cpus = Math.max(0, +s.cpus || 0);
  return s;
}

function expandPorts(p) {
  const [c1, c2] = p.container.split('-').map(Number);
  const [h1, h2] = p.host ? p.host.split('-').map(Number) : [];
  const out = [];
  for (let i = 0; i <= (c2 || c1) - c1; i++) {
    out.push({ key: `${c1 + i}/${p.proto}`, host: p.host ? String(h2 ? h1 + i : h1) : '', ip: p.ip });
  }
  return out;
}

function createBody(spec, old, imgCfg) {
  const base = old ? { ...old.Config } : {};
  if (old) {
    const ic = imgCfg || {};
    if (base.Env && ic.Env) base.Env = base.Env.filter(e => !ic.Env.includes(e));
    for (const k of ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'Volumes', 'Healthcheck', 'StopSignal']) if (sameArgs(base[k], ic[k])) delete base[k];
    if (base.Labels && ic.Labels) { base.Labels = { ...base.Labels }; for (const k in ic.Labels) if (base.Labels[k] === ic.Labels[k]) delete base.Labels[k]; }
    delete base.Hostname;
  }
  const cfg = { ...base, Image: spec.image };
  const set = (k, v) => { if (v) cfg[k] = v; else delete cfg[k]; };
  cfg.Env = spec.env.map(e => `${e.key}=${e.value}`);
  set('Cmd', spec.command && splitArgs(spec.command));
  set('Entrypoint', spec.entrypoint && splitArgs(spec.entrypoint));
  set('Hostname', spec.hostname);
  set('User', spec.user);

  const host = old ? { ...old.HostConfig } : {};
  cfg.ExposedPorts = { ...(cfg.ExposedPorts || {}) };
  host.PortBindings = {};
  for (const p of spec.ports) {
    for (const e of expandPorts(p)) {
      cfg.ExposedPorts[e.key] = {};
      if (e.host) (host.PortBindings[e.key] = host.PortBindings[e.key] || []).push({ HostIp: e.ip, HostPort: e.host });
    }
  }

  host.Binds = [];
  host.Mounts = (host.Mounts || []).filter(m => m.Type !== 'bind' && m.Type !== 'volume');
  const anon = {};
  for (const v of spec.volumes) {
    if (!v.source) anon[v.target] = {};
    else host.Binds.push(`${v.source}:${v.target}${v.ro ? ':ro' : ''}`);
  }
  if (Object.keys(anon).length) cfg.Volumes = { ...(cfg.Volumes || {}), ...anon };

  const retries = old && old.HostConfig.RestartPolicy ? old.HostConfig.RestartPolicy.MaximumRetryCount || 0 : 0;
  host.RestartPolicy = { Name: spec.restart, MaximumRetryCount: spec.restart === 'on-failure' ? retries : 0 };

  const n = spec.network;
  host.NetworkMode = n.mode === 'custom' ? n.networks[0] : n.mode === 'container' ? `container:${n.container}` : n.mode;
  host.Devices = spec.devices.map(d => ({ PathOnHost: d.host, PathInContainer: d.container || d.host, CgroupPermissions: 'rwm' }));
  host.Privileged = spec.privileged;
  host.CapAdd = spec.capAdd.length ? spec.capAdd : null;
  if ((host.Memory || 0) !== spec.memory) host.MemorySwap = 0;
  host.Memory = spec.memory;
  if (spec.cpus) Object.assign(host, { NanoCpus: Math.round(spec.cpus * 1e9), CpuQuota: 0, CpuPeriod: 0 });
  else host.NanoCpus = 0;
  return { cfg, host };
}

const quoted = (doc, v) => { const n = doc.createNode(v); n.type = 'QUOTE_DOUBLE'; return n; };
const quotedSeq = (doc, list) => { const n = doc.createNode(list); n.items.forEach(i => { i.type = 'QUOTE_DOUBLE'; }); return n; };

const portStr = p => `${p.ip ? (p.ip.includes(':') ? `[${p.ip}]` : p.ip) + ':' : ''}${p.host ? p.host + ':' : ''}${p.container}${p.proto === 'udp' ? '/udp' : ''}`;
const volStr = v => (v.source ? `${v.source}:${v.target}${v.ro ? ':ro' : ''}` : v.target);
const devStr = d => (d.container && d.container !== d.host ? `${d.host}:${d.container}` : d.host);

function writeService(doc, service, spec, { project, currentName, volumes = new Set(), standalone = false }) {
  const P = ['services', service];
  const put = (k, v) => (v === undefined || v === '' || v === false || (Array.isArray(v) && !v.length) ? doc.deleteIn([...P, k]) : doc.setIn([...P, k], v));
  if (spec.image) put('image', spec.image);
  if (spec.name && spec.name !== currentName) put('container_name', spec.name);
  put('restart', spec.restart === 'no' ? undefined : spec.restart);
  put('command', spec.command || undefined);
  put('entrypoint', spec.entrypoint || undefined);
  put('hostname', spec.hostname);
  put('user', spec.user);
  put('ports', spec.ports.length ? quotedSeq(doc, spec.ports.map(portStr)) : undefined);
  put('volumes', spec.volumes.length ? quotedSeq(doc, spec.volumes.map(volStr)) : undefined);
  put('environment', spec.env.length ? doc.createNode(Object.fromEntries(spec.env.map(e => [e.key, e.value]))) : undefined);
  const n = spec.network;
  doc.deleteIn([...P, 'network_mode']);
  doc.deleteIn([...P, 'networks']);
  if (n.mode === 'host' || n.mode === 'none' || n.mode === 'bridge') put('network_mode', n.mode);
  else if (n.mode === 'container') put('network_mode', `container:${n.container}`);
  else if (n.mode === 'custom') {
    const keys = n.networks.map(x => (project && x.startsWith(project + '_') ? x.slice(project.length + 1) : x));
    put('networks', keys);
    keys.forEach((k, i) => {
      if (doc.hasIn(['networks', k]) || k === 'default') return;
      const real = n.networks[i];
      doc.setIn(['networks', k], real === k ? { external: true } : { name: real, external: true });
    });
  }
  for (const v of spec.volumes) {
    if (!v.source || isBindSource(v.source)) continue;
    const key = project && v.source.startsWith(project + '_') ? v.source.slice(project.length + 1) : v.source;
    if (key !== v.source) {
      const list = doc.getIn([...P, 'volumes']);
      list.items.forEach(it => { if (it.value.startsWith(v.source + ':')) it.value = key + it.value.slice(v.source.length); });
    }
    if (doc.hasIn(['volumes', key])) continue;
    if (standalone || (key === v.source && volumes.has(v.source))) doc.setIn(['volumes', key], { external: true });
    else doc.setIn(['volumes', key], null);
  }
  put('devices', spec.devices.length ? quotedSeq(doc, spec.devices.map(devStr)) : undefined);
  put('privileged', spec.privileged || undefined);
  put('cap_add', spec.capAdd.length ? spec.capAdd : undefined);
  put('mem_limit', fmtMem(spec.memory));
  put('cpus', spec.cpus || undefined);
  if (!doc.getIn(P)) doc.setIn(P, {});
}

function serviceYaml(spec) {
  const service = (spec.name || spec.image.split('/').pop().split(':')[0] || 'app').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const doc = new YAML.Document({ services: { [service]: {} } });
  const n = spec.network.mode === 'bridge' ? { ...spec.network, mode: 'default' } : spec.network;
  writeService(doc, service, { ...spec, network: n }, { currentName: '', standalone: true });
  return doc.toString({ lineWidth: 0, nullStr: '' });
}

async function readJsonSafe(f) { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; } }

async function appMetas() {
  const out = [];
  const apps = require('./apps');
  for (const d of await fsp.readdir(apps.appsRoot()).catch(() => [])) {
    const m = await readJsonSafe(path.join(apps.appsRoot(), d, '.solipos.json'));
    if (m) out.push(m);
  }
  return out;
}

async function contextOf(info) {
  const l = info.Config.Labels || {};
  const project = l['com.docker.compose.project'] || '';
  const service = l['com.docker.compose.service'] || '';
  const name = info.Name.slice(1);
  const metas = await appMetas();
  if (project) {
    const m = metas.find(x => x.name === project && x.type === 'compose');
    if (m && service) return { kind: 'compose-app', app: m.name, project, service, meta: m };
    const g = metas.find(x => x.type === 'container' && (x.containers || []).includes(name));
    return g ? { kind: 'container', app: g.name, meta: g, project, service } : { kind: 'compose', project, service };
  }
  const own = l['solipos.app'] || l['minicasa.app'];
  const m = metas.find(x => (x.type === 'container' && (x.containers || [x.container]).includes(name)) || (own && x.name === own));
  return m ? { kind: 'container', app: m.name, meta: m } : { kind: 'container' };
}

async function readService(ctx) {
  const file = path.join(require('./apps').appDir(ctx.app), ctx.meta.compose);
  const doc = YAML.parseDocument(await fsp.readFile(file, 'utf8'));
  const svc = doc.getIn(['services', ctx.service]);
  if (!svc) throw httpErr(404, 'service_not_found');
  return { file, doc, svc: svc.toJSON() };
}

async function describe(id) {
  const info = await docker.getContainer(id).inspect();
  const img = await docker.getImage(info.Image).inspect().catch(() => null);
  const ctx = await contextOf(info);
  let spec;
  if (ctx.kind === 'compose-app') {
    const { svc } = await readService(ctx);
    spec = specFromService(svc, ctx.project);
    if (!spec.name) spec.name = info.Name.slice(1);
    if (!spec.image) spec.image = '';
  } else spec = specFromInspect(info, img);
  return {
    id: info.Id, spec, image: imageHints(img), running: info.State.Running,
    source: { kind: ctx.kind, app: ctx.app || '', project: ctx.project || '', service: ctx.service || '', build: ctx.kind === 'compose-app' && !spec.image },
    hints: { appsDir: require('./apps').hostAppDir('').replace(/[\\/]$/, ''), cores: os.cpus().length || os.availableParallelism(), mem: os.totalmem() },
  };
}

module.exports = {
  RESTARTS, emptySpec, cleanSpec, specFromInspect, specFromService, imageHints, createBody,
  writeService, serviceYaml, contextOf, readService, describe, appMetas, parseMem,
};
