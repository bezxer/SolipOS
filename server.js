'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const { PORT, FILES_ROOT, ROOT } = require('./src/config');
const auth = require('./src/auth');
const terminal = require('./src/terminal');
const nodes = require('./src/nodes');
const cluster = require('./src/cluster');
const monitor = require('./src/monitor');

const vendor = p => express.static(path.join(ROOT, 'node_modules', p), { maxAge: '30d' });

process.on('unhandledRejection', e => console.error('[solipos]', e && e.message ? e.message : e));

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '20mb' }));
// the same /api URL answers for different machines (X-Node), so never let the browser reuse a response
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('X-Node'); next(); });
// no-cache = the browser always asks whether a file changed (cheap 304), so an update is picked up without Ctrl+F5
app.use(express.static(path.join(ROOT, 'public'), { setHeaders: res => res.set('Cache-Control', 'no-cache') }));
app.use('/vendor/xterm', vendor('@xterm/xterm'));
app.use('/vendor/xterm-fit', vendor('@xterm/addon-fit'));
app.use('/vendor/font', vendor('@fontsource/geologica/files'));

app.use(cluster.pub);
app.use(monitor.pub);
app.use('/api', auth.open);
app.use('/api', auth.guard);
app.use('/api', auth.account);
app.use('/api', cluster.router);
app.use('/api', monitor.router);
app.use('/api', nodes.middleware);
app.use(['/api/system', '/api/files'], nodes.remoteOnly);
for (const m of ['settings', 'system', 'editor', 'ctfs', 'containers', 'files', 'apps', 'move', 'remote', 'jobs', 'storage', 'backup', 'recover', 'vpn', 'cleanup', 'gpu', 'appicon']) app.use('/api', require('./src/' + m).router);

const server = http.createServer(app);
server.requestTimeout = 0;
terminal.attach(server);
server.listen(PORT, () => console.log(`[solipos] http://0.0.0.0:${PORT}  files: ${FILES_ROOT}`));
