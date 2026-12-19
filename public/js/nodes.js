'use strict';
const OS_NAME = { linux: 'Linux', darwin: 'macOS', windows: 'Windows' };
const osLabel = n => `${OS_NAME[n.os] || n.os || ''}${n.arch ? ' · ' + n.arch : ''}`;
const pct = (a, b) => (b ? Math.round((1 - a / b) * 100) : 0);

const LocalSys = {
  s: null, at: 0,
  async get() {
    if (Date.now() - this.at < 4000) return this.s;
    this.at = Date.now();
    try { const r = await fetch('/api/system'); if (r.ok) this.s = await r.json(); } catch {}
    return this.s;
  },
};
const sysOf = n => (n.local ? (Node.cur === 'local' && Desk.sys) || LocalSys.s : n.sys);
setInterval(() => { if (!document.hidden && Node.cur !== 'local' && Node.list.length > 1) LocalSys.get().then(() => document.dispatchEvent(new Event('nodes'))); }, 6000);

function nodeMetrics(n) {
  const s = sysOf(n);
  if (!s) return '';
  const mem = s.mem ? pct(s.mem.free, s.mem.total) : 0, disk = s.disk ? pct(s.disk.free, s.disk.total) : 0, cpu = Math.round(s.cpu || 0);
  const bar = (label, v) => `<span class="nd-m" title="${label} ${v}%"><span class="t4">${label}</span><span class="nd-bar ${meterCls(v)}"><i style="width:${Math.min(v, 100)}%"></i></span><span class="nd-v">${v}%</span></span>`;
  return bar(t('cpu.short'), cpu) + bar(t('mem.short'), mem) + (s.disk ? bar(t('disk.short'), disk) : '');
}

const NodeBar = {
  render(el) {
    if (!el) return;
    const list = Node.list.length ? Node.list : [{ id: 'local', local: true, name: '', online: true }];
    el.innerHTML = list.map(n => {
      const s = sysOf(n);
      const sub = !n.online ? t('nd.offline') : s ? `${Math.round(s.cpu || 0)}% · ${s.mem ? pct(s.mem.free, s.mem.total) : 0}%` : osLabel(n);
      return `<button class="nchip ${n.id === Node.cur ? 'on' : ''} ${n.online ? '' : 'off'}" data-node="${esc(n.id)}" title="${esc(osLabel(n))}">
        <span class="dot ${n.online ? 'ok' : 'err'}"></span><span class="nc-n" translate="no">${esc(n.name || location.hostname)}</span><span class="nc-s">${esc(sub)}</span></button>`;
    }).join('') + `<button class="nchip add" data-nodes>${icon('plus')}<span>${t(Node.list.length > 1 ? 'nd.manage' : 'nd.add')}</span></button>`;
    const ind = h('<span class="nb-ind" aria-hidden="true"></span>');
    el.prepend(ind);
    const on = $('.nchip.on', el);
    if (!on) { ind.hidden = true; return; }
    const to = { l: on.offsetLeft, t: on.offsetTop, w: on.offsetWidth, h: on.offsetHeight };
    const from = this.ind && this.ind.el === el ? this.ind : to;
    Object.assign(ind.style, { left: from.l + 'px', top: from.t + 'px', width: from.w + 'px', height: from.h + 'px' });
    this.ind = { ...to, el };
    // chip widths change when their numbers arrive; keep the highlight glued to the selected chip
    if (this.ro) this.ro.disconnect();
    if (window.ResizeObserver) {
      this.ro = new ResizeObserver(() => {
        if (!on.isConnected) return;
        const g = { l: on.offsetLeft, t: on.offsetTop, w: on.offsetWidth, h: on.offsetHeight };
        if (g.l === this.ind.l && g.w === this.ind.w && g.t === this.ind.t) return;
        this.ind = { ...g, el };
        Object.assign(ind.style, { left: g.l + 'px', width: g.w + 'px', top: g.t + 'px', height: g.h + 'px' });
      });
      $$('.nchip', el).forEach(c => this.ro.observe(c));
    }
    if (from !== to && (from.l !== to.l || from.w !== to.w)) {
      // light text only while the highlight travels to another chip; a width change (numbers updated) must not flash it
      const moved = Math.abs(from.l - to.l) > 4;
      if (moved) on.classList.add('lag');
      requestAnimationFrame(() => requestAnimationFrame(() => { ind.classList.add('go'); Object.assign(ind.style, { left: to.l + 'px', width: to.w + 'px', top: to.t + 'px', height: to.h + 'px' }); if (moved) setTimeout(() => on.classList.remove('lag'), 160); }));
      if (moved && on.scrollIntoView) on.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
    }
  },
  bind(el) {
    el.onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.nodes != null) return WS.open('nodes');
      const n = Node.get(b.dataset.node);
      if (!n.online && !n.local) return toast(t('nd.offline'), 'err');
      Node.set(b.dataset.node);
    };
  },
};

function codeDialog(found) {
  return new Promise(resolve => {
    const d = dialog(t('nd.pair'), `
      <div class="nd-pair-h"><span class="ico-sq">${icon('server')}</span><span class="grow"><b translate="no">${esc(found.name || found.address)}</b><span class="t3 mono" translate="no">${esc(found.address)}:${found.port || 7747}${found.os ? ' · ' + esc(osLabel(found)) : ''}</span></span></div>
      <label class="field"><span>${t('nd.code')}</span><input class="in nd-code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000 000"></label>
      <label class="field"><span>${t('f.name')}</span><input class="in" name="nname" value="${esc(found.name || '')}" translate="no"></label>
      <div class="pv-err" data-err hidden></div>`,
    { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok disabled>${t('nd.connect')}</button>` });
    const code = $('.nd-code', d.el), ok = $('[data-ok]', d.el), err = $('[data-err]', d.el);
    let done = null;
    code.focus();
    code.oninput = () => {
      const v = code.value.replace(/\D/g, '').slice(0, 6);
      code.value = v.length > 3 ? v.slice(0, 3) + ' ' + v.slice(3) : v;
      ok.disabled = v.length !== 6; err.hidden = true;
    };
    code.onkeydown = e => { if (e.key === 'Enter' && !ok.disabled) ok.click(); };
    $('[data-c]', d.el).onclick = d.close;
    d.onclose = () => resolve(done);
    ok.onclick = async () => {
      ok.disabled = true; ok.classList.add('busy');
      try {
        done = await api('/api/nodes/pair', { method: 'POST', body: { host: found.address, port: found.port || 7747, code: code.value, name: $('[name="nname"]', d.el).value.trim() } });
        d.close();
      } catch (e) {
        err.hidden = false; err.innerHTML = `<span class="dot err"></span>${esc(errText(e))}`;
        ok.disabled = false; code.select();
      } finally { ok.classList.remove('busy'); }
    };
  });
}

async function agentDialog() {
  const a = await api('/api/nodes/agent');
  const d = dialog(t('nd.agent'), `
    <div data-seg></div>
    <div class="nd-cmd" data-p="unix"><span class="t3">${t('nd.run.unix')}</span><div class="nd-copy"><code translate="no">${esc(a.sh)}</code><button class="btn ghost ib" data-cp="${esc(a.sh)}" title="${t('ed.copy')}">${icon('copy')}</button></div></div>
    <div class="nd-cmd" data-p="win" hidden><span class="t3">${t('nd.run.win')}</span><div class="nd-copy"><code translate="no">${esc(a.ps)}</code><button class="btn ghost ib" data-cp="${esc(a.ps)}" title="${t('ed.copy')}">${icon('copy')}</button></div></div>
    <div class="nd-cmd" data-p="files" hidden>${a.downloads.length ? a.downloads.map(x => `<a class="nd-dl" href="${esc(x.url)}" download>${icon('download')}<span translate="no">${esc(x.target.replace('darwin', 'macos'))}</span></a>`).join('') : `<span class="t4">${t('nd.nobuild')}</span>`}</div>
    <div class="nd-steps t3">${t('nd.after')}</div>`,
  { foot: `<button class="btn pri" data-c>${t('close')}</button>` });
  $('[data-seg]', d.el).append(Seg.make([['unix', 'Linux · macOS'], ['win', 'Windows'], ['files', t('nd.files')]], 'unix', v => $$('[data-p]', d.el).forEach(x => { x.hidden = x.dataset.p !== v; })));
  d.el.addEventListener('click', safe(async e => { const b = e.target.closest('[data-cp]'); if (b) { await copyText(b.dataset.cp); toast(t('ed.copied')); } }));
  $('[data-c]', d.el).onclick = d.close;
}

Types.nodes = {
  title: 'nd.title', icon: 'server', size: [860, 600], global: true,
  async mount(w) {
    const scanBtn = w.tool(`<button class="btn">${icon('search')}<span class="hide-xs">${t('nd.scan')}</span></button>`);
    w.tool(`<button class="btn ghost" title="${t('nd.byaddr')}">${icon('plus')}<span class="hide-xs">${t('nd.byaddr')}</span></button>`).onclick = safe(async () => {
      const addr = await ask(t('nd.addr')); if (!addr) return;
      const [host, port] = addr.trim().split(':');
      const r = await api('/api/nodes/scan', { method: 'POST', body: { address: host } }).catch(() => []);
      const n = await codeDialog(r[0] ? { ...r[0], address: host, port: +port || r[0].port } : { address: host, port: +port || 7747 });
      if (n) { toast(t('nd.paired', { n: n.name })); await refresh(); }
    });
    w.tool(`<button class="btn ghost" title="${t('nd.agent')}">${icon('download')}<span class="hide-xs">${t('nd.agent')}</span></button>`).onclick = safe(agentDialog);
    w.body.innerHTML = `<div class="nd"><div class="nd-list" data-list></div><div data-found></div></div>`;
    let found = null;
    const row = n => {
      const s = sysOf(n);
      const dErr = n.online && s && s.docker && s.docker.error;
      const noDocker = dErr === 'docker_missing' || dErr === 'docker_stopped' ? dErr : null;
      return `<div class="nd-row ${n.id === Node.cur ? 'cur' : ''}" data-id="${esc(n.id)}">
        <span class="ico-sq nd-ico">${icon('server')}<span class="dot ${n.online ? 'ok' : 'err'}"></span></span>
        <span class="nd-main"><span class="nm" translate="no">${esc(n.name || location.hostname)}${n.local ? ` <span class="chip">${t('nd.this')}</span>` : ''}</span>
          <span class="sub" translate="no">${esc([n.local ? location.hostname : n.host, osLabel(n), n.version && !n.outdated ? 'agent ' + n.version : ''].filter(Boolean).join(' · '))}${n.outdated && n.version ? ` · <span class="t-warn">${esc(t('nd.old', { v: n.version, n: n.latest }))}</span>` : ''}${noDocker ? ` · <span class="t-warn">${t(noDocker === 'docker_stopped' ? 'nd.dstopped' : 'nd.nodocker')}</span>` : ''}</span></span>
        <span class="nd-mets">${n.online ? nodeMetrics(n) : `<span class="nd-off"><span class="t-warn">${t('nd.offline')}${n.offSince ? ' · ' + esc(fmtAgoRc(n.offSince)) : ''}</span>${rec[n.id] ? `<span class="t3 ell" translate="no">${esc(t('rc.moved', { a: rec[n.id].map(r => r.app).join(', '), m: rec[n.id][0].toName }))}</span>` : ''}</span>`}</span>
        <span class="nd-acts">
          ${!n.online && !n.local ? `<button class="btn" data-a="recover">${icon('restart')}<span>${t('rc.go')}</span></button>` : ''}
          ${n.outdated && n.online ? `<button class="btn ib" data-a="upd" title="${t('nd.update')}">${icon('refresh')}</button>` : ''}
          ${noDocker ? `<button class="btn ib" data-a="docker" title="${t(noDocker === 'docker_stopped' ? 'nd.dstart' : 'nd.docker')}">${icon(noDocker === 'docker_stopped' ? 'play' : 'download')}</button>` : ''}
          ${n.id === Node.cur ? `<span class="chip">${t('nd.current')}</span>` : n.online ? `<button class="btn" data-a="use">${t('nd.use')}</button>` : ''}
          ${n.online ? `<button class="btn ghost ib" data-a="term" title="${t('terminal')}">${icon('term')}</button>` : ''}
          ${n.local ? '' : `<button class="btn ghost ib" data-a="more" title="${t('more')}">${icon('dots')}</button>`}
        </span></div>`;
    };
    let rec = {};
    const banner = () => Object.entries(rec).filter(([id, l]) => l.some(r => r.back) && Node.get(id) && Node.get(id).online).map(([id, l]) => `<div class="rc-ban" data-node="${esc(id)}"><span class="dot warn"></span>
      <span class="grow">${esc(t('rc.back', { m: Node.get(id).name, a: l.map(r => r.app).join(', '), t: l[0].toName }))}</span>
      <button class="btn" data-rc="stop">${icon('stop')}<span>${esc(t('rc.stop', { m: Node.get(id).name }))}</span></button><button class="btn ghost" data-rc="dismiss">${t('rc.dismiss')}</button></div>`).join('');
    const draw = () => {
      $('[data-list]', w.body).innerHTML = banner() + Node.list.map(row).join('') + (Node.list.length < 2 && !found ? `<div class="nd-empty"><span class="t3">${t('nd.empty')}</span><button class="btn" data-a="agent">${icon('download')}<span>${t('nd.agent')}</span></button></div>` : '');
      const f = $('[data-found]', w.body);
      if (!found) { f.innerHTML = ''; return; }
      const fresh = found.filter(x => !x.known);
      f.innerHTML = `<div class="ed-h"><span>${t('nd.found')}</span></div>` + (fresh.length ? fresh.map(x => `<div class="nd-row">
          <span class="ico-sq nd-ico">${icon('server')}</span>
          <span class="nd-main"><span class="nm" translate="no">${esc(x.name)}</span><span class="sub" translate="no">${esc(x.address)}:${x.port} · ${esc(osLabel(x))} · agent ${esc(x.version)}</span></span>
          <span class="nd-mets">${x.docker ? '' : `<span class="t4">${t('nd.nodocker')}</span>`}</span>
          <span class="nd-acts"><button class="btn pri" data-pair="${esc(x.id)}">${icon('link')}<span>${t('nd.connect')}</span></button></span></div>`).join('') : `<div class="nd-empty"><span class="t4">${t('nd.nonefound')}</span><button class="btn ghost" data-a="agent">${icon('download')}<span>${t('nd.agent')}</span></button></div>`);
    };
    const refresh = async () => { rec = await api('/api/recover').catch(() => ({})); await Promise.all([Node.load(), LocalSys.get()]); draw(); };
    w.refresh = refresh;
    scanBtn.onclick = safe(async () => {
      scanBtn.disabled = true; scanBtn.classList.add('busy');
      try { found = await api('/api/nodes/scan', { method: 'POST', body: {} }); draw(); } finally { scanBtn.disabled = false; scanBtn.classList.remove('busy'); }
    });
    w.body.addEventListener('click', safe(async e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.rc) {
        const id = b.closest('[data-node]').dataset.node;
        if (b.dataset.rc === 'stop') { const r = await api(`/api/recover/${id}/stop`, { method: 'POST' }); await jobDialog(r.job, t('rc.stop', { m: Node.get(id).name })); }
        else await api(`/api/recover/${id}/dismiss`, { method: 'POST' });
        return refresh();
      }
      if (b.dataset.pair) {
        const x = found.find(f => f.id === b.dataset.pair);
        const n = await codeDialog(x);
        if (n) { toast(t('nd.paired', { n: n.name })); found = found.filter(f => f.id !== x.id); await refresh(); }
        return;
      }
      const a = b.dataset.a; if (!a) return;
      if (a === 'agent') return agentDialog();
      const id = b.closest('[data-id]').dataset.id, n = Node.get(id);
      if (a === 'use') { Node.set(id); draw(); return; }
      if (a === 'term') return WS.open('term', id === 'local' ? 'host' : `host@${id}`);
      if (a === 'docker') { await installDockerOn(id); return refresh(); }
      const gone = () => { if (Node.cur === id) Node.set('local'); Node.list = Node.list.filter(x => x.id !== id); draw(); document.dispatchEvent(new Event('nodes')); refresh(); };
      const update = async () => { const r = await api(`/api/nodes/${id}/update`, { method: 'POST' }); const j = await jobDialog(r.job, t('nd.updating')); if (j.status === 'done') toast(t('nd.updated', { n: n.name })); refresh(); };
      if (a === 'upd') return update();
      if (a === 'recover') { if (await recoverDialog(n)) refresh(); return; }
      if (a === 'more') {
        menu(b, [
          { label: t('rename'), icon: 'pencil', run: safe(async () => { const v = await ask(t('rename'), n.name); if (v) { await api(`/api/nodes/${id}`, { method: 'PUT', body: { name: v } }); refresh(); } }) },
          { label: t('files'), icon: 'files', run: () => { Node.set(id); WS.open('files'); } },
          ...(n.online ? [{ label: t('nd.update'), icon: 'refresh', run: safe(update) }] : []),
          '-',
          ...(n.online ? [{ label: t('nd.remove'), icon: 'trash', danger: true, run: safe(async () => {
            if (!await confirmBox(t('nd.remove.q', { n: n.name }), { okText: t('nd.remove'), danger: true })) return;
            await api(`/api/nodes/${id}/remove`, { method: 'POST', body: {} });
            toast(t('nd.removed', { n: n.name })); gone();
          }) }] : []),
          { label: t('nd.unpair'), icon: 'plug', danger: true, run: safe(async () => {
            if (!await confirmBox(t('nd.unpair.q', { n: n.name }), { okText: t('nd.unpair'), danger: true })) return;
            await api(`/api/nodes/${id}`, { method: 'DELETE' });
            gone();
          }) },
        ]);
      }
    }));
    const onN = () => draw();
    document.addEventListener('nodes', onN); document.addEventListener('node', onN);
    w.onClose(() => { document.removeEventListener('nodes', onN); document.removeEventListener('node', onN); });
    await refresh();
    w.poll(refresh, 10000);
  },
};

async function moveDialog(name) {
  const [plan] = await Promise.all([api(`/api/apps/${encodeURIComponent(name)}/move`), Node.load()]);
  const targets = Node.list.filter(n => n.id !== Node.cur);
  if (!targets.length) return agentDialog();
  const d = dialog(t('mv.title', { n: name }), `
    <div data-seg></div>
    <div class="field"><span>${t('mv.to')}</span><div class="mv-list">${targets.map((n, i) => `<label class="ad-row ${n.online ? '' : 'off'}"><input type="radio" class="ad-cb" name="mvto" value="${esc(n.id)}" ${n.online ? '' : 'disabled'} ${i === targets.findIndex(x => x.online) ? 'checked' : ''}>
      <span class="ico-sq">${icon('server')}</span><span class="grow"><span class="nm" translate="no">${esc(n.name || location.hostname)}</span><span class="sub">${esc(osLabel(n))}</span></span><span class="state"><span class="dot ${n.online ? 'ok' : 'err'}"></span>${n.online ? '' : t('nd.offline')}</span></label>`).join('')}</div></div>
    <div class="field"><span>${t('mv.data')}</span><div class="mv-data">
      <span class="chip">${icon('files')}${t('mv.appdir')}</span>
      ${plan.binds.map(b => `<span class="chip mono" translate="no">${icon('files')}${esc(b)}</span>`).join('')}
      ${plan.volumes.map(v => `<span class="chip mono" translate="no">${icon('archive')}${esc(v)}</span>`).join('')}
    </div></div>
    <div class="pv-risk t3" data-winwarn hidden><span class="dot warn"></span><span>${t('mv.win')}</span></div>`,
  { foot: `<span class="grow"></span><button class="btn lg" data-c>${t('cancel')}</button><button class="btn pri lg" data-ok>${t('mv.go')}</button>` });
  let copy = false;
  const ok = $('[data-ok]', d.el);
  const sync = () => {
    const to = Node.get(($('input[name="mvto"]:checked', d.el) || {}).value);
    $('[data-winwarn]', d.el).hidden = !(to.os === 'windows' && plan.binds.length);
    ok.textContent = t(copy ? 'mv.copy' : 'mv.go'); ok.disabled = !$('input[name="mvto"]:checked', d.el);
  };
  $('[data-seg]', d.el).append(Seg.make([['move', t('mv.move')], ['copy', t('mv.copy')]], 'move', v => { copy = v === 'copy'; sync(); }));
  d.el.addEventListener('change', sync); sync();
  $('[data-c]', d.el).onclick = d.close;
  ok.onclick = safe(async () => {
    const target = $('input[name="mvto"]:checked', d.el).value;
    ok.disabled = true;
    const r = await api(`/api/apps/${encodeURIComponent(name)}/move`, { method: 'POST', body: { target, copy } });
    d.close();
    const j = await jobDialog(r.job, t(copy ? 'mv.copy' : 'mv.move') + ' · ' + name);
    refreshAll();
    if (j.status === 'done') toast(t(copy ? 'mv.copied' : 'mv.moved', { n: name, m: Node.name(target) || location.hostname }));
  });
}

const dockerState = id => { const n = Node.get(id); return n && n.sys && n.sys.docker && n.sys.docker.error; };
const DOCKER_STEPS = ['check', 'wsl', 'download', 'install', 'reboot', 'start', 'wait', 'done'];
async function installDockerOn(id) {
  const n = Node.get(id), stopped = dockerState(id) === 'docker_stopped';
  if (!stopped && !await confirmBox(t('nd.docker.q', { n: n.name }), { okText: t('nd.docker') })) return null;
  const r = await api(`/api/nodes/${id}/docker`, { method: 'POST' });
  return jobDialog(r.job, t(stopped ? 'nd.dstart' : 'nd.docker') + ' · ' + n.name, { steps: DOCKER_STEPS.map(k => [k, t('ds.' + k)]) });
}

const isNoDocker = e => /docker_missing|node_offline|node_error|node_not_found/.test((e && e.message) || '');
function noDocker(el, retry) {
  const id = Node.cur, n = Node.get(id);
  if (n && !n.local && !n.online) {
    el.innerHTML = `<div class="nodock"><span class="ico-sq">${icon('server')}</span><b>${esc(t('dk.off', { n: n.name }))}</b><span class="t3">${n.offSince ? esc(t('dk.since', { t: fmtAgoRc(n.offSince) })) : ''}</span><button class="btn pri" data-local>${icon('home')}<span>${esc(t('dk.tolocal'))}</span></button></div>`;
    $('[data-local]', el).onclick = () => Node.set('local');
    return;
  }
  const stopped = dockerState(id) === 'docker_stopped';
  el.innerHTML = `<div class="nodock"><span class="ico-sq">${icon('containers')}</span><b>${t(stopped ? 'nd.dstopped.l' : 'e.docker_missing')}</b><span class="t3" translate="no">${esc(Node.name() || location.hostname)}</span>${id !== 'local' ? `<button class="btn pri" data-inst>${icon(stopped ? 'play' : 'download')}<span>${t(stopped ? 'nd.dstart' : 'nd.docker')}</span></button>` : ''}</div>`;
  const b = $('[data-inst]', el);
  if (b) b.onclick = safe(async () => { const j = await installDockerOn(id); if (j && j.status === 'done') retry(); });
}
