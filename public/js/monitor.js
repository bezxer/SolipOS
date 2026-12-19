'use strict';
const MON_RANGES = [['5m', 300], ['15m', 900], ['1h', 3600], ['6h', 21600], ['24h', 86400], ['7d', 604800], ['30d', 2592000], ['1y', 31536000]];
const MON_SECS = [['overview', 'gauge'], ['system', 'activity'], ['cpu', 'cpu'], ['memory', 'memory'], ['disks', 'disk'], ['diskhealth', 'heart'], ['network', 'net'], ['sensors', 'thermo'], ['gpu', 'gpu'], ['apps', 'apps'], ['containers', 'containers'], ['services', 'list'], ['processes', 'procs'], ['power', 'speed']];
const MON_SVC = [['alerts', 'bell'], ['anomalies', 'zap'], ['settings', 'settings'], ['help', 'info']];
const MON_GLOBAL = ['fleet', 'alerts', 'settings', 'help'];
const MON_TABLES = { processes: ['processes'], containers: ['containers'], services: ['services'], diskhealth: ['smart', 'arrays'], disks: ['fs'] };
const LIVE_MAX = 900;
const MON_GENERIC = new Set(['cpu', 'mem', 'ram', 'util', 'load', 'pressure', 'kernel', 'processes', 'swap', 'freq', 'tcp', 'rapl']);

const panelName = (p = '') => { const [k, n] = p.split('|'); return t('mo.p.' + k, { n }); };
const panelSpec = g => {
  const s = g.panelSpec || '';
  if (g.panel === 'cpu' && s.includes('|')) { const [th, model] = s.split('|'); return [model, th && t('mo.threads', { n: th })].filter(Boolean).join(' · '); }
  if (g.panel === 'memory' && s) return `${s} GB`;
  return s;
};
const gLabel = g => t('mo.g.' + g.label);
const alertText = (al, lv, alarm) => { const k = 'mo.al.' + al.split(':')[0]; return I18N.uk[k] ? t(k) : lvWord(lv, alarm); };
const gVal = g => g.pct ?? g.value;
const lvClass = (lv, alarm) => (!lv ? '' : alarm === false ? 'lv-w' + lv : 'lv' + lv);
const lvWord = (lv, alarm) => t((alarm === false && lv ? 'mo.lw.' : 'mo.lv.') + lv);
const chartTitle = c => t('mo.c.' + c.title);
const thUnit = g => (g.pct != null ? '%' : g.unit);
const shortNum = v => (Math.abs(v) >= 1000 ? (v / 1000).toLocaleString(LANG === 'en' ? 'en-US' : LANG, { maximumFractionDigits: 1 }) + 'k' : String(+(+v).toFixed(2)));
const relTime = ms => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h`; };

// open Monitoring on a given page and machine (from the desk cards, the GPU window, alerts…)
function openMon(sec, node) {
  node = node || Node.cur || 'local';
  store.set('mon', { ...store.get('mon', {}), node, sec });
  const w = WS.wins.find(x => x.type === 'monitor');
  if (w && w.mon) { WS.open('monitor'); if (w.mon.node !== node) w.mon.node = node; w.mon.go(sec); return; }
  WS.open('monitor');
}

class Mon {
  constructor(w) {
    this.w = w;
    const st = store.get('mon', {});
    this.node = Node.list.some(n => n.id === st.node) ? st.node : Node.cur || 'local';
    this.sec = st.sec || 'overview';
    this.range = MON_RANGES.some(r => r[1] === st.range) ? st.range : 900;
    this.custom = null; this.live = true;
    this.snap = null; this.fleet = []; this.expanded = new Set(); this.ths = {}; this.charts = []; this.sparks = []; this.page = null; this.alertsN = 0;
    w.body.innerHTML = `<div class="mo">
      <nav class="mo-nav" aria-label="${t('mo.title')}">
        <button class="mo-ni" data-s="fleet">${icon('layers')}<span>${t('mo.s.fleet')}</span></button>
        <button class="mo-node" data-pick><span class="dot"></span><span class="nm" translate="no"></span>${icon('chevron')}</button>
        <div class="mo-secs" data-secs></div>
        <div class="mo-sep"></div>
        ${MON_SVC.map(([k, ic]) => `<button class="mo-ni" data-s="${k}">${icon(ic)}<span>${t('mo.s.' + k)}</span><b class="mo-badge" hidden></b></button>`).join('')}
      </nav>
      <div class="mo-main">
        <div class="mo-bar"><div class="mo-h"><b data-h></b><span class="t3" data-sub translate="no"></span></div><span class="grow"></span><span class="mo-links" data-links></span>
          <button class="btn" data-range>${icon('clock')}<span></span></button>
          <button class="btn" data-live><span class="dot"></span><span></span></button></div>
        <div class="mo-page" data-page tabindex="0" aria-label="${t('mo.title')}"></div>
      </div></div>`;
    this.el = $('.mo', w.body); this.pg = $('[data-page]', this.el);
    $('.mo-nav', this.el).onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.pick != null) return this.pickNode(b);
      if (b.dataset.s) this.go(b.dataset.s);
    };
    $('[data-range]', this.el).onclick = e => menu(e.currentTarget, [...MON_RANGES.map(([k, s]) => ({ label: t('mo.r.' + k), on: !this.custom && s === this.range, run: () => { this.range = s; this.custom = null; this.live = true; this.save(); this.reload(); } })), ...(this.custom ? ['-', { label: t('mo.reset'), run: () => this.zoom(null) }] : [])]);
    // right-click on a chart or a metric row: the time range, live mode and zoom reset
    this.pg.addEventListener('contextmenu', e => {
      if (!e.target.closest('canvas,.mo-rows,.mo-panel,.mo-grid') || e.target.closest('.mo-tile,input,select,textarea,a')) return;
      e.preventDefault();
      menu(Ctx.at(e), [...MON_RANGES.map(([k, s]) => ({ label: t('mo.r.' + k), on: !this.custom && s === this.range, run: () => { this.range = s; this.custom = null; this.live = true; this.save(); this.reload(); } })),
        '-', { label: t('mo.live'), on: this.live, icon: this.live ? 'stop' : 'play', run: () => $('[data-live]', this.el).click() },
        ...(this.custom ? [{ label: t('mo.reset'), icon: 'refresh', run: () => this.zoom(null) }] : [])]);
    });
    $('[data-live]', this.el).onclick = () => { this.live = !this.live; if (this.live) { this.custom = null; this.reload(); } this.bar(); };
    this.io = new IntersectionObserver(es => es.forEach(e => { e.target._vis = e.isIntersecting; if (e.isIntersecting && e.target._draw) e.target._draw(); }), { root: this.pg });
    this.ro = new ResizeObserver(() => this.redraw(true));
    this.ro.observe(this.pg);
    w.onClose(() => { this.close(); this.io.disconnect(); this.ro.disconnect(); if (this.gpv) this.gpv.destroy(); });
    w.poll(() => this.badge(), 5000);
    this.badge();
    this.loadTh().then(() => this.go(this.sec));
  }
  save() { store.set('mon', { node: this.node, sec: this.sec, range: this.range }); }
  async loadTh() { try { for (const x of await api('/api/mon/thresholds')) this.ths[x.key] = x; } catch {} }
  th(k) { return this.ths[k]; }
  async badge() {
    try {
      const a = await api('/api/mon/alerts');
      this.alertsN = a.active.length;
      const b = $('[data-s="alerts"] .mo-badge', this.el);
      b.hidden = !this.alertsN; b.textContent = this.alertsN; b.classList.toggle('crit', a.active.some(x => x.lv === 2));
    } catch {}
  }
  window() {
    if (this.custom) return this.custom;
    const end = this.live && this.snap && this.snap.t ? Math.max(this.snap.t, this.lastT || 0) : Date.now();
    return [end - this.range * 1000, end];
  }
  // what the charts show: in live mode the window keeps sliding between the 1 s ticks, one step behind the newest
  // sample, so each new point glides in from the right edge instead of the whole chart jumping a step every second
  view() {
    const w = this.window();
    if (!this.live || this.custom || this.range > LIVE_MAX || !this.arrT || reduced()) return w;
    const dt = this.tickDt || 1000, el = Math.min(performance.now() - this.arrT, dt * 1.5);
    return [w[0] - dt + el, w[1] - dt + el];
  }
  animate() {
    if (this._anim) return;
    let last = 0;
    const loop = now => {
      if (!this.pg || !this.pg.isConnected || !this.live || this.custom || this.range > LIVE_MAX || document.hidden || this.w.min || reduced()) { this._anim = 0; return; }
      this._anim = requestAnimationFrame(loop);
      // as often as it moves a visible amount: ~30 fps on a 1-minute window, a few frames a second on 15 minutes
      const pxps = (this.pg.clientWidth || 600) / this.range, every = Math.min(500, Math.max(33, 1000 / (pxps * 2)));
      if (now - last < every) return;
      last = now; this.paintNow();
    };
    this._anim = requestAnimationFrame(loop);
  }
  nodeInfo(id = this.node) { return this.fleet.find(n => n.id === id) || Node.get(id) || { id, name: id }; }
  pickNode(b) {
    const list = this.fleet.length ? this.fleet : Node.list.map(n => ({ id: n.id, name: n.name || location.hostname, status: n.online ? 'online' : 'offline' }));
    menu(b, list.map(n => ({ iconHtml: `<span class="dot ${n.status === 'online' ? 'ok' : n.status === 'connecting' ? '' : 'err'}"></span>`, label: n.name, on: n.id === this.node, run: () => this.setNode(n.id) })));
  }
  setNode(id) {
    this.node = id; this.save();
    if (MON_GLOBAL.includes(this.sec)) this.go('overview');
    else this.go(this.sec);
  }
  close() {
    if (this.es) { this.es.close(); this.es = null; }
    clearInterval(this.refetchT); clearInterval(this.pageT);
    this.io.disconnect();
    this.charts = []; this.sparks = [];
    if (this.page && this.page.close) this.page.close();
    if (this.gpv) { this.gpv.destroy(); this.gpv = null; }
    this.page = null;
  }
  // from a monitoring page to the place where something can be done about it
  links(sec) {
    const L = { containers: ['containers', 'containers', 'containers'], apps: ['apps', 'apps', 'apps'], disks: ['images', 'trash', 'cl.title'], processes: ['term', 'term', 'terminal'] };
    const box = $('[data-links]', this.el), l = sec && L[sec], n = Node.get(this.node) || {};
    const on = this.node === 'local' || n.online;
    box.innerHTML = l && on ? `<button class="btn" data-link="${l[0]}">${icon(l[1])}<span>${t(l[2])}</span></button>` : '';
    const b = $('[data-link]', box); if (!b) return;
    b.onclick = () => {
      if (Node.cur !== this.node) Node.set(this.node);
      const k = b.dataset.link;
      if (k === 'term') WS.open('term', Node.tag('host'));
      else if (k === 'images') { WS.open('images'); }
      else WS.open(k);
    };
  }
  async go(sec) {
    const gen = this.gen = (this.gen || 0) + 1;
    this.close();
    this.sec = sec; this.save();
    $$('.mo-ni,.mo-sec', this.el).forEach(b => b.classList.toggle('on', b.dataset.s === sec));
    this.pg.scrollTop = 0;
    const nodeSec = !MON_GLOBAL.includes(sec);
    this.el.classList.toggle('no-range', !nodeSec || ['anomalies', 'processes', 'services', 'power'].includes(sec));
    this.fleet = await api('/api/mon/fleet').catch(() => this.fleet);
    if (gen !== this.gen) return;
    this.head();
    this.links(nodeSec ? sec : null);
    if (!nodeSec) { this.drawSecs(); return this.svcPage(sec); }
    this.pg.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span><span>${t('mo.waiting')}</span></div>`;
    let snap;
    try { snap = await api(`/api/mon/snapshot?node=${encodeURIComponent(this.node)}`); } catch (e) { if (gen === this.gen) this.pg.innerHTML = `<div class="mo-wait">${esc(errText(e))}</div>`; return; }
    if (gen !== this.gen) return;
    this.snap = snap;
    this.drawSecs();
    if (this.snap.status !== 'online' && !this.snap.t) return this.stateMsg();
    if (!['overview', 'anomalies', 'power'].includes(sec) && !this.snap.sections.includes(sec)) return this.go('overview');
    this.stream();
    this.render();
  }
  head() {
    if (this.node !== 'local' && Node.list.length && !Node.list.some(x => x.id === this.node)) { this.setNode('local'); return; }
    const n = this.nodeInfo();
    const pick = $('[data-pick]', this.el);
    $('.nm', pick).textContent = n.name || location.hostname;
    $('.dot', pick).className = 'dot ' + (n.status === 'online' ? 'ok' : n.status === 'connecting' ? '' : 'err');
    const nodeSec = !MON_GLOBAL.includes(this.sec);
    $('[data-h]', this.el).textContent = t('mo.s.' + this.sec);
    const h = n.host || {};
    $('[data-sub]', this.el).textContent = nodeSec ? [n.name, h.platform && `${h.platform} ${h.platformVersion || ''}`.trim(), h.bootTime && `${t('mo.uptime')} ${relTime(h.bootTime * 1000)}`].filter(Boolean).join(' · ') : '';
    this.bar();
  }
  bar() {
    const r = $('[data-range] span', this.el);
    r.textContent = this.custom ? t('mo.r.custom') : t('mo.r.' + MON_RANGES.find(x => x[1] === this.range)[0]);
    const l = $('[data-live]', this.el);
    $('.dot', l).className = 'dot ' + (this.live ? 'ok' : '');
    $('span:last-child', l).textContent = t(this.live ? 'mo.live' : 'mo.pause');
    l.classList.toggle('on', this.live);
  }
  drawSecs() {
    const secs = this.snap && this.snap.id === this.node ? this.snap.sections : [];
    const bad = {};
    if (this.snap) for (const g of this.snap.gauges) if (g.lv && (g.alarm || g.alert)) bad[g.section] = Math.max(bad[g.section] || 0, g.lv);
    $('[data-secs]', this.el).innerHTML = MON_SECS.filter(([k]) => k === 'overview' || k === 'power' || secs.includes(k)).map(([k, ic]) =>
      `<button class="mo-ni mo-sec ${k === this.sec ? 'on' : ''}" data-s="${k}">${icon(ic)}<span>${t('mo.s.' + k)}</span>${bad[k] ? `<span class="dot ${bad[k] === 2 ? 'err' : 'warn'}"></span>` : ''}</button>`).join('');
    $$('.mo-ni', this.el).forEach(b => b.classList.toggle('on', b.dataset.s === this.sec));
    const on = $('.mo-ni.on', this.el), nav = $('.mo-nav', this.el);
    if (on && nav.scrollWidth > nav.clientWidth) nav.scrollTo({ left: on.offsetLeft - nav.clientWidth / 2 + on.offsetWidth / 2, behavior: 'auto' });
  }
  stateMsg() {
    const s = this.snap.status;
    this.pg.innerHTML = `<div class="mo-wait"><span class="dot ${s === 'connecting' ? 'inf pulse' : 'err'}"></span><span>${t(s === 'old' ? 'mo.old' : s === 'unavailable' ? 'mo.nocollector' : s === 'connecting' ? 'mo.waiting' : 'nd.offline')}</span></div>`;
    if (s === 'connecting') this.pageT = setInterval(() => { if (this.snap.status === 'connecting') api(`/api/mon/snapshot?node=${encodeURIComponent(this.node)}`).then(x => { if (x.t) this.go(this.sec); }).catch(() => {}); }, 2000);
  }
  stream() {
    const tb = (MON_TABLES[this.sec] || []).join(',');
    const es = this.es = new EventSource(`/api/mon/stream?node=${encodeURIComponent(this.node)}${tb ? '&tables=' + tb : ''}`);
    es.addEventListener('tick', e => { if (this.es === es) this.tick(JSON.parse(e.data)); });
    es.addEventListener('status', e => { const d = JSON.parse(e.data); if (this.snap) this.snap.status = d.status; this.head(); });
  }
  tick(d) {
    const s = this.snap;
    if (this.lastT && d.t > this.lastT) this.tickDt = Math.min(5000, Math.max(500, d.t - this.lastT));
    s.values = d.values; s.t = d.t; this.lastT = d.t; this.arrT = performance.now();
    const old = new Map(s.gauges.map(g => [g.id, g]));
    s.gauges = d.gauges;
    Object.assign(s.tables, d.tables);
    let defs = false;
    if (d.charts && d.defs !== s.defs) {
      const prev = new Map(s.charts.map(c => [c.id, JSON.stringify(c)]));
      const changed = d.charts.filter(c => prev.get(c.id) !== JSON.stringify(c)).map(c => c.section);
      for (const id of prev.keys()) if (!d.charts.some(c => c.id === id)) changed.push((s.charts.find(c => c.id === id) || {}).section);
      const secsBefore = new Set(s.charts.map(c => c.section)), secsAfter = new Set(d.charts.map(c => c.section));
      defs = changed.includes(this.sec) || secsBefore.size !== secsAfter.size || [...secsAfter].some(x => !secsBefore.has(x));
    }
    if (d.charts) { s.charts = d.charts; s.defs = d.defs; }
    const now = new Set(s.gauges.map(g => g.id));
    const gdiff = [...s.gauges.filter(g => !old.has(g.id)), ...[...old.values()].filter(g => !now.has(g.id))];
    const gset = gdiff.length > 0;
    if (defs || gdiff.some(g => g.section === this.sec || this.sec === 'overview')) { this.drawSecs(); if (!['processes', 'power'].includes(this.sec)) return this.render(true); }
    if (gset) this.drawSecs();
    if (document.hidden || this.w.min) return;
    if (this.page && this.page.tick) this.page.tick(d);
    if (!this.live || this.custom) return;
    if (this.range <= LIVE_MAX) {
      const vals = { ...d.values };
      for (const g of d.gauges) vals['g:' + g.id] = gVal(g);
      const from = d.t - this.range * 1000;
      for (const c of this.charts) c.s.push(d.t, vals, from);
      for (const sp of this.sparks) sp.s.push(d.t, vals, from);
    }
    this.updGauges();
    this.redraw(true);
    this.animate();
  }
  redraw(full) {
    if (full) this._full = true;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.paintNow(); });
  }
  paintNow() {
    const full = this._full; this._full = false;
    for (const c of this.charts) if (c.el._vis) { c.draw(this.crossT); if (full) c.legend(this.crossT); }
    for (const sp of this.sparks) if (sp.cv._vis) Spark.draw(sp.cv, sp.s, sp.key, sp.g, this.view());
    if (full && this.tiles) this.tiles();
  }
  cross(tt, from) { this.crossT = tt; for (const c of this.charts) if (c.el._vis) c.cross(tt, c === from); }
  zoom(a, b) {
    if (a == null) { this.custom = null; this.live = true; } else { this.custom = [a, b]; this.live = false; }
    this.bar(); this.reload();
  }
  reload() { this.bar(); if (MON_GLOBAL.includes(this.sec) || this.sec === 'power') return; this.fetchAll(); }
  async fetchAll() {
    clearInterval(this.refetchT);
    const [a, b] = this.window(), span = (b - a) / 1000;
    const pts = span <= LIVE_MAX ? Math.ceil(span) : 600;
    const q = this.custom ? `after=${Math.floor(a / 1000)}&before=${Math.ceil(b / 1000)}` : `after=-${this.range}`;
    const node = encodeURIComponent(this.node);
    const chartIds = this.charts.map(c => c.def.id);
    const keys = [...new Set(this.sparks.map(s => s.key).concat(this.extraKeys || []))];
    const jobs = [];
    for (let i = 0; i < chartIds.length; i += 40) jobs.push(api(`/api/mon/data?node=${node}&charts=${chartIds.slice(i, i + 40).map(encodeURIComponent).join(',')}&${q}&points=${pts}`));
    for (let i = 0; i < keys.length; i += 120) jobs.push(api(`/api/mon/data?node=${node}&keys=${keys.slice(i, i + 120).map(encodeURIComponent).join(',')}&${q}&points=${Math.min(pts, 240)}`));
    const res = await Promise.all(jobs).catch(() => []);
    const merged = {};
    for (const r of res) for (const k in r.series) merged[k] = r;
    for (const c of this.charts) { const r = merged[c.keys[0]]; if (r) c.s.load({ start: r.start, step: r.step, series: Object.fromEntries(c.keys.map(k => [k, merged[k] ? merged[k].series[k] : []])) }); }
    for (const sp of this.sparks) { const r = merged[sp.key]; if (r) sp.s.load({ start: r.start, step: r.step, series: { [sp.key]: r.series[sp.key] } }); }
    if (this.onData) this.onData(merged);
    this.redraw(true); this.animate();
    if (this.live && !this.custom && this.range > LIVE_MAX) this.refetchT = setInterval(() => this.fetchAll(), this.range <= 21600 ? 15000 : 60000);
  }

  render(keepScroll) {
    const top = this.pg.scrollTop;
    this.io.disconnect();
    this.pg.onclick = null;
    this.charts = []; this.sparks = []; this.tiles = null; this.onData = null; this.extraKeys = [];
    if (this.page && this.page.close) this.page.close();
    this.page = null;
    this.head();
    const sec = this.sec;
    if (sec === 'overview') this.overview();
    else if (sec === 'anomalies') this.anomalies();
    else if (sec === 'processes') this.processes();
    else if (sec === 'power') return MonPower.mount(this);
    else this.section(sec);
    if (sec === 'gpu' || sec === 'overview') this.gpuUsers(sec);
    if (keepScroll) this.pg.scrollTop = top;
    this.fetchAll();
  }

  // who holds the video memory and what to do about it (GpuView): the full list on Video cards, the top ones on Overview
  gpuUsers(sec) {
    if (this.gpv) { this.gpv.destroy(); this.gpv = null; }
    const el = h(`<section class="mo-panel${sec === 'gpu' ? ' wide' : ''}"></section>`);
    if (sec === 'gpu') {
      const first = this.pg.querySelector('.mo-panel'); if (!first) return;
      first.before(el);
    } else {
      const host = this.pg.querySelector('.mo-panel[data-panel^="gpu"]'); if (!host) return;
      host.after(el); el.hidden = true;
    }
    this.gpv = GpuView.mount(el, { node: this.node, short: sec !== 'gpu' });
  }


  gaugeRow(g) {
    const v = gVal(g), unit = thUnit(g);
    const lo = g.pct != null ? 0 : g.min, hi = g.pct != null ? 100 : g.max;
    return `<div class="mg ${lvClass(g.lv, g.alarm)}" data-g="${esc(g.id)}" ${g.chart ? `data-chart="${esc(g.chart)}" tabindex="0" role="button"` : ''}>
      <div class="mg-l"><span class="mg-n">${esc(gLabel(g))}${g.detail ? ` <span class="t4" translate="no">${esc(g.detail)}</span>` : ''}</span>
        ${g.warn != null ? `<span class="mg-z" data-z>${this.zone(g, lo, hi)}</span><span class="mg-th">&lt;${shortNum(g.warn)}${unit === '%' || unit === '°C' ? unit : ''} · ${shortNum(g.crit)}${unit === '%' || unit === '°C' ? unit : ''}+</span>` : ''}</div>
      <canvas class="mg-sp"></canvas>
      <div class="mg-r"><b data-v>${fmtV(g.value, g.unit, g.digits || undefined)}</b><span data-w>${g.alert && g.lv ? esc(alertText(g.alert, g.lv, g.alarm)) : lvWord(g.lv, g.alarm)}${g.pct != null ? ` · ${fmtV(g.pct, '%', 0)}` : ''}</span></div></div>`;
  }
  zone(g, lo, hi) {
    const span = hi - lo || 1, p = v => Math.max(0, Math.min(100, (v - lo) / span * 100));
    const w = p(g.warn), c = p(g.crit), m = p(gVal(g) ?? lo);
    return `<i class="z0" style="width:${w}%"></i><i class="z1" style="left:${w}%;width:${c - w}%"></i><i class="z2" style="left:${c}%;width:${100 - c}%"></i><em style="left:${m}%"></em>`;
  }
  panels(gauges) {
    const limit = 6;
    const groups = new Map();
    for (const g of gauges.slice().sort((a, b) => a.panelOrder - b.panelOrder || a.panel.localeCompare(b.panel) || a.order - b.order)) {
      if (!groups.has(g.panel)) groups.set(g.panel, []);
      groups.get(g.panel).push(g);
    }
    return [...groups.values()].map(list => {
      const g0 = list[0], spec = panelSpec(g0), bad = list.filter(g => g.lv && (g.alarm || g.alert)).length;
      const sorted = list.slice().sort((a, b) => (b.lv && (b.alarm || b.alert) ? b.lv : 0) - (a.lv && (a.alarm || a.alert) ? a.lv : 0) || a.order - b.order);
      const shown = list.length > limit + 1 && !this.expanded.has(g0.panel) ? sorted.slice(0, limit) : list;
      const rest = list.length - shown.length;
      return `<section class="mo-panel" data-panel="${esc(g0.panel)}"><header><b>${esc(panelName(g0.panelTitle))}</b>${spec ? `<span class="t3" translate="no">${esc(spec)}</span>` : ''}${bad ? `<span class="chip ${list.some(g => g.lv === 2 && (g.alarm || g.alert)) ? 'err' : 'warn'}">${bad}</span>` : ''}</header>
        <div class="mo-rows">${shown.map(g => this.gaugeRow(g)).join('')}</div>${rest ? `<button class="btn ghost mo-more" data-more="${esc(g0.panel)}">${t('mo.more', { n: rest })}</button>` : ''}</section>`;
    }).join('');
  }
  bindGauges(root, gauges) {
    const byId = new Map(gauges.map(g => [g.id, g]));
    for (const row of $$('.mg', root)) {
      const g = byId.get(row.dataset.g); if (!g) continue;
      const cv = $('.mg-sp', row);
      const sp = { cv, key: 'g:' + g.id, g, s: new Series(['g:' + g.id]) };
      cv._draw = () => Spark.draw(cv, sp.s, sp.key, sp.g, this.view());
      this.io.observe(cv);
      this.sparks.push(sp);
    }
    root.onclick = e => {
      const more = e.target.closest('[data-more]');
      if (more) { this.expanded.add(more.dataset.more); this.render(true); return; }
      const r = e.target.closest('.mg[data-chart]');
      if (r) this.openChart(r.dataset.chart);
    };
    root.onkeydown = e => { if (e.key === 'Enter') { const r = e.target.closest('.mg[data-chart]'); if (r) this.openChart(r.dataset.chart); } };
  }
  updGauges() {
    const byId = new Map(this.snap.gauges.map(g => [g.id, g]));
    for (const sp of this.sparks) { const g = byId.get(sp.g.id); if (g) sp.g = g; }
    for (const row of $$('.mg', this.pg)) {
      const g = byId.get(row.dataset.g); if (!g) continue;
      row.className = `mg ${lvClass(g.lv, g.alarm)}`;
      $('[data-v]', row).textContent = fmtV(g.value, g.unit, g.digits || undefined);
      $('[data-w]', row).textContent = (g.alert && g.lv ? alertText(g.alert, g.lv, g.alarm) : lvWord(g.lv, g.alarm)) + (g.pct != null ? ` · ${fmtV(g.pct, '%', 0)}` : '');
      const z = $('[data-z] em', row);
      if (z) { const lo = g.pct != null ? 0 : g.min, hi = g.pct != null ? 100 : g.max; z.style.left = Math.max(0, Math.min(100, ((gVal(g) ?? lo) - lo) / ((hi - lo) || 1) * 100)) + '%'; }
    }
  }
  openChart(id) {
    const c = this.snap.charts.find(x => x.id === id);
    if (!c) return;
    if (c.section !== this.sec) { this.pendingChart = id; return this.go(c.section); }
    this.focusChart(id);
  }
  focusChart(id) {
    const el = $(`.mc[data-c="${CSS.escape(id)}"]`, this.pg);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  overview() {
    const s = this.snap, gs = s.gauges;
    const find = id => gs.find(g => g.id === id);
    const maxOf = f => gs.filter(f).reduce((a, b) => (a && gVal(a) >= gVal(b) ? a : b), null);
    const hot = maxOf(g => g.unit === '°C' && g.value != null);
    const netKeys = Object.keys(s.values).filter(k => /^net\..+\.traffic\.(in|out)$/.test(k));
    const tiles = [
      ['cpu', t('mo.p.cpu'), find('cpu-load'), 'cpu'],
      ['mem', t('mo.p.memory'), find('mem-ram'), 'memory'],
      ['gpu', t('mo.p.gpu'), maxOf(g => g.label === 'gpu_load'), 'gpu'],
      ['hot', t('mo.hot'), hot, hot && hot.section],
      ['net', t('mo.netio'), null, 'network'],
      ['disk', t('mo.s.disks'), maxOf(g => g.label === 'disk_util'), 'disks'],
    ].filter(x => x[0] === 'net' ? netKeys.length : x[2]);
    this.extraKeys = netKeys;
    this.pg.innerHTML = `<div class="mo-tiles">${tiles.map(([k, label, g, sec]) => `<button class="mo-tile" data-tile="${k}" data-sec="${sec || ''}"><span class="t3">${esc(label)}</span><b data-tv></b><span class="t4 mo-td" data-td translate="no"></span><canvas></canvas></button>`).join('')}</div>
      <div class="mo-grid">${this.panels(gs)}</div>`;
    const grid = $('.mo-grid', this.pg);
    this.bindGauges(grid, gs);
    const tileSeries = {};
    for (const [k, , g] of tiles) {
      const el = $(`[data-tile="${k}"]`, this.pg), cv = $('canvas', el);
      if (k === 'net') {
        const s2 = new Series(['net:rx', 'net:tx']);
        tileSeries.net = s2;
        cv._draw = () => this.netSpark(cv, s2);
      } else {
        const sp = { cv, key: 'g:' + g.id, g, s: new Series(['g:' + g.id]) };
        this.sparks.push(sp);
        cv._draw = () => Spark.draw(cv, sp.s, sp.key, sp.g, this.view());
      }
      this.io.observe(cv);
    }
    $('.mo-tiles', this.pg).onclick = e => { const b = e.target.closest('[data-sec]'); if (b && b.dataset.sec && this.snap.sections.includes(b.dataset.sec)) this.go(b.dataset.sec); };
    const sumNet = (vals, dir) => netKeys.filter(k => k.endsWith('.' + dir)).reduce((a, k) => a + (vals[k] || 0), 0);
    this.onData = merged => {
      const r = netKeys.length && merged[netKeys[0]];
      if (!r || !tileSeries.net) return;
      const n = r.series[netKeys[0]].length, rx = [], tx = [];
      for (let i = 0; i < n; i++) { let a = 0, b = 0, any = false; for (const k of netKeys) { const v = merged[k] && merged[k].series[k][i]; if (v != null) { any = true; if (k.endsWith('.in')) a += v; else b += v; } } rx.push(any ? a : null); tx.push(any ? b : null); }
      tileSeries.net.load({ start: r.start, step: r.step, series: { 'net:rx': rx, 'net:tx': tx } });
    };
    this.page = { tick: d => { if (tileSeries.net && this.live && !this.custom && this.range <= LIVE_MAX) tileSeries.net.push(d.t, { 'net:rx': sumNet(d.values, 'in'), 'net:tx': sumNet(d.values, 'out') }, d.t - this.range * 1000); } };
    this.tiles = () => {
      for (const [k, , g0] of tiles) {
        const el = $(`[data-tile="${k}"]`, this.pg); if (!el) continue;
        if (k === 'net') {
          $('[data-tv]', el).textContent = `${fmtV(sumNet(this.snap.values, 'in'), 'Mbit/s')}`;
          $('[data-td]', el).textContent = `↑ ${fmtV(sumNet(this.snap.values, 'out'), 'Mbit/s')}`;
          const cv = $('canvas', el); if (cv._vis) cv._draw();
          continue;
        }
        const g = this.snap.gauges.find(x => x.id === g0.id) || g0;
        el.className = `mo-tile ${lvClass(g.lv, g.alarm)}`;
        $('[data-tv]', el).textContent = g.pct != null ? fmtV(g.pct, '%', 0) : fmtV(g.value, g.unit);
        $('[data-td]', el).textContent = k === 'hot' ? [panelName(g.panelTitle), g.detail].filter(Boolean).join(' · ') : k === 'mem' ? fmtV(g.value, 'GB', 1) : g.detail || '';
      }
    };
    this.tiles();
  }
  netSpark(cv, s) {
    const { ctx, w, h } = MC.fit(cv), c = MC.colors(), [ta, tb] = this.view();
    ctx.clearRect(0, 0, w, h);
    let hi = 0.001;
    for (const k of s.keys) for (const v of s.v[k]) if (v != null && v > hi) hi = v;
    const X = tt => (tt - ta) / (tb - ta) * w, Y = v => h - 2 - v / hi * (h - 4);
    s.keys.forEach((k, i) => {
      const col = i ? c.series[1] : c.series[0];
      for (const sg of MC.runs(s.t, s.v[k], (s.step || 1000) * 2.5)) {
        const P = sg.map(j => [X(s.t[j]), Y(s.v[k][j])]);
        ctx.beginPath(); MC.curve(ctx, P); ctx.lineTo(P[P.length - 1][0], h); ctx.lineTo(P[0][0], h); ctx.closePath();
        ctx.fillStyle = MC.grad(ctx, col, 0, h, 0.16, 0); ctx.fill();
        ctx.beginPath(); MC.curve(ctx, P); ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
      }
    });
  }

  section(sec) {
    const s = this.snap;
    const gauges = s.gauges.filter(g => g.section === sec);
    const charts = s.charts.filter(c => c.section === sec).sort((a, b) => a.prio - b.prio);
    const fams = new Map();
    for (const c of charts) { if (!fams.has(c.family)) fams.set(c.family, []); fams.get(c.family).push(c); }
    const tableHtml = this.tableFor(sec);
    this.pg.innerHTML = (gauges.length ? `<div class="mo-grid">${this.panels(gauges)}</div>` : '')
      + (tableHtml ? `<div class="mo-tbl-wrap" data-table>${tableHtml}</div>` : '')
      + [...fams].map(([fam, list]) => `<div class="mo-fam">${MON_GENERIC.has(fam) ? '' : `<h3 translate="no">${esc(fam)}</h3>`}<div class="mo-charts">${list.map(c => this.chartCard(c)).join('')}</div></div>`).join('');
    if (gauges.length) this.bindGauges($('.mo-grid', this.pg), gauges);
    this.bindCharts(charts);
    if (tableHtml) this.page = { tick: () => this.tableTick(sec), close: () => {} };
    if (this.pendingChart) { const id = this.pendingChart; this.pendingChart = null; setTimeout(() => this.focusChart(id), 120); }
  }
  chartCard(c) {
    return `<div class="mc" data-c="${esc(c.id)}"><header><b>${esc(chartTitle(c))}</b><span class="t4">${esc(c.units)}</span><span class="grow"></span>
      <button class="btn ghost ib" data-a="csv" title="${t('mo.csv')}">${icon('download')}</button><button class="btn ghost ib" data-a="full" title="${t('mo.full')}">${icon('max')}</button></header>
      <div class="mc-body"><canvas></canvas><span class="mc-tip" hidden></span></div><div class="mc-leg"></div></div>`;
  }
  bindCharts(charts) {
    for (const def of charts) {
      const el = $(`.mc[data-c="${CSS.escape(def.id)}"]`, this.pg); if (!el) continue;
      const ch = new Chart(el, def, this);
      el._draw = () => { ch.draw(this.crossT); ch.legend(); };
      this.io.observe(el);
      this.charts.push(ch);
      el.querySelector('header').onclick = e => {
        const b = e.target.closest('[data-a]'); if (!b) return;
        if (b.dataset.a === 'csv') ch.csv();
        else { el.classList.toggle('mc-max'); this.el.classList.toggle('has-max', !!$('.mc-max', this.pg)); requestAnimationFrame(() => ch.draw()); }
      };
    }
  }

  tableFor(sec) {
    const tb = this.snap.tables;
    if (sec === 'containers' && tb.containers && tb.containers.length) return this.ctTable(tb.containers);
    if (sec === 'services' && tb.services) return this.svcTable(tb.services);
    if (sec === 'diskhealth' && tb.smart && ((tb.smart.disks || []).length || (tb.arrays || []).length)) return this.smartTable(tb.smart, tb.arrays || []);
    if (sec === 'disks' && tb.fs && tb.fs.length) return this.fsTable(tb.fs);
    return '';
  }
  tableTick(sec) {
    const el = $('[data-table]', this.pg); if (!el) return;
    if (Date.now() - (this._tbT || 0) < 2000) return;
    this._tbT = Date.now();
    const keep = el.querySelector('input') && document.activeElement === el.querySelector('input');
    if (keep) return;
    const html = this.tableFor(sec);
    if (html) { const st = this._svcFilter; el.innerHTML = html; this._svcFilter = st; this.bindTable(sec); }
  }
  bindTable(sec) {
    const el = $('[data-table]', this.pg); if (!el) return;
    if (sec === 'services') {
      const seg = $('[data-seg]', el);
      if (seg) seg.replaceWith(Seg.make([['all', t('mo.all')], ['failed', t('mo.failed')], ['running', t('mo.running')]], this._svcFilter || 'all', v => { this._svcFilter = v; this._tbT = 0; this.tableTick(sec); }));
    }
  }
  ctTable(rows) {
    const list = rows.slice().sort((a, b) => b.cpu - a.cpu);
    return `<table class="mo-tbl"><thead><tr><th>${t('mo.t.name')}</th><th>${t('mo.t.image')}</th><th class="r">${t('mo.t.cpu')}</th><th class="r">${t('mo.t.mem')}</th><th class="r">${t('mo.t.net')}</th></tr></thead><tbody>
      ${list.map(r => `<tr><td translate="no"><b>${esc(r.name)}</b></td><td class="t3 ell" translate="no">${esc(r.image)}</td><td class="r num">${r.cpu >= 0 ? fmtV(r.cpu, '%') : '—'}</td><td class="r num">${fmtB(r.mem)}${r.limit && r.limit < 1e15 ? ` <span class="t4">/ ${fmtB(r.limit)}</span>` : ''}</td><td class="r num t3">${fmtB(r.rx)} / ${fmtB(r.tx)}</td></tr>`).join('')}</tbody></table>`;
  }
  fsTable(rows) {
    return `<table class="mo-tbl"><thead><tr><th>${t('mo.t.mount')}</th><th>${t('mo.t.fstype')}</th><th class="r">${t('mo.t.size')}</th><th class="r">${t('mo.t.free')}</th><th class="w40">${t('mo.g.fs')}</th></tr></thead><tbody>
      ${rows.map(r => { const p = r.used / ((r.used + r.free) || 1) * 100, th = this.th('disk_space'), lv = th ? (p >= th.crit ? 2 : p >= th.warn ? 1 : 0) : 0; return `<tr class="${lvClass(lv)}"><td translate="no"><b>${esc(r.mount)}</b> <span class="t4">${esc(r.device)}</span></td><td class="t3">${esc(r.fstype)}</td><td class="r num">${fmtB(r.total)}</td><td class="r num">${fmtB(r.free)}</td><td><span class="mo-bar1"><i style="width:${p}%"></i></span><span class="num">${fmtV(p, '%', 0)}</span></td></tr>`; }).join('')}</tbody></table>`;
  }
  svcTable(rows) {
    const f = this._svcFilter || 'all';
    const list = rows.filter(r => f === 'all' || (f === 'failed' ? r.active === 'failed' : r.sub === 'running')).sort((a, b) => (b.active === 'failed') - (a.active === 'failed') || a.unit.localeCompare(b.unit));
    const chip = r => r.active === 'failed' ? 'err' : r.sub === 'running' ? 'ok' : '';
    return `<div class="mo-tbl-bar"><span data-seg></span><span class="t3">${list.length}</span></div><table class="mo-tbl"><thead><tr><th>${t('mo.t.unit')}</th><th>${t('mo.t.state')}</th><th>${t('mo.t.desc')}</th></tr></thead><tbody>
      ${list.slice(0, 400).map(r => `<tr><td translate="no"><b>${esc(r.unit)}</b></td><td><span class="chip ${chip(r)}">${esc(r.active)} · ${esc(r.sub)}</span></td><td class="t3 ell" translate="no">${esc(r.desc)}</td></tr>`).join('')}</tbody></table>`;
  }
  smartTable(sm, arrays) {
    const head = sm.status === 'absent' ? t('mo.smart.absent') : sm.status === 'none' ? t('mo.smart.none') : sm.status === 'pending' ? t('mo.smart.pending') : '';
    const kind = { nvme: 'NVMe', ssd: 'SSD', hdd: 'HDD', sas: 'SAS' };
    const num = v => (v == null || v < 0 ? '—' : shortNum(v));
    const drives = (sm.disks || []).length ? `<h3>${t('mo.drives')}</h3><table class="mo-tbl"><thead><tr><th>${t('mo.t.name')}</th><th>${t('mo.t.model')}</th><th class="r">${t('mo.t.size')}</th><th class="r">${t('mo.t.temp')}</th><th class="r">${t('mo.t.hours')}</th><th>${t('mo.t.health')}</th></tr></thead><tbody>
      ${sm.disks.map(d => `<tr><td translate="no"><b>${esc(d.dev)}</b> <span class="chip">${kind[d.kind] || d.kind}</span>${d.standby ? ` <span class="t4">${t('mo.standby')}</span>` : ''}</td><td class="t3 ell" translate="no">${esc(d.model)}${d.serial ? ` · ${esc(d.serial)}` : ''}</td><td class="r num">${d.capacity ? fmtB(d.capacity) : '—'}</td><td class="r num">${d.temp >= 0 ? fmtV(d.temp, '°C') : '—'}</td><td class="r num">${d.hours ? Math.round(d.hours).toLocaleString() + ' h' : '—'}</td>
        <td><span class="chip ${d.health === 'failed' ? 'err' : d.health === 'passed' ? 'ok' : ''}">${esc(d.health || '—')}</span> <span class="t4 num" title="realloc · pending · crc${d.wear >= 0 ? ' · wear' : ''}">${num(d.realloc)} · ${num(d.pending)} · ${num(d.crc)}${d.wear >= 0 ? ` · ${num(d.wear)}%` : ''}</span></td></tr>`).join('')}</tbody></table>` : '';
    const arr = arrays.length ? `<h3>${t('mo.arrays')}</h3><table class="mo-tbl"><thead><tr><th>${t('mo.t.name')}</th><th>${t('mo.t.fstype')}</th><th>${t('mo.t.state')}</th><th></th></tr></thead><tbody>
      ${arrays.map(a => `<tr><td translate="no"><b>${esc(a.name)}</b></td><td class="t3">${esc([a.type, a.level].filter(Boolean).join(' · '))}</td><td><span class="chip ${/degraded|faulted|unavail|inactive/.test(a.state) || (a.total && a.active < a.total) ? 'err' : 'ok'}">${esc(a.state)}</span></td>
        <td class="t3 num" translate="no">${a.map ? `[${esc(a.map)}] ` : ''}${a.sync ? `${esc(a.sync)} ${fmtV(a.progress, '%')} ${esc(a.finish || '')}` : ''}${a.capacity != null ? fmtV(a.capacity, '%', 0) : ''}${a.errors != null ? shortNum(a.errors) : ''}</td></tr>`).join('')}</tbody></table>` : '';
    return (head ? `<div class="mo-note t3">${esc(head)}</div>` : '') + drives + arr;
  }

  processes() {
    this.pg.innerHTML = `<div class="mo-tbl-bar"><label class="in-ico mo-q">${icon('search')}<input class="in sm" placeholder="${t('mo.filter')}" data-q></label><span data-groups class="mo-groups"></span><span class="grow"></span><span class="t3" data-n></span></div><div data-ptable></div>`;
    const st = this._ps || (this._ps = { sort: 'cpu', dir: -1, q: '', group: '' });
    const q = $('[data-q]', this.pg);
    q.value = st.q;
    q.oninput = () => { st.q = q.value.trim().toLowerCase(); draw(true); };
    const cols = [['name', 'mo.t.name'], ['pid', 'mo.t.pid', 'r'], ['user', 'mo.t.user'], ['cpu', 'mo.t.cpu', 'r'], ['mem', 'mo.t.mem', 'r'], ['threads', 'mo.t.threads', 'r'], ['group', 'mo.t.group']];
    let last = 0;
    const draw = force => {
      if (!force && Date.now() - last < 2000) return;
      last = Date.now();
      const rows = this.snap.tables.processes || [];
      const groups = [...new Set(rows.map(r => r.group))].sort();
      $('[data-groups]', this.pg).innerHTML = ['', ...groups].map(g => `<button class="chip ed-chip ${st.group === g ? 'on' : ''}" data-grp="${esc(g)}">${esc(g || t('mo.all'))}</button>`).join('');
      let list = rows.filter(r => (!st.group || r.group === st.group) && (!st.q || r.name.toLowerCase().includes(st.q) || String(r.pid) === st.q || (r.cmd || '').toLowerCase().includes(st.q) || (r.user || '').toLowerCase().includes(st.q)));
      list = list.sort((a, b) => { const x = a[st.sort], y = b[st.sort]; return (typeof x === 'string' ? x.localeCompare(y) : (x || 0) - (y || 0)) * st.dir; });
      $('[data-n]', this.pg).textContent = list.length;
      $('[data-ptable]', this.pg).innerHTML = `<table class="mo-tbl mo-proc"><thead><tr>${cols.map(([k, l, c]) => `<th class="${c || ''} sort ${st.sort === k ? 'on' : ''}" data-sort="${k}">${t(l)}${st.sort === k ? (st.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`).join('')}</tr></thead><tbody>
        ${list.map(r => `<tr><td translate="no"><b>${esc(r.name)}</b>${r.cmd && r.cmd !== r.name ? `<span class="t4 ell mo-cmd">${esc(r.cmd)}</span>` : ''}</td><td class="r num t3">${r.pid}</td><td class="t3" translate="no">${esc(r.user || '')}</td><td class="r num ${r.cpu >= 90 ? 'lv1' : ''}">${fmtV(r.cpu, '%')}</td><td class="r num">${fmtB(r.mem)}</td><td class="r num t3">${r.threads ?? ''}</td><td class="t3">${esc(r.group)}</td></tr>`).join('')}</tbody></table>`;
    };
    this.pg.onclick = e => {
      const s = e.target.closest('[data-sort]');
      if (s) { const k = s.dataset.sort; if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = ['name', 'user', 'group'].includes(k) ? 1 : -1; } return draw(true); }
      const g = e.target.closest('[data-grp]');
      if (g) { st.group = g.dataset.grp; draw(true); }
    };
    draw(true);
    this.page = { tick: () => draw() };
  }

  async anomalies() {
    this.pg.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    const load = async () => {
      const a = await api(`/api/mon/anomalies?node=${encodeURIComponent(this.node)}`).catch(() => null);
      if (!a || this.sec !== 'anomalies') return;
      const byId = new Map(this.snap.charts.map(c => [c.id, c]));
      const rows = a.charts.filter(x => byId.has(x.chart));
      this.pg.innerHTML = (a.learning < 100 ? `<div class="mo-note t3"><span class="dot inf pulse"></span>${t('mo.learning', { p: a.learning })}</div>` : '')
        + (rows.length ? `<table class="mo-tbl"><thead><tr><th>${t('mo.t.chart')}</th><th class="w40">${t('mo.t.rate')}</th><th></th></tr></thead><tbody>
          ${rows.map(x => { const c = byId.get(x.chart); return `<tr class="click ${x.anomalous ? 'lv1' : ''}" data-chart="${esc(x.chart)}"><td><b>${esc(chartTitle(c))}</b>${MON_GENERIC.has(c.family) ? '' : ` <span class="t3" translate="no">${esc(c.family)}</span>`} <span class="t4">${esc(t('mo.s.' + c.section))}</span></td><td><span class="mo-bar1"><i style="width:${Math.min(100, x.rate * 5)}%"></i></span><span class="num">${fmtV(x.rate, '%', 1)}</span></td><td class="t3" translate="no">${x.dims.map(d => esc(d.dim)).join(', ')}</td></tr>`; }).join('')}</tbody></table>`
          : `<div class="mo-empty t3">${t('mo.noanom')}</div>`);
    };
    this.pg.onclick = e => { const r = e.target.closest('[data-chart]'); if (r) this.openChart(r.dataset.chart); };
    await load();
    this.pageT = setInterval(load, 10000);
  }

  svcPage(sec) {
    this.pg.onclick = null;
    if (sec === 'fleet') return this.fleetPage();
    if (sec === 'alerts') return MonAlerts.mount(this);
    if (sec === 'settings') return MonSettings.mount(this);
    if (sec === 'help') return MonHelp.mount(this);
  }
  fleetPage() {
    this.pg.innerHTML = `<div class="mo-tbl-bar"><span data-fseg></span></div><div data-fl></div>`;
    $('[data-fseg]', this.pg).replaceWith(Seg.make([['cards', t('mo.fl.cards')], ['compare', t('mo.fl.compare')]], this._fleetMode || 'cards', v => { this._fleetMode = v; this.go('fleet'); }));
    if (this._fleetMode === 'compare') return MonCompare.mount(this, $('[data-fl]', this.pg));
    const sparks = new Map();
    const draw = () => {
      const keep = new Set();
      $('[data-fl]', this.pg).innerHTML = `<div class="mo-fleet">${this.fleet.map(n => {
        const tl = n.tiles || {}, h = n.host || {};
        const row = (k, label, x, val) => x ? `<div class="mf-r ${lvClass(x.lv, x.alarm)}"><span class="t3">${label}</span><canvas data-sp="${n.id}|${k}"></canvas><b>${val}</b></div>` : '';
        keep.add(n.id);
        return `<button class="mo-card ${n.id === this.node ? 'cur' : ''} ${n.status !== 'online' ? 'off' : ''}" data-node="${esc(n.id)}">
          <header><span class="dot ${n.status === 'online' ? (n.counts[1] ? 'err' : n.counts[0] ? 'warn' : 'ok') : n.status === 'connecting' ? '' : 'err'}"></span><b translate="no">${esc(n.name)}</b>${n.local ? `<span class="chip">${t('nd.this')}</span>` : ''}<span class="grow"></span>
            ${n.status !== 'online' ? `<span class="t4">${t(n.status === 'old' ? 'mo.old' : n.status === 'unavailable' ? 'mo.nocollector' : n.status === 'connecting' ? 'mo.waiting' : 'nd.offline')}</span>` : n.problems ? `<span class="chip ${n.counts[1] ? 'err' : 'warn'}">${t('mo.problems', { n: n.problems })}</span>` : `<span class="t4">${t('mo.allok')}</span>`}</header>
          <div class="t4 mf-spec" translate="no">${esc([h.cpuModel, h.threads && t('mo.threads', { n: h.threads }), h.memTotal && fmtB(h.memTotal), h.platform].filter(Boolean).join(' · '))}</div>
          ${n.status === 'online' ? `<div class="mf-rows">${row('cpu', t('mo.p.cpu'), tl.cpu, tl.cpu && fmtV(tl.cpu.v, '%', 0))}${row('mem', t('mo.p.memory'), tl.mem, tl.mem && fmtV(tl.mem.v, '%', 0))}${row('gpu', t('mo.p.gpu'), tl.gpu, tl.gpu && fmtV(tl.gpu.v, '%', 0))}${row('hot', t('mo.hot'), tl.hot, tl.hot && fmtV(tl.hot.v, '°C'))}${row('disk', t('mo.s.disks'), tl.disk, tl.disk && fmtV(tl.disk.v, tl.disk.unit, 0))}${tl.net ? `<div class="mf-r"><span class="t3">${t('mo.netio')}</span><canvas data-sp="${n.id}|net"></canvas><b>${fmtV(tl.net.rx, 'Mbit/s')}</b></div>` : ''}</div>` : ''}
          ${h.bootTime && n.status === 'online' ? `<div class="t4 mf-up">${t('mo.uptime')} ${relTime(h.bootTime * 1000)}</div>` : ''}</button>`;
      }).join('')}</div>`;
      for (const cv of $$('canvas[data-sp]', this.pg)) {
        const [id, k] = cv.dataset.sp.split('|'), sp = sparks.get(id), n = this.fleet.find(x => x.id === id);
        if (!sp || !n) continue;
        const x = n.tiles[k];
        if (k === 'net') this.netSpark(cv, sp.net);
        else Spark.draw(cv, sp.s, x.keys[0], { ...x, alarm: x.alarm, lv: x.lv, warn: (this.th(thKeyOf(x.label)) || {}).warn, crit: (this.th(thKeyOf(x.label)) || {}).crit, pct: k === 'mem' ? x.v : undefined, min: 0, max: 100 }, this.fleetWin);
      }
    };
    const loadSparks = async () => {
      const end = Date.now();
      this.fleetWin = [end - 900e3, end];
      await Promise.all(this.fleet.filter(n => n.status === 'online').map(async n => {
        const tl = n.tiles, keys = ['cpu', 'mem', 'gpu', 'hot', 'disk'].filter(k => tl[k]).map(k => tl[k].keys[0]);
        const net = tl.net ? tl.net.keys : [];
        const r = await api(`/api/mon/data?node=${encodeURIComponent(n.id)}&keys=${[...keys, ...net].map(encodeURIComponent).join(',')}&after=-900&points=90`).catch(() => null);
        if (!r) return;
        const s = new Series(keys); s.load({ start: r.start, step: r.step, series: r.series });
        const ns = new Series(['net:rx', 'net:tx']);
        const len = net.length ? r.series[net[0]].length : 0, rx = [], tx = [];
        for (let i = 0; i < len; i++) { let a = null, b = null; for (const k of net) { const v = r.series[k][i]; if (v != null) { if (k.endsWith('.in')) a = (a || 0) + v; else b = (b || 0) + v; } } rx.push(a); tx.push(b); }
        ns.load({ start: r.start, step: r.step, series: { 'net:rx': rx, 'net:tx': tx } });
        sparks.set(n.id, { s, net: ns });
      }));
      draw();
    };
    this.pg.onclick = e => { const b = e.target.closest('[data-node]'); if (b) { this.node = b.dataset.node; this.save(); this.go('overview'); } };
    draw();
    loadSparks();
    let k = 0;
    this.pageT = setInterval(async () => {
      if (document.hidden || this.w.min) return;
      this.fleet = await api('/api/mon/fleet').catch(() => this.fleet);
      if (++k % 5 === 0) await loadSparks(); else draw();
    }, 3000);
  }
}

const TH_GAUGE = { cpu_load: ['cpu', 'load'], cpu_temp: ['cpu', 'cpu_temp'], cpu_iowait: ['cpu', 'iowait'], load_per_core: ['system', 'load_core'], ram_used: ['memory', 'ram'], swap_used: ['memory', 'swap'], ram_temp: ['memory', 'ram_temp'], oom_kills: ['memory', 'oom'], psi_mem: ['system', 'psi_mem'], psi_io: ['system', 'psi_io'], gpu_load: ['gpu', 'gpu_load'], gpu_temp: ['gpu', 'gpu_temp'], vram_used: ['gpu', 'gpu_vram'], gpu_power: ['gpu', 'gpu_power'], gpu_fan: ['gpu', 'gpu_fan'], nvme_temp: ['nvme', 'nvme_temp'], disk_util: ['disks', 'disk_util'], disk_space: ['fs', 'fs'], net_bandwidth: ['net', 'net_bw'], net_errors: ['net', 'net_err'], tcp_retrans: ['net', 'tcp_retrans'], conntrack: ['net', 'conntrack'], sensor_temp: ['sensors', 'sensor_temp'], fan_rpm: ['sensors', 'fan'], container_mem: ['containers', 'ct_mem'], failed_units: ['system', 'failed_units'], smart_realloc: ['smart', 'smart_realloc'], smart_realloc_growth: ['smart', 'smart_realloc_growth'], smart_pending: ['smart', 'smart_pending'], smart_pending_growth: ['smart', 'smart_pending_growth'], smart_crc: ['smart', 'smart_crc'], smart_wear: ['smart', 'smart_wear'], smart_media: ['smart', 'smart_media'], smart_hdd_temp: ['smart', 'smart_temp', 'HDD'], smart_ssd_temp: ['smart', 'smart_temp', 'SSD'], smart_sas_temp: ['smart', 'smart_temp', 'SAS'], array_failed: ['array', 'array_failed', 'RAID 6'], array_failed_single: ['array', 'array_failed', 'RAID 1/5'], array_mismatch: ['array', 'array_mismatch'], pool_errors: ['array', 'pool_errors'], pool_capacity: ['array', 'pool_capacity'] };
const TH_UNIT = { cpu_temp: '°C', ram_temp: '°C', gpu_temp: '°C', nvme_temp: '°C', smart_hdd_temp: '°C', smart_ssd_temp: '°C', smart_sas_temp: '°C', net_errors: 'pps', oom_kills: '', failed_units: '', smart_realloc: '', smart_realloc_growth: '', smart_pending: '', smart_pending_growth: '', smart_crc: '', smart_media: '', array_failed: '', array_failed_single: '', array_mismatch: '', pool_errors: '' };
const thKeyOf = label => Object.keys(TH_GAUGE).find(k => TH_GAUGE[k][1] === label);
const thName = k => { const g = TH_GAUGE[k]; return g ? [t('mo.p.' + g[0], { n: '' }).trim(), t('mo.g.' + g[1]), g[2]].filter(Boolean).join(' · ') : k; };

Types.monitor = {
  title: 'mo.title', icon: 'activity', size: [1240, 800], global: true,
  mount(w) { w.mon = new Mon(w); },
};
