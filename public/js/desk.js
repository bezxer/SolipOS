'use strict';
// a terminal inside an app or compose stack: one running container opens straight away, several give a pick list
async function appTerm(name, anchor) {
  const [apps, cs] = await Promise.all([api('/api/apps').catch(() => []), api('/api/containers')]);
  const ids = new Set(((apps.find(x => x.name === name) || {}).ids) || []);
  const run = cs.filter(c => { const l = c.Labels || {}; return c.State === 'running' && (ids.has(c.Id) || l['com.docker.compose.project'] === name || l['solipos.app'] === name); });
  if (!run.length) return toast(t('term.none'), 'err');
  if (run.length === 1) return WS.open('term', Node.tag(run[0].Id));
  const at = anchor && (anchor.x != null || anchor.isConnected) ? anchor : { x: innerWidth / 2, y: innerHeight / 3 };
  menu(at, run.map(c => ({ label: ctService(c), icon: 'term', run: () => WS.open('term', Node.tag(c.Id)) })));
}
async function appFiles(name, anchor) {
  const [apps, cs] = await Promise.all([api('/api/apps').catch(() => []), api('/api/containers')]);
  const ids = new Set(((apps.find(x => x.name === name) || {}).ids) || []);
  const mine = cs.filter(c => { const l = c.Labels || {}; return ids.has(c.Id) || l['com.docker.compose.project'] === name || l['solipos.app'] === name || ctName(c) === name; });
  if (!mine.length) return toast(t('e.not_found'), 'err');
  if (mine.length === 1) return openCtFiles(mine[0].Id);
  const at = anchor && (anchor.x != null || anchor.isConnected) ? anchor : { x: innerWidth / 2, y: innerHeight / 3 };
  menu(at, mine.map(c => ({ label: ctService(c), icon: 'files', run: () => openCtFiles(c.Id) })));
}
async function appAct(name, a, anchor) {
  if (a === 'files') return appFiles(name, anchor);
  if (a === 'term') return appTerm(name, anchor);
  if (a === 'logs') return WS.open('logs', 'a:' + name);
  if (a === 'compose') return WS.open('compose', name);
  if (a === 'settings') return WS.open('ctedit', 'a:' + name);
  if (a === 'release') {
    if (!await confirmBox(t('app.release.q', { n: name }), { okText: t('app.release') })) return;
    await api(`/api/apps/${encodeURIComponent(name)}?keep=1`, { method: 'DELETE' }); toast(t('job.done')); return refreshAll();
  }
  if (a === 'update') return pickArchive(async f => {
    const fd = new FormData(); fd.append('archive', f);
    toast(t('uploading', { n: f.name }), 'inf');
    const r = await uploadXHR(`/api/apps/${encodeURIComponent(name)}/update`, fd);
    const j = await jobDialog(r.job, t('app.updating', { n: name }));
    refreshAll(); if (j.status === 'done') toast(t('app.updated', { n: name }));
  });
  if (a === 'rm') {
    const r = await confirmBox(t('app.rm.q', { n: name }), { extra: t('app.rm.files') });
    if (!r) return;
    const { job } = await api(`/api/apps/${encodeURIComponent(name)}${r.extra ? '?files=1' : ''}`, { method: 'DELETE' });
    await quietJob(job, name); return refreshAll();
  }
  if (['restart', 'stop', 'start'].includes(a)) return Pending.run('a:' + name, a, Settings.app(name).title || name, async () => quietJob((await api(`/api/apps/${encodeURIComponent(name)}/${a}`, { method: 'POST' })).job, name));
  const { job } = await api(`/api/apps/${encodeURIComponent(name)}/${a}`, { method: 'POST' });
  if (a === 'pull') { const j = await jobDialog(job, t('app.updating', { n: name })); if (j.status === 'done') toast(t('upd.done', { n: name })); return refreshAll(); }
  await quietJob(job, name); refreshAll();
}

const TILE_COLORS = ['--c-blue', '--c-green', '--c-amber', '--c-cyan', '--c-orange', '--c-rose'];
const tileColor = name => { const c = Settings.app(name).color; return TILE_COLORS.includes('--c-' + c) ? `var(--c-${c})` : 'var(--text2)'; };
function tileIco(x) {
  const c = Settings.app(x.name).icon;
  if (c) return `<img src="${esc(/^https?:/.test(c) ? c : asset(c))}" alt="" loading="lazy">`;
  const ltr = `<span class="ltr">${esc((Settings.app(x.name).title || x.name).slice(0, 1))}</span>`;
  // the web app's own icon (found by the server on its start page); the letter stays until it loads, and if it fails
  return x.port ? ltr + `<img class="fav" src="/api/appicon?node=${encodeURIComponent(Node.cur)}&port=${x.port}" alt="" loading="lazy" decoding="async">` : ltr;
}
function tween(el, to, fmt = v => Math.round(v)) {
  if (!el) return;
  const from = +el.dataset.v || 0;
  el.dataset.v = to;
  if (reduced() || Math.abs(to - from) < 0.5) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), d = 700;
  const step = now => { const k = Math.min(1, (now - t0) / d), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(from + (to - from) * e); if (k < 1 && el.dataset.v == to) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
const RING_C = 2 * Math.PI * 27;
const OPEN = { cpu: 'mon:cpu', mem: 'mon:memory', disk: 'mon:disks', gpu: 'mon:gpu', docker: 'containers' };
const openAttr = key => `role="button" tabindex="0" data-open="${OPEN[key]}"`;
const ring = (key, label, sub) => `<div class="os-t wcard gauge" data-g="${key}" ${openAttr(key)}><div class="ring"><svg viewBox="0 0 64 64"><circle class="tr" cx="32" cy="32" r="27"/><circle class="fg" cx="32" cy="32" r="27" stroke-dasharray="${RING_C}" stroke-dashoffset="${RING_C}"/></svg><b><span data-n>0</span>%</b></div><div class="lb"><span class="t2">${label}</span><span data-sub>${sub || ''}</span></div></div>`;
function setRing(root, key, pct, sub) {
  const g = $(`[data-g="${key}"]`, root); if (!g) return;
  $('.fg', g).style.strokeDashoffset = RING_C * (1 - Math.min(pct, 100) / 100);
  $('.ring', g).className = 'ring ' + meterCls(pct);
  tween($('[data-n]', g), pct);
  if (sub != null) $('[data-sub]', g).textContent = sub;
}

const Desk = {
  tiles: [], sig: '', first: true,
  mount() {
    $('#desk').innerHTML = `
      <nav class="nbar" data-nbar aria-label="${t('nd.title')}"></nav>
      <section class="wbar"><div class="os-t wcard clock" role="button" tabindex="0" data-open="mon:overview"><div class="tm" data-tm></div><div class="dt" data-dt></div></div><div class="wstats" data-stats></div></section>
      <section class="os-t desk-apps">
        <div class="sec"><span>${t('apps')}</span><span class="grow"></span><span class="sum" data-sum></span></div>
        <div class="dtiles" data-tiles></div>
      </section>`;
    const tiles = $('#desk [data-tiles]');
    tiles.onclick = e => {
      const b = e.target.closest('.dtile'); if (!b) return;
      if (b.dataset.add != null) return installDialog();
      const x = this.tiles[+b.dataset.i];
      if (e.target.closest('[data-tmore]')) return this.menuFor(x, e.target.closest('[data-tmore]'));
      if (x.port && !x.off) openPort(x.port); else WS.open('logs', this.logsArg(x));
    };
    $('#desk [data-sum]').onclick = safe(async e => {
      if (!e.target.closest('[data-updall]')) return;
      const n = this.tiles.filter(x => x.update && !x.self).length;
      if (!await confirmBox(t('upd.all.q', { n }), { okText: t('upd.all') })) return;
      const r = await api('/api/updates/all', { method: 'POST' });
      const j = await jobDialog(r.job, t('upd.all')); if (j.status === 'done') toast(t('upd.all.done')); refreshAll();
    });
    tiles.oncontextmenu = e => {
      const b = e.target.closest('.dtile[data-i]'); if (!b) return;
      e.preventDefault(); this.menuFor(this.tiles[+b.dataset.i], Ctx.at(e));
    };
    this.clock(); setInterval(() => this.clock(), 1000);
    const nbar = $('#desk [data-nbar]');
    NodeBar.bind(nbar); NodeBar.render(nbar); this.prevNode = Node.cur;
    document.addEventListener('nodes', () => {
      NodeBar.render(nbar);
      // the selected machine just went away or came back: redraw the desk now, not at the next stats tick
      const n = Node.get(Node.cur), on = !n || n.local || n.online;
      if (this.curOn !== undefined && this.curOn !== on && this.curNode === Node.cur) { this.sig = ''; this.stats().catch(() => {}); if (on) this.apps().catch(() => {}); }
      this.curOn = on; this.curNode = Node.cur;
    });
    document.addEventListener('node', () => {
      if (this.sys && this.prevNode === 'local') { LocalSys.s = this.sys; LocalSys.at = Date.now(); }
      this.prevNode = Node.cur;
      this.sys = null;
      NodeBar.render(nbar);
      const dir = Node.dir || 1;
      // the stats row is display:contents, so its cards are animated one by one
      const parts = () => [...$('#desk [data-stats]').children, $('#desk .desk-apps')];
      const out = Promise.all(parts().map(p => switchOut(p, dir)));
      this.sys = null; this.sig = ''; this.first = false; this.ep = (this.ep || 0) + 1; this.dockerErr = 0;
      const ep = this.ep;
      let done = false;
      const load = Promise.all([this.stats().catch(() => {}), this.apps().catch(() => {})]).then(() => { done = true; });
      // keep the old cards faded until the new machine answers, so the row neither collapses nor re-animates from zero
      Promise.all([out, settle(load, 2500)]).then(() => {
        if (ep !== this.ep) return;
        if (!done) {
          const st = $('#desk [data-stats]'); if (st) { st.dataset.k = ''; st.innerHTML = ''; }
          const tl = $('#desk [data-tiles]'); if (tl) tl.innerHTML = ''; const sm = $('#desk [data-sum]'); if (sm) sm.innerHTML = '';
        }
        parts().forEach((p, i) => switchIn(p, dir, i * 45));
      });
    });
    setInterval(() => { if (!document.hidden) Node.load().catch(() => {}); }, 5000);
    Promise.all([this.stats(), this.apps()]).catch(() => {});
    setInterval(() => { if (!document.hidden) this.stats().catch(() => {}); }, 3000);
    setInterval(() => { if (!document.hidden) this.apps().catch(() => {}); }, 6000);
    setTimeout(() => this.clutter(), 4000);
    setInterval(() => { if (!document.hidden) this.clutter(); }, 120000);
    document.addEventListener('node', () => setTimeout(() => this.clutter(), 1500));
    // every card on the desk opens its details: CPU/memory/disk/clock → Monitoring, GPU → its window, Docker → Containers
    const openCard = v => (v.startsWith('mon:') ? openMon(v.slice(4), Node.cur) : WS.open(v));
    $('#desk').addEventListener('click', e => {
      if (e.target.closest('[data-cl]')) return WS.open('images');
      const o = e.target.closest('#desk [data-open]'); if (o && !e.target.closest('.dk-off')) openCard(o.dataset.open);
    });
    this.favOk = new Set();
    $('#desk').addEventListener('load', e => { if (e.target.matches && e.target.matches('img.fav')) { this.favOk.add(e.target.getAttribute('src')); e.target.parentElement.classList.add('fav-on'); } }, true);
    $('#desk').addEventListener('error', e => { if (e.target.matches && e.target.matches('img.fav')) e.target.remove(); }, true);
    $('#desk').addEventListener('keydown', e => { const o = e.target.closest('#desk [data-open]'); if (o && e.target === o && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openCard(o.dataset.open); } });
  },
  ping() {
    const b = $('#dock .dock-btn[data-k="@desk"]'); if (b) { b.classList.remove('bounce'); void b.offsetWidth; b.classList.add('bounce'); }
    $('#desk').scrollTo({ top: 0, behavior: 'smooth' });
    $$('#desk > .os-t').forEach((p, i) => Anim.run(p, [{ transform: 'none' }, { transform: 'scale(.985)' }, { transform: 'none' }], { duration: 420, delay: i * 50, easing: EASE_SPRING }));
  },
  clock() {
    const d = new Date(), loc = LANG === 'en' ? 'en-GB' : LANG;
    const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
    const tm = $('#desk [data-tm]'); if (!tm) return;
    if (tm.dataset.t !== hh + mm) { tm.innerHTML = `${hh}<i>:</i>${mm}`; tm.dataset.t = hh + mm; }
    const dt = d.toLocaleDateString(loc, { weekday: 'long', day: 'numeric', month: 'long' });
    $('#desk [data-dt]').textContent = dt[0].toUpperCase() + dt.slice(1);
  },
  async clutter() {
    const s = await api('/api/cleanup/summary').catch(() => null);
    const b = $('#desk [data-cl]'); if (!b) return;
    const show = s && s.reclaim > 5 * 1024 ** 3;
    b.hidden = !show;
    if (show) b.textContent = t('cl.desk', { s: fmtB(s.reclaim) });
  },
  offline(root) {
    const n = Node.get(Node.cur) || {};
    if (root.dataset.k === 'off') return;
    root.dataset.k = 'off';
    root.innerHTML = `<div class="os-t wcard dk-off"><div class="lb"><span class="state"><span class="dot err"></span>${esc(t('dk.off', { n: n.name || '' }))}</span></div>
      <div class="sub">${n.offSince ? esc(t('dk.since', { t: fmtAgoRc(n.offSince) })) : ''}</div>
      <div class="dk-off-a"><button class="btn" data-go-local>${icon('home')}<span>${esc(t('dk.tolocal'))}</span></button><button class="btn ghost" data-go-nodes>${icon('server')}<span>${t('nd.title')}</span></button></div></div>`;
    $('[data-go-local]', root).onclick = () => Node.set('local');
    $('[data-go-nodes]', root).onclick = () => WS.open('nodes');
    const ap = $('#desk .desk-apps'); if (ap) ap.hidden = true;
  },
  async stats() {
    const ep = this.ep, cur = Node.cur;
    const root0 = $('#desk [data-stats]');
    let s;
    const gp = Settings.s.widgets.gpu !== false ? this.gpu(cur) : Promise.resolve(null);
    try { s = await api('/api/system'); }
    catch (e) {
      if (ep !== this.ep || cur !== Node.cur) return;
      if (/node_offline|node_error|node_not_found/.test(e.message) && root0) return this.offline(root0);
      throw e;
    }
    if (ep !== this.ep || cur !== Node.cur) return;
    this.sys = s;
    if (cur === 'local') { LocalSys.s = s; LocalSys.at = Date.now(); const cs = $('#desk [data-nbar] .nchip[data-node="local"] .nc-s'); if (cs) cs.textContent = `${Math.round(s.cpu || 0)}% · ${s.mem ? pct(s.mem.free, s.mem.total) : 0}%`; }
    const root = $('#desk [data-stats]'); if (!root) return;
    const ap = $('#desk .desk-apps'); if (ap && ap.hidden) ap.hidden = false;
    const gpu = await gp;
    if (ep !== this.ep || cur !== Node.cur) return;
    const W = { ...Settings.s.widgets, gpu: !!gpu }, key = ['cpu', 'mem', 'disk', 'docker', 'gpu'].filter(k => W[k]).join();
    if (root.dataset.k !== key) {
      root.dataset.k = key;
      root.innerHTML = [
        W.cpu && ring('cpu', t('cpu')), W.mem && ring('mem', t('memory')),
        W.disk && `<div class="os-t wcard" data-g="disk" ${openAttr('disk')}><div class="lb">${t('disk')}<span data-sub></span></div><div class="vl"><span data-n>0</span>%</div><div class="meter"><i></i></div></div>`,
        W.gpu && `<div class="os-t wcard gpu-c" data-g="gpu" ${openAttr('gpu')}><div class="lb">GPU<span data-sub translate="no"></span></div>
          <div class="gx"><div class="gx-r"><span>${t('gpu.load')}</span><b><span data-n>0</span>%</b></div><div class="meter"><i data-u></i></div></div>
          <div class="gx"><div class="gx-r"><span>VRAM</span><b data-vram></b></div><div class="meter"><i data-m></i></div></div></div>`,
        W.docker && `<div class="os-t wcard" data-g="docker" ${openAttr('docker')}><div class="lb">Docker<span data-sub></span></div><div class="vl"><span data-n>0</span><span class="t4"> / <span data-t>0</span></span></div><div class="sub" data-up></div><button class="dk-cl" data-cl hidden></button></div>`,
      ].filter(Boolean).join('');
      root.parentElement.style.setProperty('--n', key.split(',').filter(Boolean).length);
    }
    const gc = gpu && $('[data-g="gpu"]', root);
    if (gc) {
      const vp = gpu.memUsed / gpu.memTotal * 100, short = gpu.name.replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '');
      $('[data-sub]', gc).textContent = short + (gpu.temp >= 0 ? ` · ${Math.round(gpu.temp)} °C` : '');
      tween($('[data-n]', gc), gpu.util);
      $('[data-vram]', gc).textContent = `${(gpu.memUsed / 1024).toFixed(1)} / ${Math.round(gpu.memTotal / 1024)} GB`;
      const mu = $('[data-u]', gc), mm = $('[data-m]', gc);
      mu.parentElement.className = 'meter ' + meterCls(gpu.util); mu.style.width = gpu.util + '%';
      mm.parentElement.className = 'meter ' + meterCls(vp); mm.style.width = vp + '%';
      gc.setAttribute('aria-label', `GPU ${short}: ${t('gpu.load')} ${Math.round(gpu.util)}%, ${t('gpu.vram')} ${$('[data-vram]', gc).textContent}`);
    }
    const memU = s.mem.total - s.mem.free;
    setRing(root, 'cpu', s.cpu, `${s.cpus} ${t('cores')}`);
    setRing(root, 'mem', memU / s.mem.total * 100, t('of', { v: fmtB(s.mem.total) }));
    const dg = $('[data-g="disk"]', root);
    if (dg && s.disk) {
      const p = (s.disk.total - s.disk.free) / s.disk.total * 100;
      tween($('[data-n]', dg), p); $('.meter', dg).className = 'meter ' + meterCls(p); $('.meter i', dg).style.width = p + '%';
      $('[data-sub]', dg).textContent = t('free', { v: fmtB(s.disk.free) });
    }
    const kg = $('[data-g="docker"]', root), d = s.docker || {};
    if (kg) {
      if (d.error) { this.dockerErr = (this.dockerErr || 0) + 1; if (this.dockerErr >= 3 || d.error === 'docker_missing' || d.error === 'docker_stopped') { $('.vl', kg).innerHTML = `<span class="state"><span class="dot err"></span>${t(d.error === 'docker_stopped' ? 'nd.dstopped' : d.error === 'docker_missing' ? 'nd.nodocker' : 'unavailable')}</span>`; } }
      else {
        this.dockerErr = 0;
        if (!$('[data-n]', kg)) $('.vl', kg).innerHTML = `<span data-n>0</span><span class="t4"> / <span data-t>0</span></span>`;
        tween($('[data-n]', kg), d.running); const tt = $('[data-t]', kg); if (tt) tt.textContent = d.containers; $('[data-sub]', kg).textContent = d.images + ' ' + t('imagesN');
      }
      $('[data-up]', kg).textContent = `${t('up')} ${fmtUp(s.uptime)}`;
    }
  },
  // the busiest NVIDIA card of this machine (null when it has none); machines without one are asked again in 10 min
  async gpu(node) {
    this.noGpu = this.noGpu || {};
    if (this.noGpu[node] && Date.now() - this.noGpu[node] < 600000) return null;
    const r = await api('/api/gpu?lite=1').catch(() => null);
    if (!r || !r.nvidia || !r.gpus.length) { if (r) this.noGpu[node] = Date.now(); return null; }
    return r.gpus.reduce((a, b) => (b.memUsed / b.memTotal > a.memUsed / a.memTotal ? b : a));
  },
  async apps() {
    const ep = this.ep, cur = Node.cur;
    const [apps, cs] = await Promise.all([api('/api/apps').catch(() => []), api('/api/containers').catch(() => [])]);
    if (ep !== this.ep || cur !== Node.cur) return;
    const D = Settings.s.desk, names = new Set(apps.map(a => a.name));
    const lbl = c => c.Labels || {};
    const portsOf = list => [...new Set(list.flatMap(c => [...c.Ports.filter(p => p.PublicPort && p.Type === 'tcp').map(p => p.PublicPort), ...(c.HostPorts || [])]))].sort((a, b) => a - b);
    const dotOf = list => { const r = list.filter(c => c.State === 'running').length; return r === list.length ? 'ok' : r ? 'warn' : list.some(c => stateDot(c.State, c.Status) === 'err') ? 'err' : ''; };
    const useful = list => D.all || list.some(c => c.State === 'running' && (c.HostNet || c.Ports.some(p => p.PublicPort && p.Type === 'tcp')));
    const owned = new Set(apps.flatMap(a => a.ids || []));
    const rest = cs.filter(c => !owned.has(c.Id) && !names.has(lbl(c)['com.docker.compose.project']) && !lbl(c)['solipos.app'] && !lbl(c)['minicasa.app']);
    const stacks = new Map(), loose = [];
    for (const c of rest) {
      const p = D.group && lbl(c)['com.docker.compose.project'];
      if (p) (stacks.get(p) || stacks.set(p, []).get(p)).push(c); else loose.push(c);
    }
    this.tiles = [
      ...apps.map(a => ({ kind: 'app', name: a.name, type: a.type, adopted: !!a.adopted, on: a.running > 0, ports: a.ports, update: a.update,
        dot: a.total === 0 ? '' : a.running === a.total ? 'ok' : a.running ? 'warn' : '' })),
      ...[...stacks].filter(([, l]) => useful(l)).map(([p, l]) => l.length === 1 && !D.group ? null : ({ kind: 'stack', name: p, ids: l.map(c => c.Id), n: l.length, on: l.some(c => c.State === 'running'),
        ports: portsOf(l), dot: dotOf(l), update: l.some(c => c.Update), host: l.some(c => c.HostNet), runId: (l.find(c => c.State === 'running') || {}).Id, self: l.some(c => c.Self) })).filter(Boolean),
      ...loose.filter(c => useful([c])).map(c => ({ kind: 'ct', id: c.Id, name: c.Names[0].slice(1), on: c.State === 'running', ports: portsOf([c]),
        dot: c.State === 'running' ? 'ok' : stateDot(c.State, c.Status), update: c.Update, host: c.HostNet, self: c.Self })),
    ];
    for (const x of this.tiles) {
      x.port = mainPort(x.name, x.ports);
      x.off = !x.on;
      x.sub = x.off ? t('stopped.c') : x.port ? ':' + x.port + (x.ports.length > 1 ? ` +${x.ports.length - 1}` : '') : x.host ? t('hostnet') : t('type.' + (x.type || 'compose'));
    }
    this.draw();
  },
  draw(force) {
    const box = $('#desk [data-tiles]'); if (!box) return;
    const label = x => Settings.app(x.name).title || x.name;
    const pk = x => Pending.get(x.kind === 'app' ? 'a:' + x.name : x.kind === 'stack' ? 's:' + x.name : 'c:' + x.id, x.kind !== 'app' && 'a:' + x.name);
    const vis = this.tiles.map((x, i) => [x, i]).filter(([x]) => !Settings.app(x.name).hidden).map(([x, i]) => { const p = pk(x); return [p ? { ...x, dot: 'inf pulse', sub: Pending.label(p), pend: true } : x, i]; });
    const sig = JSON.stringify([vis.map(([x]) => [x.name, x.sub, x.dot, x.on, x.update]), Settings.s.apps, LANG]);
    if (sig === this.sig && !force) return;
    this.sig = sig;
    const enter = this.first ? 'enter' : '';
    const off = vis.filter(([x]) => x.off).length, warn = vis.filter(([x]) => x.dot === 'warn').length, upd = vis.filter(([x]) => x.update && !x.self).length;
    const si = (cls, txt) => `<span class="si"><span class="dot ${cls}"></span>${txt}</span>`;
    $('#desk [data-sum]').innerHTML = vis.length ? si('ok', t('sum.on', { n: vis.length - off })) + (off ? si('', t('sum.off', { n: off })) : '') + (warn ? si('warn', t('sum.part', { n: warn })) : '')
      + (upd ? `<button class="chip upd-all" data-updall>${icon('arrowUp')}${t('sum.upd', { n: upd })}</button>` : '') : '';
    box.innerHTML = vis.map(([x, i], n) => `<button class="dtile ${enter} ${x.off && !x.pend ? 'off' : ''}" style="--i:${n}" data-i="${i}" title="${esc(label(x))}">
        <span class="dico${x.port && this.favOk && this.favOk.has(`/api/appicon?node=${encodeURIComponent(Node.cur)}&port=${x.port}`) ? ' fav-on' : ''}" style="--c:${tileColor(x.name)}" translate="no">${tileIco(x)}<span class="dot ${x.dot}"></span>${x.update && !x.self ? `<span class="upd" title="${t('upd.avail')}">${icon('arrowUp')}</span>` : ''}${x.kind === 'stack' && x.n > 1 ? `<span class="cnt">${x.n}</span>` : ''}</span>
        <span class="nm" translate="no">${esc(label(x))}</span><span class="sub">${esc(x.sub)}</span>
        <span class="btn ghost ib more-t" data-tmore role="button" aria-label="${t('more')}">${icon('dots')}</span></button>`).join('')
      + `<button class="dtile add ${enter}" style="--i:${vis.length}" data-add><span class="dico">${icon('plus', 'lg')}</span><span class="nm">${t('install')}</span></button>`;
    this.first = false;
  },
  logsArg(x) { return x.kind === 'ct' ? 'c:' + x.id : x.kind === 'stack' ? 's:' + x.name : 'a:' + x.name; },
  menuFor(x, anchor) {
    const items = [], name = Settings.app(x.name).title || x.name;
    if (x.port) items.push({ label: `${t('open')} :${x.port}`, icon: 'ext', run: () => openPort(x.port) });
    if (x.ports.length > 1) items.push({ label: t('ports.all', { n: x.ports.length }), icon: 'plug', run: () => portsDialog(name, x.ports) });
    items.push({ label: t('logs'), icon: 'logs', run: () => WS.open('logs', this.logsArg(x)) });
    if (x.kind === 'app') {
      const go = a => safe(() => appAct(x.name, a));
      if (x.on) items.push({ label: t('terminal'), icon: 'term', run: () => safe(appTerm)(x.name, anchor) });
      items.push({ label: t('files'), icon: 'files', run: () => safe(appFiles)(x.name, anchor) });
      items.push({ label: t('ed.menu'), icon: 'settings', run: go('settings') });
      if (x.type === 'compose') items.push({ label: t('app.compose'), icon: 'code', run: go('compose') });
      items.push('-', { label: t(x.update ? 'upd.now' : 'upd.pull'), icon: 'arrowUp', run: go('pull') });
      if (x.type !== 'container') items.push({ label: t('app.update'), icon: 'upload', run: go('update') });
      if (x.type !== 'container' && Node.list.length > 1) items.push({ label: t('mv.menu'), icon: 'server', run: () => safe(moveDialog)(x.name) });
      items.push('-', { label: t('restart'), icon: 'restart', run: go('restart') }, { label: t(x.on ? 'stop' : 'start'), icon: x.on ? 'stop' : 'play', run: go(x.on ? 'stop' : 'start') }, '-');
      if (x.adopted) items.push({ label: t('app.release'), icon: 'logout', run: go('release') });
      items.push({ label: t('delete'), icon: 'trash', run: go('rm') });
    } else {
      const base = x.kind === 'stack' ? `/api/stacks/${encodeURIComponent(x.name)}` : `/api/containers/${x.id}`;
      const pk = x.kind === 'stack' ? 's:' + x.name : 'c:' + x.id;
      const job = (a, title) => safe(async () => {
        if (a !== 'update') return Pending.run(pk, a, name, async () => { const r = await api(`${base}/${a}`, { method: 'POST' }); return r.job ? quietJob(r.job, name) : r; }); const r = await api(`${base}/${a}`, { method: 'POST' }); if (r.job) { const j = a === 'update' ? await jobDialog(r.job, title) : await quietJob(r.job, name); if (j.status === 'done' && a === 'update') toast(t('upd.done', { n: name })); } refreshAll(); });
      const tid = x.kind === 'stack' ? x.runId : x.id;
      if (x.kind === 'stack') items.push({ label: t('files'), icon: 'files', run: () => safe(appFiles)(x.name, anchor) });
      else if (x.id) items.push({ label: t('files'), icon: 'files', run: () => openCtFiles(x.id) });
      if (x.on && tid) items.push({ label: t('terminal'), icon: 'term', run: () => (x.kind === 'stack' && x.n > 1 ? safe(appTerm)(x.name, anchor) : WS.open('term', Node.tag(tid))) });
      if (!x.self) items.push({ label: t('ed.menu'), icon: 'settings', run: () => WS.open('ctedit', x.kind === 'stack' ? 's:' + x.name : 'n:' + x.name) }, { label: t('ed.adopt'), icon: 'link', run: safe(() => adoptOne(x.kind === 'stack' ? 'stack' : 'container', x.kind === 'stack' ? x.name : x.id, x.kind === 'stack' ? undefined : x.name)) });
      if (!x.self) items.push('-', { label: t(x.update ? 'upd.now' : 'upd.pull'), icon: 'arrowUp', run: job('update', t('app.updating', { n: name })) });
      items.push('-', { label: t('restart'), icon: 'restart', run: job('restart') }, { label: t(x.on ? 'stop' : 'start'), icon: x.on ? 'stop' : 'play', run: job(x.on ? 'stop' : 'start') });
    }
    items.push('-', { label: t('s.customize'), icon: 'image', run: () => customizeTile(x) });
    menu(anchor, items);
  },
};
