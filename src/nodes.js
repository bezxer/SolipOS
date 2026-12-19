'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const https = require('https');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { EventEmitter } = require('events');
const events = new EventEmitter();
const Docker = require('dockerode');
const { DATA_DIR } = require('./config');
const { httpErr, readJson, writeJson } = require('./util');

const FILE = path.join(DATA_DIR, 'nodes.json');
const RUN_DIR = path.join(os.tmpdir(), `solipos-${process.pid}`);
const PROBE_PORT = +process.env.SOLIPOS_DISCOVERY_PORT || 7746;
const ANNOUNCE_PORT = +process.env.SOLIPOS_ANNOUNCE_PORT || 7745;
const AGENT_PORT = 7747;
const ID_RE = /^[a-f0-9]{8,32}$/;

fs.mkdirSync(RUN_DIR, { recursive: true });

const als = new AsyncLocalStorage();
const local = { id: 'local', local: true, name: os.hostname() };
const localDocker = new Docker({ socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock' });

let state = { serverId: '', nodes: [] };
const runtime = new Map();
const seen = new Map();

function load() {
  try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  if (!state.serverId) { state.serverId = crypto.randomBytes(8).toString('hex'); save(); }
  state.nodes = state.nodes || [];
}
const save = () => writeJson(FILE, state, 0o600).catch(e => console.error('[nodes] save', e.message));
load();

const list = () => state.nodes;
const find = id => (id === 'local' || !id ? local : state.nodes.find(n => n.id === id));
const current = () => (als.getStore() || {}).node || local;
const isLocal = n => !n || n.local;
const runIn = (node, fn) => als.run({ node }, fn);

function agentOpts(n) {
  return { host: n.host, port: n.port, ca: n.cert, checkServerIdentity: () => undefined, servername: 'solipos-agent' };
}

// A machine that vanished (powered off, cable pulled) never answers the TCP handshake; without a connect deadline every
// request to it hangs for minutes and piles up. Connecting is separate from the (much longer) idle timeout.
const CONNECT_MS = +process.env.SOLIPOS_CONNECT_MS || 4000;
function agentRequest(n, method, pathname, { headers = {}, body, timeout = 30000, fresh = false, onReq } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...agentOpts(n), ...(fresh ? { agent: false } : {}), method, path: pathname, headers: { authorization: `Bearer ${n.token}`, ...headers }, timeout }, resolve);
    req.on('socket', sock => {
      if (!sock.connecting) return;
      const t = setTimeout(() => req.destroy(Object.assign(new Error('node_offline'), { status: 502 })), CONNECT_MS);
      sock.once('secureConnect', () => clearTimeout(t)); sock.once('close', () => clearTimeout(t));
    });
    req.on('error', () => suspect(n));
    if (onReq) onReq(req);
    if (process.env.SOLIPOS_DEBUG && !onReq) { const T = (...x) => console.log('[req]', Date.now() % 100000, method, pathname.slice(0, 50), ...x); T('send'); req.on('socket', s => { T('socket', s.connecting ? 'new' : 'reused'); s.on('close', () => T('sock-close')); }); req.on('finish', () => T('req-sent')); req.on('response', r => { T('response', r.statusCode); r.on('end', () => T('end')); }); req.on('error', e => T('error', e.message)); if (body && body.on) body.on('end', () => T('body-end')).on('error', e => T('body-error', e.message)); }
    req.on('timeout', () => req.destroy(Object.assign(new Error('node_offline'), { status: 502 })));
    req.on('error', e => reject(Object.assign(new Error(e.message === 'node_offline' ? 'node_offline' : 'node_offline'), { status: 502, cause: e })));
    if (body && typeof body.pipe === 'function') { body.on('error', e => req.destroy(e)); body.pipe(req); }
    else req.end(body);
  });
}

async function agentJson(n, method, pathname, data, { timeout } = {}) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  const res = await agentRequest(n, method, pathname, { body, timeout, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {} });
  let text = '';
  for await (const c of res) text += c;
  let out;
  try { out = JSON.parse(text); } catch { out = { error: text.trim() || 'bad_response' }; }
  if (res.statusCode >= 400) throw httpErr(res.statusCode === 401 ? 502 : res.statusCode, res.statusCode === 401 ? 'node_unpaired' : out.error || 'node_error');
  return out;
}

const STREAM_IDLE = +process.env.SOLIPOS_STREAM_IDLE || 10 * 60e3;
async function agentStream(n, method, pathname, data, onText) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  const T = process.env.SOLIPOS_DEBUG ? (...x) => console.log('[stream]', Date.now() % 100000, pathname, ...x) : () => {};
  T('send', JSON.stringify(data).slice(0, 80));
  const res = await agentRequest(n, method, pathname, { body, timeout: 0, fresh: true, onReq: req => { req.on('socket', s => { T('socket'); s.on('secureConnect', () => T('tls')); s.on('close', () => T('sock-close')); }); req.on('finish', () => T('req-sent')); }, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {} });
  T('response', res.statusCode); res.on('end', () => T('end-event')); res.on('close', () => T('close-event'));
  if (res.statusCode >= 400) { let t = ''; for await (const c of res) t += c; throw httpErr(502, (JSON.parse(t || '{}').error) || 'node_error'); }
  let tail = '', code = null, idle = null;
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => res.destroy(Object.assign(new Error('node_stream_timeout'), { status: 504 })), STREAM_IDLE); };
  arm();
  try {
    for await (const chunk of res) {
      arm();
      const s = chunk.toString();
      T('chunk', s.length, JSON.stringify(s.slice(0, 40)));
      tail = (tail + s).slice(-200);
      const m = /\n__EXIT__ (\d+)\n?$/.exec(tail);
      onText(s.replace(/\n__EXIT__ \d+\n?$/, ''));
      if (m) code = +m[1];
    }
  } finally { clearTimeout(idle); }
  return code == null ? 1 : code;
}

function proxySocket(n) {
  let r = runtime.get(n.id);
  if (r && r.sock) return r.sock;
  const sock = path.join(RUN_DIR, `${n.id}.sock`);
  try { fs.unlinkSync(sock); } catch {}
  const server = http.createServer((req, res) => {
    const node = find(n.id);
    if (!node) { res.writeHead(502); return res.end(); }
    const headers = { ...req.headers, authorization: `Bearer ${node.token}`, host: 'solipos-agent' };
    const up = https.request({ ...agentOpts(node), method: req.method, path: '/docker' + req.url, headers }, ur => {
      res.writeHead(ur.statusCode, ur.headers);
      res.flushHeaders();
      ur.pipe(res);
    });
    up.on('socket', sock => {
      if (!sock.connecting) return;
      const t = setTimeout(() => up.destroy(new Error('node_offline')), CONNECT_MS);
      sock.once('secureConnect', () => clearTimeout(t)); sock.once('close', () => clearTimeout(t));
    });
    up.on('error', () => { suspect(node); if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"message":"node_offline"}'); });
    req.pipe(up);
  });
  const tunnel = (req, client, head) => {
    const node = find(n.id);
    if (!node) return client.destroy();
    const up = tls.connect(agentOpts(node), () => {
      clearTimeout(ct);
      const lines = [`${req.method} /docker${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^(authorization|host)$/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push('Host: solipos-agent', `Authorization: Bearer ${node.token}`, '', '');
      up.write(lines.join('\r\n'));
      if (head && head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    const ct = setTimeout(() => up.destroy(new Error('node_offline')), CONNECT_MS);
    up.on('error', () => { clearTimeout(ct); suspect(node); client.destroy(); });
    client.on('error', () => up.destroy());
  };
  server.on('upgrade', tunnel);
  server.on('connect', tunnel);
  server.listen(sock);
  r = { ...(r || {}), sock, server };
  runtime.set(n.id, r);
  return sock;
}

function dockerFor(n) {
  if (isLocal(n)) return localDocker;
  const r = runtime.get(n.id) || {};
  if (!r.docker) {
    r.docker = new Docker({ socketPath: proxySocket(n) });
    runtime.set(n.id, { ...runtime.get(n.id), docker: r.docker });
  }
  return runtime.get(n.id).docker;
}

const docker = new Proxy({}, {
  get(_, k) {
    const d = dockerFor(current());
    const v = d[k];
    return typeof v === 'function' ? v.bind(d) : v;
  },
});

const cliEnv = () => (isLocal(current()) ? {} : { DOCKER_HOST: `unix://${proxySocket(current())}` });

// paths that must work for an offline machine (managing it, bringing its apps up elsewhere)
const OFFLINE_OK = /^\/(nodes|recover|jobs|vpn|monitor|settings|auth|me|login|logout|backup)(\/|$)/;
function middleware(req, res, next) {
  const id = req.get('x-node') || req.query.node || 'local';
  const node = find(id);
  if (!node) return res.status(404).json({ error: 'node_not_found' });
  // answer at once for a machine known to be offline, instead of letting the browser wait on a dead host
  if (!isLocal(node) && isOffline(node) && !OFFLINE_OK.test(req.path)) return res.status(502).json({ error: 'node_offline' });
  als.run({ node }, next);
}

function proxyHttp(req, res) {
  const n = current();
  const isJson = req.is('application/json');
  const body = isJson ? JSON.stringify(req.body || {}) : undefined;
  const headers = {};
  for (const h of ['content-type', 'range', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];
  if (isJson) headers['content-length'] = Buffer.byteLength(body);
  else if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
  agentRequest(n, req.method, req.originalUrl.replace(/([?&])node=[^&]*&?/, '$1').replace(/[?&]$/, ''), { headers, body: isJson ? body : (['GET', 'HEAD', 'DELETE'].includes(req.method) ? undefined : req), timeout: 60000 })
    .then(up => {
      const h = { ...up.headers };
      delete h.connection;
      res.writeHead(up.statusCode === 401 ? 502 : up.statusCode, h);
      res.flushHeaders();
      up.pipe(res);
    })
    .catch(e => res.status(502).json({ error: e.message }));
}

const remoteOnly = (req, res, next) => (isLocal(current()) ? next() : proxyHttp(req, res));

function broadcastTargets() {
  const out = new Set(['255.255.255.255']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b | (~mask[i] & 255))).join('.'));
    }
  }
  return [...out];
}

function remember(info, address) {
  if (!info || !ID_RE.test(info.id || '')) return;
  seen.set(info.id, { ...info, address, at: Date.now() });
  const n = state.nodes.find(x => x.id === info.id);
  if (n && n.host !== address && address) { n.host = address; save(); }
}

function listen() {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (msg, rinfo) => {
    try { const m = JSON.parse(msg); if (m.agent) remember(m.agent, rinfo.address); } catch {}
  });
  sock.on('error', () => sock.close());
  sock.bind(ANNOUNCE_PORT, () => sock.unref());
}
listen();

function sweepTargets() {
  const out = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || /^(172\.(1[7-9]|2\d|3[01])|169\.254)\./.test(a.address)) continue;
      const p = a.address.split('.').map(Number);
      for (let h = 1; h < 255; h++) if (h !== p[3]) out.add(`${p[0]}.${p[1]}.${p[2]}.${h}`);
    }
  }
  return [...out].slice(0, 1024);
}

function scan({ address, wait = 2000 } = {}) {
  return new Promise(resolve => {
    const sock = dgram.createSocket('udp4');
    const found = new Map();
    sock.on('message', (msg, rinfo) => {
      try { const m = JSON.parse(msg); if (m.agent) { remember(m.agent, rinfo.address); found.set(m.agent.id, { ...m.agent, address: rinfo.address }); } } catch {}
    });
    sock.on('error', () => {});
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch {}
      const probe = Buffer.from(JSON.stringify({ solipos: 'probe', server: state.serverId }));
      for (const t of address ? [address] : broadcastTargets()) sock.send(probe, PROBE_PORT, t, () => {});
      if (!address) {
        const hosts = sweepTargets();
        let i = 0;
        const burst = () => { for (let k = 0; k < 64 && i < hosts.length; k++, i++) sock.send(probe, PROBE_PORT, hosts[i], () => {}); if (i < hosts.length) setTimeout(burst, 15); };
        burst();
      }
      setTimeout(() => {
        try { sock.close(); } catch {}
        for (const [id, s] of seen) if (!address && Date.now() - s.at < 120e3 && !found.has(id)) found.set(id, s);
        resolve([...found.values()].map(a => ({ ...a, known: !!state.nodes.find(n => n.id === a.id) })));
      }, wait);
    });
  });
}

function peerCert(host, port) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false, servername: 'solipos-agent', timeout: 8000 }, () => {
      const c = s.getPeerCertificate(true);
      s.end();
      if (!c || !c.raw) return reject(httpErr(502, 'node_offline'));
      const pem = `-----BEGIN CERTIFICATE-----\n${c.raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
      resolve({ pem, fingerprint: crypto.createHash('sha256').update(c.raw).digest('hex') });
    });
    s.on('timeout', () => { s.destroy(); reject(httpErr(502, 'node_offline')); });
    s.on('error', () => reject(httpErr(502, 'node_offline')));
  });
}

async function pair({ host, port = AGENT_PORT, code, name }) {
  host = String(host || '').trim();
  port = +port || AGENT_PORT;
  code = String(code || '').replace(/\D/g, '');
  if (!host || code.length !== 6) throw httpErr(400, 'bad_code');
  const { pem, fingerprint } = await peerCert(host, port);
  const nonce = crypto.randomBytes(16).toString('hex');
  const proof = crypto.createHmac('sha256', code).update(fingerprint + nonce).digest('hex');
  const tmp = { host, port, cert: pem, token: '' };
  const r = await agentJson(tmp, 'POST', '/api/agent/pair', { nonce, proof, server: { id: state.serverId, name: os.hostname() } }).catch(e => {
    if (/wrong_code|code_expired/.test(e.message)) throw httpErr(403, e.message);
    throw e;
  });
  const i = r.info;
  if (i.fingerprint !== fingerprint) throw httpErr(502, 'node_mismatch');
  const node = { id: i.id, name: name || i.name, host, port, token: r.token, cert: pem, fingerprint, os: i.os, arch: i.arch, version: i.version, appsDir: i.appsDir, sep: i.sep, added: Date.now() };
  state.nodes = state.nodes.filter(n => n.id !== node.id).concat(node);
  runtime.delete(node.id);
  await save();
  poll(node);
  events.emit('change');
  return node;
}

async function unpair(id, { wait = false } = {}) {
  const n = find(id);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  const r = runtime.get(id);
  if (r && r.server) r.server.close();
  runtime.delete(id);
  status.delete(id);
  state.nodes = state.nodes.filter(x => x.id !== id);
  await save();
  events.emit('change');
  const bye = agentRequest(n, 'DELETE', '/api/agent/pair', { timeout: 5000 }).then(res => res.resume(), () => {});
  if (wait) await bye;
}

async function rename(id, name) {
  const n = find(id);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  n.name = String(name || '').trim().slice(0, 40) || n.name;
  await save();
  return n;
}

const status = new Map();
const isOffline = n => { const s = status.get(n.id); return !!s && s.online === false; };
// a failed request is a hint the machine may be gone: re-check it now instead of at the next tick
const polling = new Set();
function suspect(n) { if (!n || !n.id || polling.has(n.id) || isOffline(n)) return; setImmediate(() => poll(n)); }
async function poll(n) {
  if (polling.has(n.id)) return;
  polling.add(n.id);
  try { await pollOnce(n); } finally { polling.delete(n.id); }
}
async function pollOnce(n) {
  const s = status.get(n.id) || {};
  try {
    const sys = await agentJson(n, 'GET', '/api/system', undefined, { timeout: 6000 });
    status.set(n.id, { online: true, at: Date.now(), sys, infoAt: s.infoAt });
    if (s.online === false) events.emit('up', n);
    if (!n.lastOnline || Date.now() - n.lastOnline > 300e3) { n.lastOnline = Date.now(); save(); }
    if (sys.agent && sys.agent !== n.version) { n.version = sys.agent; save(); }
    if (!s.infoAt || Date.now() - s.infoAt > 60000) {
      const i = await agentJson(n, 'GET', '/api/agent/info').catch(() => null);
      if (i && i.appsDir && (i.appsDir !== n.appsDir || i.sep !== n.sep)) { n.appsDir = i.appsDir; n.sep = i.sep || n.sep; save(); }
      status.get(n.id).infoAt = Date.now();
    }
  } catch (e) {
    status.set(n.id, { ...s, online: false, error: e.message, at: Date.now(), offSince: s.offSince || (s.online ? Date.now() : n.lastOnline || n.added || Date.now()) });
    if (s.online) { n.lastOnline = Date.now(); save(); events.emit('down', n); }
  }
}
setInterval(() => state.nodes.forEach(poll), +process.env.SOLIPOS_POLL_MS || 5000).unref();
setTimeout(() => state.nodes.forEach(poll), 500).unref();

function publicNode(n) {
  if (n.local) return { id: 'local', name: os.hostname(), local: true, online: true, os: process.platform, arch: process.arch === 'x64' ? 'amd64' : process.arch };
  const s = status.get(n.id) || {};
  return { id: n.id, name: n.name, host: n.host, port: n.port, os: n.os, arch: n.arch, version: n.version, added: n.added, online: !!s.online, seen: s.at || 0, offSince: s.online ? 0 : s.offSince || 0, sys: s.sys || null, error: s.online ? '' : s.error || '' };
}

function hostAppsDir(n = current()) {
  return isLocal(n) ? null : n.appsDir;
}

module.exports = {
  als, local, list, find, current, isLocal, isOffline, runIn, docker, dockerFor, cliEnv, middleware, remoteOnly, proxyHttp,
  agentRequest, agentJson, agentStream, scan, pair, unpair, rename, publicNode, poll, hostAppsDir, state: () => state, events,
};
