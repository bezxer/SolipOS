'use strict';
const appLink = port => `${location.protocol}//${Node.host()}:${port}`;
const openPort = p => window.open(appLink(p), '_blank', 'noopener');
function portsHtml(name, ports) {
  if (!ports || !ports.length) return '';
  const main = mainPort(name, ports);
  return `<a href="${appLink(main)}" target="_blank" rel="noopener">:${main}</a>` + (ports.length > 1 ? `<button class="chip more-ports" data-ports="${esc(name)}" data-list="${ports.join(',')}">+${ports.length - 1}</button>` : '');
}
function mainPort(name, ports) { const p = +(Settings.app(name).port || 0); return p || ports[0] || null; }
function portsDialog(name, ports) {
  const d = dialog(name, `<div class="port-grid">${ports.map(p => `<a class="port" href="${appLink(p)}" target="_blank" rel="noopener"><b>:${p}</b><span>${icon('ext')}</span></a>`).join('')}</div>`, { size: 'narrow' });
  $('.port-grid', d.el).onclick = e => { if (e.target.closest('a')) setTimeout(d.close, 50); };
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-ports]'); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  portsDialog(b.dataset.ports, b.dataset.list.split(',').map(Number));
}, true);
// a container stopped on purpose (exit 0, or 137/143 from `docker stop`) is grey; a crash or a dead one is red
const stateDot = (s, status) => {
  if (s === 'running') return 'ok';
  if (s === 'paused' || s === 'restarting') return 'warn';
  if (s === 'dead') return 'err';
  if (s === 'exited') { const m = /Exited \((\d+)\)/.exec(status || ''); return m && !['0', '137', '143'].includes(m[1]) ? 'err' : ''; }
  return '';
};
const meterCls = p => (p > 90 ? 'err' : p > 75 ? 'warn' : '');

Types.apps = {
  size: [860, 520],
  title: 'apps', icon: 'apps',
  async mount(w) {
    w.tool(`<button class="btn pri">${icon('plus')}<span>${t('install')}</span></button>`).onclick = () => installDialog();
    w.tool(`<button class="btn ghost" title="${t('ad.title')}">${icon('link')}<span class="hide-xs">${t('ad.title')}</span></button>`).onclick = () => adoptDialog();
    const ref = w.tool(`<button class="btn ghost ib" title="${t('refresh')}">${icon('refresh')}</button>`);
    w.body.innerHTML = `<div class="list"></div>`;
    let apps = [];
    const load = async () => {
      const list = $('.list', w.body);
      try { apps = await api('/api/apps'); } catch (e) { if (isNoDocker(e)) return noDocker(list, load); throw e; }
      draw();
    };
    const draw = () => {
      const list = $('.list', w.body);
      if (!apps.length) { list.innerHTML = `<div class="quiet">${t('apps.none')}</div>`; return; }
      list.innerHTML = apps.map(a => {
        // stopped is a state, not an error: grey; all up green; some up amber with the count
        const pd = Pending.get('a:' + a.name);
        const st = pd ? ['inf pulse', Pending.label(pd)] : a.held ? ['warn', t('cmp.held')] : !a.running ? ['', t('stopped.c')] : a.running === a.total ? ['ok', t('st.running')] : ['warn', `${a.running}/${a.total}`];
        const on = a.running > 0, dis = pd ? 'disabled' : '';
        return `<div class="row" data-n="${esc(a.name)}">
          <span class="ico-sq" translate="no" style="color:${tileColor(a.name)};background:color-mix(in srgb,${tileColor(a.name)} 18%,transparent)">${tileIco({ name: a.name })}</span>
          <div class="grow"><div class="nm" translate="no">${esc(Settings.app(a.name).title || a.name)}</div><div class="sub">${t('type.' + a.type)} · v${a.version} · ${fmtDate(a.updated)}</div></div>
          <div class="ports hide-s w-ports">${portsHtml(a.name, a.ports)}</div>
          <div class="state hide-xs w-st"><span class="dot ${st[0]}"></span>${st[1]}</div>
          <div class="acts"><button class="btn ghost ib more" data-more aria-label="${t('more')}" title="${t('more')}">${icon('dots')}</button>
            <button class="btn ghost ib" data-a="settings" title="${t('ed.title')}">${icon('settings')}</button>
            ${a.type === 'container' ? '' : `<button class="btn ghost ib xtra" data-a="update" title="${t('app.update')}">${icon('upload')}</button>`}
            ${a.type === 'compose' ? `<button class="btn ghost ib" data-a="compose" title="${t('app.compose')}">${icon('code')}</button>` : ''}
            <button class="btn ghost ib" data-a="logs" title="${t('logs')}">${icon('logs')}</button>
            <button class="btn ghost ib xtra" data-a="files" title="${t('files')}">${icon('files')}</button>
            ${on ? `<button class="btn ghost ib" data-a="term" title="${t('terminal')}">${icon('term')}</button>` : ''}
            <button class="btn ghost ib" data-a="${on ? 'stop' : 'start'}" ${dis} title="${t(on ? 'stop' : 'start')}">${icon(on ? 'stop' : 'play')}</button>
            <button class="btn ghost ib xtra" data-a="restart" ${dis} title="${t('restart')}">${icon('restart')}</button>
            ${a.type !== 'container' && Node.list.length > 1 ? `<button class="btn ghost ib xtra" data-a="move" title="${t('mv.menu')}">${icon('server')}</button>` : ''}
            ${a.adopted ? `<button class="btn ghost ib xtra" data-a="release" title="${t('app.release')}">${icon('logout')}</button>` : ''}
            <button class="btn ghost ib danger xtra" data-a="rm" title="${t('delete')}">${icon('trash')}</button>
          </div></div>`;
      }).join('');
    };
    ref.onclick = safe(load);
    w.refresh = load; w.repaint = () => apps.length && draw();
    $('.list', w.body).onclick = safe(async e => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      const a = b.dataset.a;
      if (a === 'move') return moveDialog(b.closest('.row').dataset.n);
      await appAct(b.closest('.row').dataset.n, a, b);
    });
    await load(); w.poll(load, 6000);
  },
};
