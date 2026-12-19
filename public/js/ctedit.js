'use strict';
const ED_TABS = ['main', 'ports', 'storage', 'env', 'net', 'dev', 'res'];
const RESTART_OPTS = ['unless-stopped', 'always', 'on-failure', 'no'];
const CAPS = ['NET_ADMIN', 'NET_RAW', 'SYS_ADMIN', 'SYS_TIME', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_PTRACE', 'MKNOD', 'DAC_READ_SEARCH', 'NET_BIND_SERVICE'];
const DEV_PRESETS = [['/dev/dri', 'dev.gpu'], ['/dev/net/tun', 'dev.vpn'], ['/dev/ttyUSB0', 'dev.usb'], ['/dev/ttyACM0', 'dev.zigbee'], ['/dev/snd', 'dev.snd']];
const SECRET_RE = /pass|secret|token|key|pwd/i;
const AUTO_VOL_RE = /^[a-f0-9]{16,64}$/;
const clone = o => JSON.parse(JSON.stringify(o));
const userTZ = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

function pickFolder(start = '/') {
  return new Promise(res => {
    const d = dialog(t('ed.pick'), `<div class="pk-path mono" translate="no"></div><div class="pk-list"></div>`,
      { size: 'narrow', foot: `<button class="btn ghost" data-mk>${icon('folderPlus')}<span>${t('f.newdir')}</span></button><span class="grow"></span><button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('ed.choose')}</button>` });
    let cur = '/', out = null;
    const list = $('.pk-list', d.el);
    const go = safe(async p => {
      const r = await api('/api/files?path=' + encodeURIComponent(p));
      cur = r.path;
      $('.pk-path', d.el).textContent = cur;
      const dirs = r.entries.filter(e => e.dir);
      list.innerHTML = (cur !== '/' ? `<button class="pk-row" data-p="${esc(cur.split('/').slice(0, -1).join('/') || '/')}">${icon('up')}<span>..</span></button>` : '')
        + (dirs.length ? dirs.map(e => `<button class="pk-row" data-p="${esc(joinP(cur, e.name))}">${icon('files')}<span translate="no">${esc(e.name)}</span></button>`).join('') : `<div class="quiet">${t('none')}</div>`);
    });
    list.onclick = e => { const b = e.target.closest('[data-p]'); if (b) go(b.dataset.p); };
    $('[data-mk]', d.el).onclick = safe(async () => {
      const n = await ask(t('f.newdir')); if (!n) return;
      await api('/api/files/mkdir', { method: 'POST', body: { path: joinP(cur, n) } }); go(joinP(cur, n));
    });
    d.onclose = () => res(out);
    $('[data-ok]', d.el).onclick = () => { out = cur; d.close(); };
    $('[data-c]', d.el).onclick = d.close;
    go(start).then(() => { if (cur !== start && start !== '/') go('/'); });
  });
}

const Ed = {
  row(cells, del) { return `<div class="ed-row"><div class="ed-cell">${cells}</div><button class="btn ghost ib" data-del="${del}" title="${t('delete')}">${icon('x')}</button></div>`; },
  inp(path, val, ph = '', cls = '', extra = '') { return `<input class="in ${cls}" data-f="${path}" value="${esc(val)}" placeholder="${esc(ph)}" translate="no" spellcheck="false" ${extra}>`; },
  add(k, label, sug = [], extra = '') { return `<div class="ed-chips"><button class="btn" data-add="${k}">${icon('plus')}<span>${label}</span></button>${sug.length ? `<span class="ed-sep"></span><span class="t3">${t('ed.fromimg')}</span>${sug.join('')}` : ''}${extra}</div>`; },
  head(label) { return `<div class="ed-h">${label.startsWith('<') ? label : `<span>${label}</span>`}</div>`; },
};

Types.ctedit = {
  size: [860, 640],
  title: a => (a.startsWith('new') ? t('ed.new') : t('ed.title') + ' · ' + a.slice(2)), icon: 'settings',
  async mount(w) {
    const isNew = w.arg.startsWith('new');
    const exp = w.tool(`<button class="btn ghost" title="${t('ed.export.t')}">${icon('code')}<span class="hide-xs">Compose</span></button>`);
    const applyBtn = w.tool(`<button class="btn pri" disabled title="${t(isNew ? 'create' : 'apply')}">${icon(isNew ? 'play' : 'save')}<span class="hide-xs">${t(isNew ? 'create' : 'apply')}</span></button>`);
    w.body.innerHTML = `<div class="ed">
      <div class="ed-top"><span data-pick></span><span data-src></span><span class="grow"></span><span class="ed-dirty" hidden><span class="dot inf"></span>${t('ed.dirty')}<button class="btn ghost" data-reset>${t('ed.reset')}</button></span></div>
      <div class="ed-tabs" data-tabs></div>
      <div class="ed-body" data-body><div class="quiet">…</div></div></div>`;
    const body = $('[data-body]', w.body);
    let D = null, st = null, orig = '', tab = 'main', used = new Map(), group = [], vols = [], nets = [], shown = new Set();

    const dirty = () => JSON.stringify(st) !== orig;
    const host = () => st.network.mode === 'host';
    const tabs = Seg.make(ED_TABS.map(k => [k, t('ed.tab.' + k)]), tab, v => { tab = v; draw(); });
    $('[data-tabs]', w.body).append(tabs);
    const counts = () => {
      const n = { ports: st.ports.length, storage: st.volumes.length, env: st.env.length, dev: st.devices.length + st.capAdd.length + (st.privileged ? 1 : 0) };
      $$('button', tabs).forEach(b => { b.innerHTML = esc(t('ed.tab.' + b.dataset.v)) + (n[b.dataset.v] ? ` <span class="ed-n">${n[b.dataset.v]}</span>` : ''); });
      Seg.set(tabs, tab);
    };
    const mark = () => {
      const d = dirty();
      $('.ed-dirty', w.body).hidden = !d || isNew;
      applyBtn.disabled = !(isNew ? st.image : d);
      w.title((isNew ? t('ed.new') : t('ed.title') + ' · ' + (st.name || '')) + (d && !isNew ? ' •' : ''));
      counts();
    };
    const setPath = (p, v) => { const k = p.split('.'); let o = st; for (let i = 0; i < k.length - 1; i++) o = o[k[i]]; o[k[k.length - 1]] = v; };

    const portBusy = p => (p.host && !p.host.includes('-') && used.get(`${p.host}/${p.proto}`)) || '';
    const panels = {
      main() {
        const img = D.image || {};
        return `<div class="ed-grid">
          <label class="field"><span>${t('f.image')}</span>${D.source.build ? `<input class="in" disabled value="${esc(t('ed.build'))}">` : Ed.inp('image', st.image, 'nginx:alpine')}</label>
          <label class="field"><span>${t('f.name')}</span>${Ed.inp('name', st.name, isNew ? 'my-app' : '')}</label></div>
          ${isNew ? `<div class="ed-img" data-imgstate></div>` : ''}
          <div class="field"><span>${t('f.restart')}</span><div data-restart></div></div>
          <label class="field"><span>${t('f.cmd')}</span>${Ed.inp('command', st.command, img.cmd || t('ed.default'), 'mono')}</label>
          <details class="more" ${st.entrypoint || st.hostname || st.user ? 'open' : ''}><summary>${icon('chevron')}${t('ed.adv')}</summary><div class="ed-grid three">
            <label class="field"><span>${t('ed.entry')}</span>${Ed.inp('entrypoint', st.entrypoint, img.entrypoint || t('ed.default'), 'mono')}</label>
            <label class="field"><span>${t('ed.host')}</span>${Ed.inp('hostname', st.hostname, t('ed.default'))}</label>
            <label class="field"><span>${t('ed.user')}</span>${Ed.inp('user', st.user, img.user || t('ed.default'), 'mono')}</label></div></details>`;
      },
      ports() {
        if (host()) return `<div class="quiet">${t('ed.hostnet')}</div>`;
        const have = new Set(st.ports.map(p => p.container + '/' + p.proto));
        const sug = ((D.image || {}).ports || []).filter(p => !have.has(p.container + '/' + p.proto)).map(p => `<button class="chip ed-chip" data-sug-port="${p.container}/${p.proto}">${icon('plus')}${p.container}${p.proto === 'udp' ? '/udp' : ''}</button>`);
        return (st.ports.length ? Ed.head(`<span class="ed-cols p"><span>${t('ed.hostport')}</span><span></span><span>${t('ed.ctport')}</span><span>${t('ed.proto')}</span></span>`) : '')
          + (st.ports.length ? st.ports.map((p, i) => Ed.row(`<span class="ed-cols p">${Ed.inp(`ports.${i}.host`, p.host, '8080', 'num', 'inputmode="numeric"')}<span class="ed-arr">→</span>${Ed.inp(`ports.${i}.container`, p.container, '80', 'num', 'inputmode="numeric"')}
              <select class="in" data-f="ports.${i}.proto"><option ${p.proto === 'tcp' ? 'selected' : ''}>tcp</option><option ${p.proto === 'udp' ? 'selected' : ''}>udp</option></select></span>
              <span class="ed-warn" data-busy="${i}">${portBusy(p) ? t('ed.busy', { n: portBusy(p) }) : ''}</span>`, `ports.${i}`)).join('') : '')
          + Ed.add('ports', t('ed.addport'), sug);
      },
      storage() {
        const have = new Set(st.volumes.map(v => v.target));
        const sug = ((D.image || {}).volumes || []).filter(v => !have.has(v)).map(v => `<button class="chip ed-chip mono" data-sug-vol="${esc(v)}">${icon('plus')}${esc(v)}</button>`);
        return (st.volumes.length ? Ed.head(`<span class="ed-cols v"><span>${t('ed.src')}</span><span></span><span>${t('ed.dst')}</span><span>RO</span></span>`) : '')
          + (st.volumes.length ? st.volumes.map((v, i) => Ed.row(`<span class="ed-cols v"><span class="ed-src">${AUTO_VOL_RE.test(v.source) ? `<span class="in ed-auto" title="${esc(v.source)}">${t('ed.autovol')}</span>` : Ed.inp(`volumes.${i}.source`, v.source, '/srv/data', 'mono', 'list="ed-vols"')}
              <button class="btn ghost ib" data-pick-dir="${i}" title="${t('ed.pick')}">${icon('files')}</button></span><span class="ed-arr">→</span>${Ed.inp(`volumes.${i}.target`, v.target, '/data', 'mono')}
              <input type="checkbox" class="sw" data-f="volumes.${i}.ro" ${v.ro ? 'checked' : ''} title="${t('ed.ro')}" aria-label="${t('ed.ro')}"></span>`, `volumes.${i}`)).join('') : '')
          + Ed.add('volumes', t('ed.addvol'), sug) + `<datalist id="ed-vols">${vols.map(v => `<option value="${esc(v.name)}">`).join('')}</datalist>`;
      },
      env() {
        const keys = new Set(st.env.map(e => e.key));
        const quick = [['TZ', userTZ()], ['PUID', '1000'], ['PGID', '1000']].filter(([k]) => !keys.has(k)).map(([k, v]) => `<button class="chip ed-chip" data-sug-env="${k}" data-v="${esc(v)}">${icon('plus')}${k}</button>`);
        const imgEnv = ((D.image || {}).env || []).filter(e => !keys.has(e.key));
        return (st.env.length ? Ed.head(`<span class="ed-cols e"><span>${t('ed.key')}</span><span></span><span>${t('ed.val')}</span></span>`) : '')
          + (st.env.length ? st.env.map((e, i) => {
            const secret = SECRET_RE.test(e.key) && !shown.has(i);
            return Ed.row(`<span class="ed-cols e">${Ed.inp(`env.${i}.key`, e.key, 'KEY', 'mono')}<span class="ed-arr">=</span><span class="ed-val">${Ed.inp(`env.${i}.value`, e.value, '', 'mono', secret ? 'type="password" autocomplete="off"' : '')}${SECRET_RE.test(e.key) ? `<button class="btn ghost ib" data-eye="${i}" title="${t(secret ? 'login.show' : 'login.hide')}">${icon(secret ? 'eye' : 'eyeOff')}</button>` : ''}</span></span>`, `env.${i}`);
          }).join('') : '')
          + Ed.add('env', t('ed.addenv'), [], `${quick.length ? `<span class="ed-sep"></span>${quick.join('')}` : ''}<span class="grow"></span><button class="btn ghost" data-paste-env>${icon('filePlus')}<span>${t('ed.paste')}</span></button>`)
          + (imgEnv.length ? `<details class="more ed-imgenv"><summary>${icon('chevron')}${t('ed.fromimg')} · ${imgEnv.length}</summary><div>${imgEnv.map(e => `<button class="ed-kv" data-over-env="${esc(e.key)}" data-v="${esc(e.value)}"><span class="mono" translate="no">${esc(e.key)}</span><span class="mono t3" translate="no">${esc(e.value)}</span>${icon('pencil')}</button>`).join('')}</div></details>` : '');
      },
      net() {
        const n = st.network;
        if (n.mode === 'container') return `<div class="quiet">${t('ed.net.container', { n: n.container })}</div>`;
        const opts = [...(D.source.kind === 'compose-app' ? [['default', t('ed.net.default')]] : []), ['bridge', t('ed.net.bridge')], ['host', 'Host'], ['none', t('ed.net.none')], ['custom', t('ed.net.custom')]];
        const list = [...new Set([...nets.map(x => x.name), ...n.networks])];
        return `<div data-netmode></div>` + (n.mode === 'custom' ? (list.length ? `<div class="ed-nets">${list.map(x => `<label class="ed-check"><input type="checkbox" data-net="${esc(x)}" ${n.networks.includes(x) ? 'checked' : ''}><span class="mono" translate="no">${esc(x)}</span></label>`).join('')}</div>` : `<div class="ed-empty">${t('ed.nonets')}</div>`) : '');
      },
      dev() {
        const caps = [...new Set([...CAPS, ...st.capAdd])];
        const haveDev = new Set(st.devices.map(d => d.host));
        return `<label class="set-row ed-priv"><span>${t('ed.priv')}</span><input type="checkbox" class="sw" data-f="privileged" ${st.privileged ? 'checked' : ''}></label>`
          + Ed.head(t('ed.devs'))
          + (st.devices.length ? st.devices.map((d, i) => Ed.row(`<span class="ed-cols e">${Ed.inp(`devices.${i}.host`, d.host, '/dev/…', 'mono')}<span class="ed-arr">→</span>${Ed.inp(`devices.${i}.container`, d.container, d.host || '/dev/…', 'mono')}</span>`, `devices.${i}`)).join('') : '')
          + Ed.add('devices', t('ed.adddev'), [], `<span class="ed-sep"></span>${DEV_PRESETS.filter(([p]) => !haveDev.has(p)).map(([p, k]) => `<button class="chip ed-chip" data-sug-dev="${p}" title="${p}">${icon('plus')}${t(k)}</button>`).join('')}`)
          + `<div class="ed-h"><span>${t('ed.caps')}</span></div><div class="ed-caps ${st.privileged ? 'dim' : ''}">${caps.map(c => `<label class="ed-check"><input type="checkbox" data-cap="${c}" ${st.capAdd.includes(c) ? 'checked' : ''}><span>${esc(I18N.uk['cap.' + c] ? t('cap.' + c) : c)}</span><span class="t4 mono">${c}</span></label>`).join('')}</div>`;
      },
      res() {
        const cores = D.hints.cores || 1, memMB = Math.round((st.memory || 0) / 2 ** 20);
        return `<div class="ed-grid">
          <div class="field"><span>${t('ed.mem')}</span><div class="ed-unit">${Ed.inp('memMB', memMB || '', t('ed.nolimit'), 'num', 'type="number" min="0" step="64" data-mem')}<span class="t3">MB</span></div><span class="t4 ed-hint">${t('ed.of', { n: fmtB(D.hints.mem) })}</span></div>
          <div class="field"><span>${t('ed.cpu')}</span><div class="ed-unit">${Ed.inp('cpus', st.cpus || '', t('ed.nolimit'), 'num', `type="number" min="0" max="${cores}" step="0.5" data-cpu`)}<span class="t3">${t('cores')}</span></div><span class="t4 ed-hint">${t('ed.of', { n: cores })}</span></div></div>`;
      },
    };

    const draw = () => {
      if (!st) return;
      body.innerHTML = `<div class="ed-panel" data-tab="${tab}">${panels[tab]()}</div>`;
      const rs = $('[data-restart]', body);
      if (rs) rs.append(Seg.make(RESTART_OPTS.map(k => [k, t('rs.' + k)]), st.restart, v => { st.restart = v; mark(); }));
      const nm = $('[data-netmode]', body);
      if (nm) nm.append(Seg.make([...(D.source.kind === 'compose-app' ? [['default', t('ed.net.default')]] : []), ['bridge', t('ed.net.bridge')], ['host', 'Host'], ['none', t('ed.net.none')], ['custom', t('ed.net.custom')]], st.network.mode, v => { st.network.mode = v; draw(); mark(); }));
      if (isNew) imgState();
      mark();
    };

    const imgState = async () => {
      const el = $('[data-imgstate]', body); if (!el) return;
      if (!st.image) { el.innerHTML = ''; return; }
      if (D.image && D.image.ref === st.image) { el.innerHTML = D.image.local ? `<span class="state"><span class="dot ok"></span>${t('ed.imgok')}</span>` : `<span class="state"><span class="dot warn"></span>${t('ed.imgmissing')}</span><button class="btn" data-pull>${icon('download')}<span>${t('ed.loadimg')}</span></button>`; return; }
      try { D.image = { ref: st.image, ...(await api('/api/image-info?ref=' + encodeURIComponent(st.image))) }; } catch { D.image = { ref: st.image, local: false }; }
      if ($('[data-imgstate]', body) === el) imgState();
    };

    const load = async () => {
      if (isNew) {
        D = { spec: null, image: null, source: { kind: 'new' }, hints: { cores: 0, mem: 0, appsDir: '' } };
        const sys = await api('/api/system').catch(() => ({}));
        D.hints = { cores: sys.cpus || 1, mem: (sys.mem || {}).total || 0, appsDir: '' };
        st = { name: '', image: w.arg.slice(4), restart: 'unless-stopped', command: '', entrypoint: '', hostname: '', user: '', ports: [], volumes: [], env: [], network: { mode: 'bridge', networks: [], container: '' }, devices: [], privileged: false, capAdd: [], memory: 0, cpus: 0 };
        orig = JSON.stringify(st);
      } else {
        const kind = w.arg[0], ref = w.arg.slice(2);
        const all = await api('/api/containers');
        if (kind === 'n') group = all.filter(c => c.Names[0] === '/' + ref);
        else {
          const apps = kind === 'a' ? await api('/api/apps') : [];
          const app = apps.find(a => a.name === ref);
          group = app ? all.filter(c => app.ids.includes(c.Id)) : all.filter(c => (c.Labels || {})['com.docker.compose.project'] === ref);
        }
        if (!group.length) { body.innerHTML = `<div class="quiet">${t('e.app_not_found')}</div>`; return; }
        const cur = group.find(c => c.Id === w.sel) || group[0];
        w.sel = cur.Id;
        D = await api(`/api/containers/${cur.Id}/spec`);
        st = clone(D.spec); orig = JSON.stringify(st);
        used = new Map();
        for (const c of all) if (c.Id !== cur.Id) for (const p of c.Ports) if (p.PublicPort) used.set(`${p.PublicPort}/${p.Type}`, ctName(c));
      }
      [vols, nets] = await Promise.all([api('/api/volumes').catch(() => []), api('/api/networks').catch(() => [])]);
      const pick = $('[data-pick]', w.body);
      pick.innerHTML = group.length > 1 ? `<select class="in sm ed-svc">${group.map(c => `<option value="${c.Id}" ${c.Id === w.sel ? 'selected' : ''}>${esc(ctService(c))}</option>`).join('')}</select>` : '';
      const sel = $('select', pick);
      if (sel) sel.onchange = safe(async () => { if (dirty() && !await confirmBox(t('ed.discard'), { okText: t('ed.reset') })) { sel.value = w.sel; return; } w.sel = sel.value; await load(); });
      const k = D.source.kind;
      $('.ed-top', w.body).hidden = isNew;
      $('[data-src]', w.body).innerHTML = k === 'compose-app' ? `<span class="chip">${icon('apps')}<span translate="no">${esc(D.source.app)}</span> · compose</span>`
        : k === 'compose' ? `<span class="chip warn" title="${t('ed.ext.t')}">${icon('code')}${t('ed.ext')}</span><button class="btn ghost" data-adopt-stack="${esc(D.source.project)}">${icon('link')}<span>${t('ed.adopt')}</span></button>`
        : k === 'container' && D.source.app ? `<span class="chip">${icon('apps')}<span translate="no">${esc(D.source.app)}</span></span>`
        : k === 'container' ? `<button class="btn ghost" data-adopt-ct>${icon('link')}<span>${t('ed.adopt')}</span></button>` : '';
      draw();
    };

    w.body.addEventListener('input', e => {
      const f = e.target.dataset.f; if (!f || !st) return;
      if (e.target.dataset.mem != null) st.memory = Math.max(0, +e.target.value || 0) * 2 ** 20;
      else if (e.target.dataset.cpu != null) st.cpus = Math.max(0, +e.target.value || 0);
      else setPath(f, e.target.type === 'checkbox' ? e.target.checked : e.target.value);
      const m = f.match(/^ports\.(\d+)/);
      if (m) { const b = $(`[data-busy="${m[1]}"]`, body), who = portBusy(st.ports[+m[1]]); if (b) b.textContent = who ? t('ed.busy', { n: who }) : ''; }
      if (f === 'privileged') $('.ed-caps', body).classList.toggle('dim', st.privileged);
      if (f === 'image' && isNew) { clearTimeout(w.imgT); w.imgT = setTimeout(imgState, 500); }
      if (/^env\.\d+\.key$/.test(f) && SECRET_RE.test(e.target.value) !== SECRET_RE.test(e.target.defaultValue)) { e.target.defaultValue = e.target.value; }
      mark();
    });
    w.body.addEventListener('change', e => {
      if (!st) return;
      if (e.target.dataset.net) { const n = e.target.dataset.net; st.network.networks = e.target.checked ? [...st.network.networks, n] : st.network.networks.filter(x => x !== n); mark(); }
      if (e.target.dataset.cap) { const c = e.target.dataset.cap; st.capAdd = e.target.checked ? [...st.capAdd, c] : st.capAdd.filter(x => x !== c); mark(); }
      if (e.target.dataset.f && e.target.tagName === 'SELECT') { setPath(e.target.dataset.f, e.target.value); mark(); }
    });
    w.body.addEventListener('click', safe(async e => {
      const b = e.target.closest('button'); if (!b || !st) return;
      const ds = b.dataset;
      const NEW = { ports: () => ({ ip: '', host: '', container: '', proto: 'tcp' }), volumes: () => ({ source: '', target: '', ro: false }), env: () => ({ key: '', value: '' }), devices: () => ({ host: '', container: '' }) };
      const focusLast = sel => requestAnimationFrame(() => { const r = $$('.ed-row', body).pop(), x = r && $(sel, r); if (x) x.focus(); });
      if (ds.add) { st[ds.add].push(NEW[ds.add]()); draw(); focusLast('input:not([type=checkbox])'); return; }
      if (ds.del) { const [k, i] = ds.del.split('.'); st[k].splice(+i, 1); shown.clear(); draw(); return; }
      if (ds.sugPort) { const [c, proto] = ds.sugPort.split('/'); const hp = used.has(`${c}/${proto}`) ? '' : c; st.ports.push({ ip: '', host: hp, container: c, proto }); draw(); if (!hp) focusLast('[data-f$=".host"]'); return; }
      if (ds.sugVol) { const base = D.hints.appsDir ? `${D.hints.appsDir}/${(D.source.app || st.name || 'app').toLowerCase()}` : ''; st.volumes.push({ source: base ? `${base}/${ds.sugVol.split('/').filter(Boolean).pop() || 'data'}` : '', target: ds.sugVol, ro: false }); draw(); return; }
      if (ds.sugEnv) { st.env.push({ key: ds.sugEnv, value: ds.v }); draw(); return; }
      if (ds.overEnv) { st.env.push({ key: ds.overEnv, value: ds.v }); draw(); focusLast('[data-f$=".value"]'); return; }
      if (ds.sugDev) { st.devices.push({ host: ds.sugDev, container: ds.sugDev }); draw(); return; }
      if (ds.eye) { const i = +ds.eye; shown.has(i) ? shown.delete(i) : shown.add(i); draw(); return; }
      if (ds.pickDir != null) { const i = +ds.pickDir, cur = st.volumes[i].source; const p = await pickFolder(cur && cur.startsWith('/') ? cur : '/'); if (p) { st.volumes[i].source = p; draw(); } return; }
      if (ds.pasteEnv != null) {
        const d = dialog(t('ed.paste'), `<textarea class="in code" rows="10" translate="no" placeholder="KEY=value"></textarea>`, { foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('add')}</button>` });
        const ta = $('textarea', d.el); ta.focus();
        $('[data-c]', d.el).onclick = d.close;
        $('[data-ok]', d.el).onclick = () => {
          for (const line of ta.value.split('\n')) {
            const m = line.replace(/^\s*export\s+/, '').match(/^\s*([^#=\s][^=\s]*)\s*=\s*(.*)$/);
            if (!m) continue;
            const v = m[2].replace(/^(["'])(.*)\1$/, '$2'), ex = st.env.find(e => e.key === m[1]);
            if (ex) ex.value = v; else st.env.push({ key: m[1], value: v });
          }
          d.close(); draw();
        };
        return;
      }
      if (ds.pull != null) {
        b.disabled = true; b.classList.add('busy');
        try { D.image = { ref: st.image, ...(await api('/api/image-info/pull', { method: 'POST', body: { ref: st.image } })) }; } finally { b.disabled = false; b.classList.remove('busy'); }
        draw(); return;
      }
      if (ds.reset != null) { st = JSON.parse(orig); shown.clear(); draw(); return; }
      if (ds.adoptStack) { await adoptOne('stack', ds.adoptStack); return load(); }
      if (ds.adoptCt != null) { await adoptOne('container', w.sel, st.name); return load(); }
    }));

    exp.onclick = safe(async () => {
      const r = await api('/api/spec/compose', { method: 'POST', body: { spec: st } });
      const d = dialog('compose.yml', `<pre class="log" translate="no"></pre>`, { size: 'wide', foot: `<button class="btn" data-c>${t('close')}</button><button class="btn pri" data-cp>${icon('copy')}<span>${t('ed.copy')}</span></button>` });
      $('pre', d.el).textContent = r.yaml;
      $('[data-c]', d.el).onclick = d.close;
      $('[data-cp]', d.el).onclick = safe(async () => { await copyText(r.yaml); toast(t('ed.copied')); });
    });

    const send = async force => {
      const q = force ? '?force=1' : '';
      try {
        return isNew ? await api('/api/containers' + q, { method: 'POST', body: { spec: st } }) : await api(`/api/containers/${w.sel}/spec${q}`, { method: 'PUT', body: { spec: st } });
      } catch (e) {
        const m = /^port_busy:(\d+):(.+)$/.exec(e.message);
        if (!m || force) throw e;
        if (!await confirmBox(t('ed.busy.q', { p: m[1], n: m[2] }), { okText: t('ed.force') })) return null;
        return send(true);
      }
    };
    applyBtn.onclick = safe(async () => {
      if (!isNew && !await confirmBox(t(D.source.kind === 'compose-app' ? 'ed.qc' : 'ed.q'), { okText: t('apply') })) return;
      applyBtn.disabled = true; applyBtn.classList.add('busy');
      try {
        const r = await send(false); if (!r) return;
        const name = st.name || r.name || '';
        const j = await jobDialog(r.job, isNew ? t('ed.new') : t('ed.title') + ' · ' + name);
        refreshAll();
        if (j.status !== 'done') return;
        toast(t(isNew ? 'ed.created' : 'ed.saved', { n: name || st.image }));
        if (isNew) { WS.close(w); WS.open('containers'); return; }
        if (w.arg[0] === 'n' && name && w.arg !== 'n:' + name) { WS.close(w); WS.open('ctedit', 'n:' + name); return; }
        w.sel = null;
        await sleep(300); await load();
      } finally { applyBtn.classList.remove('busy'); mark(); }
    });
    w.refresh = async () => { if (!dirty()) await load(); };
    await load();
  },
};

async function adoptOne(kind, ref, name) {
  const r = await api('/api/apps/adopt', { method: 'POST', body: { kind, ref, name } });
  if (name && r.name !== name && Settings.s.apps[name]) Settings.setApp(r.name, Settings.app(name));
  toast(t('ad.done', { n: r.name }));
  refreshAll();
  return r;
}

function adoptDialog() {
  const d = dialog(t('ad.title'), `<div class="ad-list"><div class="quiet">…</div></div>`,
    { size: 'wide', foot: `<span class="grow" data-msg></span><button class="btn lg" data-c>${t('cancel')}</button><button class="btn pri lg" data-ok disabled>${t('ad.go', { n: 0 })}</button>` });
  const list = $('.ad-list', d.el), ok = $('[data-ok]', d.el);
  $('[data-c]', d.el).onclick = d.close;
  const count = () => { const n = $$('input[data-k]:checked', list).length; ok.disabled = !n; ok.textContent = t('ad.go', { n }); };
  safe(async () => {
    const c = await api('/api/apps/candidates');
    const stacks = c.stacks.map(s => {
      const bad = s.taken ? t('ad.taken') : s.problem === 'bad_app_name' ? t('e.bad_app_name') : '';
      const note = !bad && s.problem ? t('ad.group') : '';
      return `<label class="ad-row ${bad ? 'off' : ''}"><input type="checkbox" class="ad-cb" data-k="stack" data-ref="${esc(s.project)}" ${bad ? 'disabled' : ''}>
        <span class="ico-sq">${icon('code')}</span><span class="grow"><span class="nm" translate="no">${esc(s.project)}</span><span class="sub" translate="no">${bad ? `<span class="t-warn">${esc(bad)}</span>` : note ? esc(note) : esc(s.files[0] || '')}</span></span>
        <span class="state"><span class="dot ${s.running === s.containers.length ? 'ok' : s.running ? 'warn' : 'err'}"></span>${s.running}/${s.containers.length}</span></label>`;
    });
    const cts = c.containers.map(x => `<label class="ad-row ${x.taken ? 'off' : ''}"><input type="checkbox" class="ad-cb" data-k="container" data-ref="${x.id}" data-name="${esc(x.name)}" ${x.taken ? 'disabled' : ''}>
        <span class="ico-sq">${icon('containers')}</span><span class="grow"><span class="nm" translate="no">${esc(x.name)}</span><span class="sub" translate="no">${x.taken ? `<span class="t-warn">${t('ad.taken')}</span>` : esc(shortImg(x.image))}</span></span>
        <span class="state"><span class="dot ${stateDot(x.state)}"></span>${t('st.' + x.state) || esc(x.state)}</span></label>`);
    list.innerHTML = !stacks.length && !cts.length ? `<div class="quiet">${t('ad.none')}</div>`
      : (stacks.length ? `<div class="ed-h"><span>${t('ad.stacks')}</span></div>${stacks.join('')}` : '') + (cts.length ? `<div class="ed-h"><span>${t('ad.cts')}</span></div>${cts.join('')}` : '');
    list.onchange = count;
  })();
  ok.onclick = safe(async () => {
    ok.disabled = true;
    const picked = $$('input[data-k]:checked', list);
    let n = 0;
    for (const cb of picked) {
      try {
        const r = await api('/api/apps/adopt', { method: 'POST', body: { kind: cb.dataset.k, ref: cb.dataset.ref } });
        const old = cb.dataset.name;
        if (old && r.name !== old && Settings.s.apps[old]) Settings.setApp(r.name, Settings.app(old));
        n++;
      } catch (e) { toast(`${cb.dataset.name || cb.dataset.ref}: ${errText(e)}`, 'err'); }
    }
    d.close(); refreshAll();
    if (n) { toast(t('ad.done', { n })); WS.open('apps'); }
  });
}
