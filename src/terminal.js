'use strict';
const { WebSocketServer, WebSocket } = require('ws');
const { USE_NSENTER } = require('./config');
const nodes = require('./nodes');
const { docker } = nodes;
const { authed } = require('./auth');

let pty = null;
try { pty = require('node-pty'); } catch { console.warn('[solipos] node-pty unavailable, host terminal disabled'); }

// Without a UTF-8 locale bash/readline treats every Cyrillic letter as several characters: input shows as garbage and
// Backspace eats the prompt. Use the host's configured locale if it exists, otherwise C.UTF-8.
const LOCALE = `unset LC_ALL; for f in /etc/default/locale /etc/locale.conf; do [ -r "$f" ] && . "$f"; done; ` +
  `case "$LANG" in *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) l=$(printf %s "$LANG" | sed 's/[Uu][Tt][Ff]-*8/utf8/'); locale -a 2>/dev/null | grep -qix "$l" || LANG=C.UTF-8 ;; *) LANG=C.UTF-8 ;; esac; ` +
  `locale -a 2>/dev/null | grep -qix 'c.utf8' || { [ "$LANG" = C.UTF-8 ] && locale -a 2>/dev/null | grep -qix 'en_us.utf8' && LANG=en_US.UTF-8; }; export LANG; `;
const SHELL = LOCALE + 'cd ~ 2>/dev/null || cd /; command -v bash >/dev/null 2>&1 && exec bash -l || exec sh -l';
const EXEC_SHELL = '[ -n "$LANG" ] || export LANG=C.UTF-8; command -v bash >/dev/null 2>&1 && exec bash || exec sh';

function onMessages(ws, onInput, onResize) {
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'i' && typeof m.d === 'string') onInput(m.d);
    else if (m.t === 'r') onResize(m.c | 0, m.r | 0);
  });
}

function hostTerminal(ws, cols, rows) {
  if (!pty) throw new Error('node-pty unavailable');
  const [file, args] = USE_NSENTER
    ? ['nsenter', ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', '/bin/sh', '-c', SHELL]]
    : ['/bin/sh', ['-c', SHELL]];
  const p = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: '/', env: { ...process.env, TERM: 'xterm-256color' } });
  p.onData(d => ws.readyState === 1 && ws.send(d));
  p.onExit(() => ws.close());
  onMessages(ws, d => p.write(d), (c, r) => c > 0 && r > 0 && p.resize(c, r));
  ws.on('close', () => { try { p.kill(); } catch {} });
}

// Not every image has /bin/sh: distroless "debug" images keep it in /busybox, scratch images have none. Try the shells in
// turn; a missing binary fails at once with "exec failed … no such file", so the first output decides. With none, the
// browser gets a marker and shows a plain message instead of the raw OCI error.
const SHELLS = ['/bin/sh', '/busybox/sh', '/bin/bash'];
const NO_BIN = /exec failed|no such file or directory|executable file not found/i;

async function tryShell(ctr, sh, cols, rows) {
  const exec = await ctr.exec({ Cmd: [sh, '-c', EXEC_SHELL], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm-256color'] });
  const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
  const resize = (c, r) => c > 0 && r > 0 && exec.resize({ h: r, w: c }).catch(() => {});
  resize(cols, rows);
  const first = [];
  const ended = await new Promise(res => {
    const t = setTimeout(() => res(false), 600);
    const onData = d => { first.push(d); if (!NO_BIN.test(Buffer.concat(first).toString())) { clearTimeout(t); stream.off('data', onData); res(false); } };
    stream.on('data', onData);
    stream.once('end', () => { clearTimeout(t); res(true); });
  });
  stream.pause(); stream.removeAllListeners('data');
  if (NO_BIN.test(Buffer.concat(first).toString())) { stream.destroy(); return null; }
  return { stream, resize, first, ended };
}

async function containerExec(ws, id, cols, rows) {
  const ctr = docker.getContainer(id);
  let s = null;
  for (const sh of SHELLS) { s = await tryShell(ctr, sh, cols, rows); if (s) break; }
  if (!s) { ws.send('\x00noshell'); return ws.close(); }
  for (const d of s.first) ws.send(d);
  if (s.ended) return ws.close();
  s.stream.on('data', d => ws.readyState === 1 && ws.send(d));
  s.stream.on('end', () => ws.close());
  s.stream.resume();
  onMessages(ws, d => s.stream.write(d), s.resize);
  ws.on('close', () => s.stream.end());
}

function remoteTerminal(ws, node, cols, rows) {
  const up = new WebSocket(`wss://${node.host}:${node.port}/ws/terminal?cols=${cols}&rows=${rows}`, {
    headers: { authorization: `Bearer ${node.token}` }, ca: node.cert, checkServerIdentity: () => undefined, servername: 'solipos-agent',
  });
  const pending = [];
  up.on('open', () => { while (pending.length) up.send(pending.shift()); });
  up.on('message', (d, bin) => ws.readyState === 1 && ws.send(bin ? d : d.toString()));
  up.on('close', () => ws.close());
  up.on('error', () => { if (ws.readyState === 1) ws.send('\r\n\x1b[31mnode offline\x1b[0m\r\n'); ws.close(); });
  ws.on('message', d => (up.readyState === 1 ? up.send(d.toString()) : pending.push(d.toString())));
  ws.on('close', () => up.close());
}

async function handle(ws, req) {
  const url = new URL(req.url, 'http://x');
  const cols = +url.searchParams.get('cols') || 80;
  const rows = +url.searchParams.get('rows') || 24;
  const node = nodes.find(url.searchParams.get('node') || 'local');
  if (!node) { ws.close(1008, 'node_not_found'); return; }
  return nodes.runIn(node, () => route(ws, url, node, cols, rows));
}

async function route(ws, url, node, cols, rows) {
  try {
    if (url.pathname === '/ws/terminal') return nodes.isLocal(node) ? hostTerminal(ws, cols, rows) : remoteTerminal(ws, node, cols, rows);
    const m = url.pathname.match(/^\/ws\/exec\/([\w.-]+)$/);
    if (m) return await containerExec(ws, m[1], cols, rows);
    ws.close(1008, 'unknown endpoint');
  } catch (e) {
    ws.send(`\r\n\x1b[31m${(e.json && e.json.message) || e.message}\x1b[0m\r\n`);
    ws.close();
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function attach(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const deny = code => { socket.write(`HTTP/1.1 ${code}\r\n\r\n`); socket.destroy(); };
    if (!authed(req)) return deny('401 Unauthorized');
    if (!sameOrigin(req)) return deny('403 Forbidden');
    wss.handleUpgrade(req, socket, head, ws => handle(ws, req));
  });
}

module.exports = { attach };
