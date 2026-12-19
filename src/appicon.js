'use strict';
// App icons for the desk: the web app's own icon, found the way a browser does — <link rel="apple-touch-icon"|"icon">
// in its start page, then /favicon.ico. Fetched by the server (the page itself cannot read another origin), cached.
const http = require('http');
const https = require('https');
const express = require('express');
const { wrap } = require('./util');
const nodes = require('./nodes');

const cache = new Map(); // `${node}:${port}` → { at, type, buf } (buf null = no icon)
const OK_TTL = 24 * 3600e3, MISS_TTL = 30 * 60e3, MAX = 512 * 1024;

function get(url, { accept = '*/*', max = MAX } = {}) {
  return new Promise(resolve => {
    let u;
    try { u = new URL(url); } catch { return resolve(null); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { timeout: 3500, rejectUnauthorized: false, headers: { accept, 'user-agent': 'SolipOS' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(new URL(res.headers.location, u).href, { accept, max }));
      }
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      const parts = []; let n = 0;
      res.on('data', d => { n += d.length; if (n > max) { req.destroy(); resolve(null); } else parts.push(d); });
      res.on('end', () => resolve({ url: u.href, type: String(res.headers['content-type'] || ''), buf: Buffer.concat(parts) }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

// candidates from the page: bigger and touch icons first, they look good at 56 px
function iconLinks(html, base) {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = (/\brel\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '';
    const href = (/\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag) || [])[1];
    if (!href || !/icon/i.test(rel) || /mask-icon/i.test(rel)) continue;
    const size = Math.max(0, ...((/\bsizes\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '').split(/\s+/).map(s => parseInt(s, 10) || 0));
    const score = (/apple-touch/i.test(rel) ? 400 : 0) + (/\.svg(\?|$)/i.test(href) ? 300 : 0) + Math.min(size, 256);
    try { out.push({ url: new URL(href.replace(/&amp;/g, '&'), base).href, score }); } catch {}
  }
  return out.sort((a, b) => b.score - a.score).map(x => x.url);
}

const isImage = r => r && r.buf.length > 32 && (/^image\//i.test(r.type) || /\.(ico|png|svg|webp)(\?|$)/i.test(r.url)) && !/<(!doctype html|html|head|body)\b/i.test(r.buf.slice(0, 512).toString('latin1'));

async function find(host, port) {
  for (const proto of ['http', 'https']) {
    const base = `${proto}://${host}:${port}/`;
    const page = await get(base, { accept: 'text/html', max: 1024 * 1024 });
    if (!page) continue;
    const html = /html/i.test(page.type) ? page.buf.toString('utf8') : '';
    for (const url of [...iconLinks(html, page.url), new URL('/favicon.ico', page.url).href, new URL('/favicon.png', page.url).href]) {
      const r = await get(url, { accept: 'image/*' });
      if (isImage(r)) {
        let type = r.type.split(';')[0];
        if (!/^image\//.test(type)) type = /\.svg/i.test(url) ? 'image/svg+xml' : /\.png/i.test(url) ? 'image/png' : 'image/x-icon';
        return { type, buf: r.buf };
      }
    }
    return null; // the server answered: no icon there; do not try the other protocol
  }
  return null;
}

const router = express.Router();
router.get('/appicon', wrap(async (req, res) => {
  const port = +req.query.port;
  if (!(port > 0 && port < 65536)) return res.status(400).end();
  const n = nodes.current();
  const host = n.id === 'local' || !n.host ? '127.0.0.1' : n.host;
  const key = `${n.id}:${port}`;
  let c = cache.get(key);
  if (!c || Date.now() - c.at > (c.buf ? OK_TTL : MISS_TTL)) {
    const r = await find(host, port);
    c = { at: Date.now(), type: r && r.type, buf: r && r.buf };
    cache.set(key, c);
  }
  if (!c.buf) return res.status(404).end();
  // an SVG from someone else's app must not run scripts in our origin
  res.set({ 'content-type': c.type, 'cache-control': 'private, max-age=3600', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' });
  res.end(c.buf);
}));

module.exports = { router };
