'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ROOT } = require('./config');
const { httpErr, wrap } = require('./util');
const { runJob, jlog } = require('./jobs');
const nodes = require('./nodes');

const DIST = path.join(ROOT, 'agent-dist');
const TARGETS = ['linux-amd64', 'linux-arm64', 'linux-arm', 'darwin-amd64', 'darwin-arm64', 'windows-amd64', 'windows-arm64'];
const latest = () => { try { return fs.readFileSync(path.join(DIST, 'VERSION'), 'utf8').trim(); } catch { return ''; } };
const vnum = v => String(v || '0').split('.').map(Number).reduce((a, x) => a * 1000 + (x || 0), 0);
const targetOf = n => `${n.os}-${n.arch}`;
const binName = t => `solipos-agent-${t}${t.startsWith('windows') ? '.exe' : ''}`;
const origin = req => `${req.protocol}://${req.get('host')}`;

const INSTALL_SH = base => `#!/bin/sh
set -e
os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  armv7l|armv6l|arm*) arch=arm ;;
  *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;;
esac
case "$os" in linux|darwin) ;; *) echo "Unsupported OS: $os"; exit 1 ;; esac
tmp=$(mktemp -d)
echo "Downloading SolipOS agent for $os/$arch"
if command -v curl >/dev/null 2>&1; then curl -fsSL "${base}/agent/download/$os-$arch" -o "$tmp/solipos-agent"
else wget -qO "$tmp/solipos-agent" "${base}/agent/download/$os-$arch"; fi
chmod +x "$tmp/solipos-agent"
if [ "$os" = linux ] && [ "$(id -u)" != 0 ]; then sudo "$tmp/solipos-agent" install; else "$tmp/solipos-agent" install; fi
rm -rf "$tmp"
`;

const INSTALL_PS1 = base => `$ErrorActionPreference = 'Stop'
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$exe = Join-Path $env:TEMP 'solipos-agent.exe'
Write-Host "Downloading SolipOS agent for windows/$arch"
Invoke-WebRequest -UseBasicParsing -Uri "${base}/agent/download/windows-$arch" -OutFile $exe
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) { & $exe install } else { Start-Process -FilePath $exe -ArgumentList 'auto' -Verb RunAs -Wait }
`;

const pub = express.Router();

pub.get('/agent/install.sh', (req, res) => res.type('text/x-shellscript').send(INSTALL_SH(origin(req))));
pub.get('/agent/install.ps1', (req, res) => res.type('text/plain').send(INSTALL_PS1(origin(req))));
pub.get('/agent/download/:target', (req, res) => {
  if (!TARGETS.includes(req.params.target)) return res.status(404).end();
  const f = path.join(DIST, binName(req.params.target));
  if (!fs.existsSync(f)) return res.status(404).type('text/plain').send('agent not built');
  res.download(f, binName(req.params.target));
});

const router = express.Router();

router.get('/nodes', (req, res) => {
  const v = latest();
  res.json([nodes.publicNode(nodes.local), ...nodes.list().map(n => ({ ...nodes.publicNode(n), latest: v, outdated: !!(v && n.version && vnum(n.version) < vnum(v)) }))]);
});

router.get('/nodes/agent', (req, res) => {
  const base = origin(req);
  res.json({
    sh: `curl -fsSL ${base}/agent/install.sh | sh`,
    ps: `irm ${base}/agent/install.ps1 | iex`,
    downloads: TARGETS.filter(t => fs.existsSync(path.join(DIST, binName(t)))).map(t => ({ target: t, url: `${base}/agent/download/${t}` })),
  });
});

router.post('/nodes/scan', wrap(async (req, res) => {
  const address = String((req.body && req.body.address) || '').trim();
  res.json(await nodes.scan({ address: address || undefined }));
}));

router.post('/nodes/pair', wrap(async (req, res) => res.json(nodes.publicNode(await nodes.pair(req.body || {})))));

router.put('/nodes/:id', wrap(async (req, res) => res.json(nodes.publicNode(await nodes.rename(req.params.id, (req.body || {}).name)))));

router.delete('/nodes/:id', wrap(async (req, res) => { await nodes.unpair(req.params.id); res.json({ ok: true }); }));

router.post('/nodes/:id/docker', wrap(async (req, res) => {
  const n = nodes.find(req.params.id);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  res.json({ job: runJob('docker ' + n.name, async j => {
    const code = await nodes.agentStream(n, 'POST', '/api/agent/docker/install', {}, s => jlog(j, s));
    await nodes.poll(n);
    if (code !== 0) throw new Error(`exit ${code}`);
  }).id });
}));

router.post('/nodes/:id/update', wrap(async (req, res) => {
  const n = nodes.find(req.params.id);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  const f = path.join(DIST, binName(targetOf(n)));
  if (!TARGETS.includes(targetOf(n)) || !fs.existsSync(f)) throw httpErr(404, 'agent not built');
  res.json({ job: runJob('update agent ' + n.name, async j => {
    const before = n.version;
    const buf = fs.readFileSync(f);
    const sum = require('crypto').createHash('sha256').update(buf).digest('hex');
    jlog(j, `${n.name}: ${before} → ${latest() || '?'} (${(buf.length / 1048576).toFixed(1)} MB)\n`);
    const r = await nodes.agentRequest(n, 'PUT', '/api/agent/update', { body: buf, headers: { 'content-type': 'application/octet-stream', 'content-length': buf.length, 'x-sha256': sum }, timeout: 120000 });
    let txt = '';
    for await (const c of r) txt += c;
    if (r.statusCode === 404) throw new Error('agent_too_old');
    if (r.statusCode >= 400) throw new Error((JSON.parse(txt || '{}').error) || 'node_error');
    jlog(j, 'restarting\n');
    for (let i = 0; i < 60; i++) {
      await new Promise(rs => setTimeout(rs, 2000));
      await nodes.poll(n);
      const p = nodes.publicNode(n);
      if (p.online && n.version !== before) { jlog(j, `agent ${n.version}\n`); return; }
    }
    throw new Error('node_offline');
  }).id });
}));

router.post('/nodes/:id/remove', wrap(async (req, res) => {
  const n = nodes.find(req.params.id);
  if (!n || n.local) throw httpErr(404, 'node_not_found');
  const r = await nodes.agentRequest(n, 'POST', '/api/agent/uninstall', { body: JSON.stringify({ purge: !!(req.body && req.body.purge) }), headers: { 'content-type': 'application/json' }, timeout: 8000 }).catch(() => null);
  const ok = r && r.statusCode < 400;
  if (r) r.resume();
  await nodes.unpair(n.id);
  res.json({ ok: true, removed: !!ok });
}));

module.exports = { pub, router };
