'use strict';
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { DATA_DIR } = require('./config');
const { httpErr, wrap, writeJson, readJson } = require('./util');
const { runJob, jlog } = require('./jobs');
const nodes = require('./nodes');

const FILE = path.join(DATA_DIR, 'vpn.json');
const VPN_IMAGE = /wg-easy|wireguard|openvpn|pivpn|tailscale|netbird|headscale|firezone|zerotier|wg-portal|amnezia/i;
let cfg = null;
const conf = async () => { if (!cfg) cfg = await readJson(FILE, {}); return cfg; };
const key = (node, kind, tun) => `${node}:${kind}:${tun}`;

const mon = () => require('./monitor');
const call = (id, cmd, args, ms) => mon().src(id).call(cmd, args, ms).catch(e => {
  if (/unknown_cmd/.test(e.message)) throw httpErr(409, 'agent_old');
  throw httpErr(e.status && e.status < 500 ? e.status : 409, e.message);
});

const machines = () => [nodes.local, ...nodes.list()].map(n => nodes.publicNode(n));

async function containersOf(n) {
  try {
    const list = await nodes.runIn(nodes.local.id === n.id ? nodes.local : nodes.find(n.id), () => nodes.docker.listContainers({ all: true }));
    return list.filter(c => VPN_IMAGE.test(c.Image)).map(c => ({
      id: c.Id, name: c.Names[0].slice(1), image: c.Image, state: c.State,
      kind: /openvpn|pivpn/i.test(c.Image) ? 'openvpn' : /tailscale|headscale/i.test(c.Image) ? 'tailscale' : /netbird/i.test(c.Image) ? 'netbird' : /zerotier/i.test(c.Image) ? 'zerotier' : 'wireguard',
      web: [...new Set(c.Ports.filter(p => p.PublicPort && p.Type === 'tcp').map(p => p.PublicPort))],
      udp: [...new Set(c.Ports.filter(p => p.PublicPort && p.Type === 'udp').map(p => p.PublicPort))],
    }));
  } catch { return []; }
}

const router = express.Router();

router.get('/vpn', wrap(async (req, res) => {
  const c = await conf();
  const out = await Promise.all(machines().map(async n => {
    const row = { node: { id: n.id, name: n.name, local: !!n.local, online: n.online, os: n.os, host: n.local ? null : n.host } };
    if (!n.online) return row;
    const [state, cts] = await Promise.all([call(n.id, 'vpn.status', {}, 25000).catch(e => ({ error: e.message })), containersOf(n)]);
    row.state = state; row.containers = cts;
    for (const t of (state && state.wireguard) || []) {
      const k = key(n.id, 'wg', t.name);
      if (!(c[k] && c[k].endpoint) && t.hint && t.hint.endpoint) { c[k] = { endpoint: t.hint.endpoint, dns: (c[k] && c[k].dns) || t.hint.dns || '' }; await writeJson(FILE, c); }
      t.settings = c[k] || {};
      delete t.hint;
    }
    for (const t of (state && state.openvpn) || []) t.settings = c[key(n.id, 'ov', t.name)] || {};
    return row;
  }));
  res.json(out);
}));

router.put('/vpn/:node/:kind(wg|ov)/:tun/settings', wrap(async (req, res) => {
  const c = await conf();
  const b = req.body || {};
  const endpoint = String(b.endpoint || '').trim().slice(0, 200);
  if (endpoint && !/^[\w.-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(endpoint)) throw httpErr(400, 'bad_endpoint');
  const dns = String(b.dns || '').trim().slice(0, 120);
  if (dns && !/^[\w.:, -]+$/.test(dns)) throw httpErr(400, 'bad_dns');
  c[key(req.params.node, req.params.kind, req.params.tun)] = { endpoint, dns };
  await writeJson(FILE, c);
  res.json({ ok: true });
}));

const qr = text => QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'L' });

async function wgEndpoint(node, tun, st) {
  const s = (await conf())[key(node, 'wg', tun)] || {};
  if (!s.endpoint) return { ...s, endpoint: '' };
  const ep = /:\d+$/.test(s.endpoint) || /\]:\d+$/.test(s.endpoint) ? s.endpoint : `${s.endpoint}:${st || 51820}`;
  return { ...s, endpoint: ep };
}

router.post('/vpn/:node/wg/:tun/peers', wrap(async (req, res) => {
  const { node, tun } = req.params;
  const b = req.body || {};
  const s = await wgEndpoint(node, tun, +b.port);
  if (!s.endpoint) throw httpErr(400, 'need_endpoint');
  const r = await call(node, 'vpn.wg.add', { iface: tun, name: String(b.name || '').trim(), full: b.mode ? b.mode === 'full' : b.full !== false, mode: ['server', 'home', 'full'].includes(b.mode) ? b.mode : '', dns: b.dns != null ? String(b.dns).trim() : s.dns || '', endpoint: s.endpoint });
  res.json({ ...r, qr: await qr(r.config) });
}));

router.get('/vpn/:node/wg/:tun/peers/conf', wrap(async (req, res) => {
  const r = await call(req.params.node, 'vpn.wg.conf', { iface: req.params.tun, publicKey: String(req.query.key || '') });
  res.json({ ...r, qr: await qr(r.config) });
}));

router.put('/vpn/:node/wg/:tun/peers/name', wrap(async (req, res) => {
  res.json(await call(req.params.node, 'vpn.wg.rename', { iface: req.params.tun, publicKey: String(req.query.key || ''), name: String((req.body || {}).name || '') }));
}));

router.delete('/vpn/:node/wg/:tun/peers', wrap(async (req, res) => {
  res.json(await call(req.params.node, 'vpn.wg.remove', { iface: req.params.tun, publicKey: String(req.query.key || '') }));
}));

router.post('/vpn/:node/:kind(wg|ov)/:tun/:act(start|stop)', wrap(async (req, res) => {
  const { node, kind, tun, act } = req.params;
  res.json(await call(node, kind === 'wg' ? 'vpn.wg.toggle' : 'vpn.ov.toggle', kind === 'wg' ? { iface: tun, up: act === 'start' } : { tunnel: tun, up: act === 'start' }, 60000));
}));

router.post('/vpn/:node/wg/:tun/internet', wrap(async (req, res) => {
  res.json(await call(req.params.node, 'vpn.wg.nat', { iface: req.params.tun }, 60000));
}));

router.post('/vpn/:node/wg', wrap(async (req, res) => {
  const { node } = req.params;
  const b = req.body || {};
  const iface = String(b.iface || 'wg0');
  const port = +b.port || 51820;
  const endpoint = String(b.endpoint || '').trim();
  if (endpoint && !/^[\w.-]+(:\d{1,5})?$/.test(endpoint)) throw httpErr(400, 'bad_endpoint');
  const j = runJob(`WireGuard ${iface}`, async j => {
    jlog(j, `${iface}: port ${port}, ${b.subnet || '10.8.0.0/24'}\n`);
    const r = await call(node, 'vpn.wg.create', { iface, port, subnet: String(b.subnet || '') }, 600000);
    if (r.warning) jlog(j, `! ${r.warning}\n`);
    const c = await conf();
    c[key(node, 'wg', iface)] = { endpoint, dns: String(b.dns || '').trim() };
    await writeJson(FILE, c);
    jlog(j, `${iface}: ready\n`);
  });
  res.json({ job: j.id });
}));

router.post('/vpn/:node/ov', wrap(async (req, res) => {
  const { node } = req.params;
  const b = req.body || {};
  const name = String(b.name || 'server');
  if (!/^[A-Za-z0-9_-]{1,15}$/.test(name)) throw httpErr(400, 'bad_iface');
  const port = +b.port || 1194;
  const endpoint = String(b.endpoint || '').trim();
  if (endpoint && !/^[\w.-]+(:\d{1,5})?$/.test(endpoint)) throw httpErr(400, 'bad_endpoint');
  const j = runJob(`OpenVPN ${name}`, async j => {
    jlog(j, `${name}: port ${port}/udp, ${b.subnet || '10.9.0.0/24'}\n`);
    const r = await call(node, 'vpn.ov.create', { name, port, proto: 'udp', subnet: String(b.subnet || '') }, 900000);
    if (r.warning) jlog(j, `! ${r.warning}\n`);
    const c = await conf();
    c[key(node, 'ov', name)] = { endpoint, dns: String(b.dns || '').trim() };
    await writeJson(FILE, c);
    jlog(j, `${name}: ready\n`);
  });
  res.json({ job: j.id });
}));

router.post('/vpn/:node/ov/:tun/clients', wrap(async (req, res) => {
  const { node, tun } = req.params;
  const s = (await conf())[key(node, 'ov', tun)] || {};
  const mode = String((req.body || {}).mode || '');
  res.json(await call(node, 'vpn.ov.add', { tunnel: tun, name: String((req.body || {}).name || '').trim(), endpoint: s.endpoint || '', mode: ['server', 'home', 'full'].includes(mode) ? mode : '' }, 120000));
}));

router.get('/vpn/:node/ov/:tun/clients/conf', wrap(async (req, res) => {
  const { node, tun } = req.params;
  const s = (await conf())[key(node, 'ov', tun)] || {};
  res.json(await call(node, 'vpn.ov.conf', { tunnel: tun, name: String(req.query.name || ''), endpoint: s.endpoint || '' }));
}));

router.delete('/vpn/:node/ov/:tun/clients', wrap(async (req, res) => {
  res.json(await call(req.params.node, 'vpn.ov.revoke', { tunnel: req.params.tun, name: String(req.query.name || '') }, 120000));
}));

module.exports = { router };
