'use strict';
const ST_TYPES = ['nfs', 'smb', 'folder'];
const stAddr = s => (s.type === 'nfs' ? `${s.host}:${s.path.startsWith('/') ? s.path : '/' + s.path}` : s.type === 'smb' ? `//${s.host}/${s.path.replace(/^\/+/, '')}` : s.path);
const nodeLabel = id => (id === 'local' ? (Node.get('local').name || location.hostname) : (Node.get(id).name || id));
const fmtWhenSt = ms => (ms ? fmtDate(ms) : '');
const Storages = {
  list: [],
  async load() { this.list = await api('/api/storage').catch(() => this.list); return this.list; },
};

function storageDialog(st) {
  return new Promise(resolve => {
    const cur = st ? { ...st } : { type: 'nfs', name: '', host: '', path: '', user: '', pass: '', domain: '', opts: '', volume: '', machines: [] };
    const machines = Node.list.length ? Node.list : [{ id: 'local', local: true, name: location.hostname, online: true }];
    const d = dialog(t('st.edit'), `<div class="st-form">
      <div data-type></div>
      <label class="field"><span>${t('st.f.name')}</span><input class="in" data-f="name" translate="no"></label>
      <div class="st-row" data-net><label class="field"><span>${t('st.f.host')}</span><input class="in" data-f="host" placeholder="192.168.1.20" spellcheck="false" translate="no"></label>
        <label class="field"><span data-pl></span><input class="in" data-f="path" spellcheck="false" translate="no"></label></div>
      <label class="field" data-only="folder"><span>${t('st.f.folder')}</span><input class="in" data-f="fpath" placeholder="/mnt/nas" spellcheck="false" translate="no"></label>
      <div class="st-row" data-only="smb"><label class="field"><span>${t('st.f.user')}</span><input class="in" data-f="user" autocomplete="off" translate="no"></label>
        <label class="field"><span>${t('st.f.pass')}</span><input class="in" type="password" data-f="pass" autocomplete="new-password"></label></div>
      <button class="btn ghost st-more" data-more type="button">${icon('chevron')}<span>${t('st.f.more')}</span></button>
      <div class="st-adv" hidden>
        <label class="field" data-only="smb"><span>${t('st.f.domain')}</span><input class="in" data-f="domain" translate="no"></label>
        <label class="field" data-net-only><span>${t('st.f.opts')}</span><input class="in mono" data-f="opts" spellcheck="false" translate="no"></label>
      </div>
      <div class="st-vol"><div class="st-vol-h"><span class="t3">${t('st.f.machines')}</span><input class="in sm st-vname mono" data-f="volume" placeholder="nas" translate="no" title="${t('st.f.volume')}"></div>
        <div class="st-chips" data-machines>${machines.map(n => `<button type="button" class="chip ed-chip" data-m="${esc(n.id)}" translate="no">${esc(n.local ? n.name || location.hostname : n.name)}</button>`).join('')}</div></div>
      <div class="st-test" data-res hidden></div></div>`,
    { size: 'narrow', foot: `<button class="btn" data-test>${icon('check')}<span>${t('st.test')}</span></button><span class="grow"></span><button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('save')}</button>` });
    const el = d.el, f = k => $(`[data-f="${k}"]`, el), res = $('[data-res]', el);
    let type = cur.type;
    for (const k of ['name', 'host', 'user', 'domain', 'opts', 'volume']) f(k).value = cur[k] || '';
    if (cur.type === 'folder') f('fpath').value = cur.path; else f('path').value = cur.path;
    if (cur.pass) f('pass').placeholder = '••••••••';
    const sel = new Set(cur.machines || []);
    const paint = () => {
      $$('[data-only]', el).forEach(x => { x.hidden = x.dataset.only !== type; });
      $('[data-net]', el).hidden = type === 'folder';
      $$('[data-net-only]', el).forEach(x => { x.hidden = type === 'folder'; });
      $('[data-more]', el).hidden = type === 'folder';
      if (type === 'folder') $('.st-adv', el).hidden = true;
      $('[data-pl]', el).textContent = t(type === 'smb' ? 'st.f.share' : 'st.f.export');
      f('path').placeholder = type === 'smb' ? 'media' : '/volume1/media';
      $$('[data-m]', el).forEach(b => { const off = type === 'folder' && b.dataset.m !== 'local'; b.disabled = off; b.classList.toggle('on', sel.has(b.dataset.m) && !off); });
    };
    $('[data-type]', el).append(Seg.make(ST_TYPES.map(k => [k, t('st.t.' + k)]), type, v => { type = v; res.hidden = true; paint(); }));
    $('[data-machines]', el).onclick = e => { const b = e.target.closest('[data-m]'); if (!b || b.disabled) return; sel.has(b.dataset.m) ? sel.delete(b.dataset.m) : sel.add(b.dataset.m); paint(); };
    $('[data-more]', el).onclick = e => { const a = $('.st-adv', el); a.hidden = !a.hidden; e.currentTarget.classList.toggle('open', !a.hidden); };
    const body = () => ({ id: cur.id, type, name: f('name').value.trim(), host: f('host').value.trim(), path: type === 'folder' ? f('fpath').value.trim() : f('path').value.trim(), user: f('user').value.trim(), pass: f('pass').value || (cur.pass ? '__keep__' : ''), domain: f('domain').value.trim(), opts: f('opts').value.trim(), volume: f('volume').value.trim(), machines: [...sel].filter(id => type !== 'folder' || id === 'local') });
    const show = (ok, text) => { res.hidden = false; res.className = 'st-test ' + (ok ? 'ok' : 'err'); res.innerHTML = `<span class="dot ${ok ? 'ok' : 'err'}"></span><span></span>`; res.lastChild.textContent = text; };
    $('[data-test]', el).onclick = async e => {
      const b = e.currentTarget; b.classList.add('busy'); b.disabled = true;
      try { const r = await api('/api/storage/test', { method: 'POST', body: body() }); show(true, t('st.tested', { f: fmtB(r.free), t: fmtB(r.total) }) + (r.writable === false ? ` · ${t('st.ro')}` : '')); }
      catch (er) { show(false, errText(er)); } finally { b.classList.remove('busy'); b.disabled = false; }
    };
    let out = null;
    $('[data-c]', el).onclick = d.close;
    d.onclose = () => resolve(out);
    $('[data-ok]', el).onclick = async e => {
      const b = e.currentTarget; b.classList.add('busy'); b.disabled = true;
      try { out = await api(cur.id ? `/api/storage/${cur.id}` : '/api/storage', { method: cur.id ? 'PUT' : 'POST', body: body() }); d.close(); }
      catch (er) { show(false, errText(er)); } finally { b.classList.remove('busy'); b.disabled = false; }
    };
    paint();
    (cur.id ? f('name') : f('host')).focus();
  });
}

const StPage = {
  async st(w, box) {
    const draw = () => {
      const L = Storages.list;
      box.innerHTML = `<div class="mo-tbl-bar"><span class="grow"></span><button class="btn pri" data-add>${icon('plus')}<span>${t('st.add')}</span></button></div>`
        + (L.length ? `<div class="st-cards">${L.map(s => {
          const S = s.status || {}, used = S.total ? (S.total - S.free) / S.total * 100 : 0;
          const vols = Object.entries(S.volumes || {});
          return `<section class="mo-panel st-card" data-id="${esc(s.id)}"><header><span class="ico-sq">${icon('storage')}</span><span class="grow st-h"><b translate="no">${esc(s.name)}</b><span class="t3 mono ell" translate="no">${esc(stAddr(s))}</span></span><span class="chip">${esc(t('st.t.' + s.type))}</span></header>
            <div class="st-b">${S.ok ? `<div class="st-space"><span class="mo-bar1 ${used > 90 ? 'lv2' : used > 80 ? 'lv1' : ''}"><i style="width:${used.toFixed(1)}%"></i></span><span class="t3 num">${t('st.free', { f: fmtB(S.free), t: fmtB(S.total) })}</span></div>` : `<div class="t-err">${esc(errText({ message: S.error || 'storage_error' }))}</div>`}
              ${vols.length ? `<div class="st-vols"><span class="t4 mono" translate="no">${esc(t('st.vol', { v: s.volume }))}</span>${vols.map(([id, v]) => `<span class="chip ${v.ok ? 'ok' : 'err'}" title="${esc(v.ok ? '' : errText({ message: v.error }))}" translate="no">${esc(nodeLabel(id))}</span>`).join('')}</div>` : ''}</div>
            <div class="st-a"><button class="btn" data-open ${S.ok ? '' : 'disabled'}>${icon('files')}<span>${t('st.open')}</span></button><span class="grow"></span><button class="btn ghost ib" data-menu title="${t('more')}">${icon('dots')}</button></div></section>`;
        }).join('')}</div>` : `<div class="mo-empty"><span class="t3">${t('st.empty')}</span></div>`);
    };
    box.onclick = safe(async e => {
      if (e.target.closest('[data-add]')) { if (await storageDialog()) { await Storages.load(); draw(); } return; }
      const card = e.target.closest('[data-id]'); if (!card) return;
      const s = Storages.list.find(x => x.id === card.dataset.id);
      if (e.target.closest('[data-open]')) return openPlace({ storage: s.id });
      const mb = e.target.closest('[data-menu]');
      if (mb) menu(mb, [
        { label: t('st.change'), icon: 'pencil', run: safe(async () => { if (await storageDialog(s)) { await Storages.load(); draw(); } }) },
        { label: t('st.remount'), icon: 'refresh', run: safe(async () => { await api(`/api/storage/${s.id}/remount`, { method: 'POST' }); await Storages.load(); draw(); }) },
        '-', { label: t('st.remove'), icon: 'trash', run: safe(async () => {
          if (!(await confirmBox(t('st.remove.q', { n: s.name }), { okText: t('st.remove') }))) return;
          await api(`/api/storage/${s.id}`, { method: 'DELETE' }); await Storages.load(); draw();
        }) }]);
    });
    box.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    await Storages.load();
    draw();
  },

  async bk(w, box) {
    let jobs = [];
    const sched = j => { const s = j.schedule; return s.type === 'hours' ? t('bk.every', { n: s.every }) : s.type === 'daily' ? t('bk.at', { t: s.time }) : s.type === 'weekly' ? t('bk.weekly', { d: t('wd.' + s.day), t: s.time }) : t('bk.manual'); };
    const dest = j => (j.dest.storage ? (Storages.list.find(s => s.id === j.dest.storage) || {}).name || '—' : t('bk.local'));
    const what = j => j.items.map(i => `<span class="chip" translate="no">${i.kind === 'app' ? icon('apps') : i.kind === 'folder' ? icon('files') : icon('settings')}${esc(i.kind === 'app' ? i.name : i.kind === 'folder' ? i.path : t('bk.solipos'))}${i.node && i.node !== 'local' ? ` <span class="t4">${esc(nodeLabel(i.node))}</span>` : ''}</span>`).join('');
    const draw = () => {
      box.innerHTML = `<div class="mo-tbl-bar"><span class="grow"></span><button class="btn pri" data-add>${icon('plus')}<span>${t('bk.new')}</span></button></div>`
        + (jobs.length ? `<div class="bk-list">${jobs.map(j => `<section class="mo-panel bk-job" data-id="${esc(j.id)}"><header><b translate="no">${esc(j.name)}</b><span class="t3">${esc(sched(j))} · ${esc(dest(j))}</span><span class="grow"></span>
            ${j.running || j.queued ? `<button class="btn" data-log><span class="dot inf pulse"></span><span>${t(j.running ? 'bk.running' : 'bk.queued')}</span></button>` : `<button class="btn" data-run>${icon('play')}<span>${t('bk.run')}</span></button>`}<button class="btn ghost ib" data-menu title="${t('more')}">${icon('dots')}</button></header>
          <div class="bk-what">${what(j)}</div>
          <div class="bk-last">${j.last ? `<span class="dot ${j.last.ok ? 'ok' : 'err'}"></span><span class="t3">${esc(fmtWhenSt(j.last.at))} · ${fmtB(j.last.size)}</span>${j.last.ok ? '' : `<span class="t-err ell">${esc(j.last.error)}</span>`}` : `<span class="dot"></span><span class="t4">${t('bk.never')}</span>`}${j.next ? `<span class="grow"></span><span class="t4">${esc(t('bk.next', { t: fmtWhenSt(j.next) }))}</span>` : ''}</div></section>`).join('')}</div>`
          : `<div class="mo-empty"><span class="t3">${t('bk.empty')}</span></div>`);
    };
    const load = async () => { [jobs] = await Promise.all([api('/api/backup/jobs'), Storages.list.length ? null : Storages.load()]); draw(); };
    box.onclick = safe(async e => {
      if (e.target.closest('[data-add]')) { if (await backupDialog()) await load(); return; }
      const row = e.target.closest('[data-id]'); if (!row) return;
      const j = jobs.find(x => x.id === row.dataset.id);
      if (e.target.closest('[data-run]')) { const r = await api(`/api/backup/jobs/${j.id}/run`, { method: 'POST' }); await load(); jobDialog(r.job, j.name).then(load); return; }
      if (e.target.closest('[data-log]')) { if (j.runId) jobDialog(j.runId, j.name).then(load); return; }
      const mb = e.target.closest('[data-menu]');
      if (mb) menu(mb, [
        { label: t('st.change'), icon: 'pencil', run: safe(async () => { if (await backupDialog(j)) await load(); }) },
        '-', { label: t('delete'), icon: 'trash', run: safe(async () => { if (!(await confirmBox(t('bk.rm.q', { n: j.name })))) return; await api(`/api/backup/jobs/${j.id}`, { method: 'DELETE' }); await load(); }) }]);
    });
    box.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    await load();
    w.page = setInterval(() => { if (!document.hidden && !w.min && jobs.some(j => j.running || j.queued)) load().catch(() => {}); }, 3000);
  },

  async rs(w, box) {
    let data = { items: [], errors: [] };
    const open = new Set();
    const title = i => (i.kind === 'app' ? i.app : i.kind === 'folder' ? i.path : i.kind === 'update' ? t('su.snapof', { n: i.label }) : t('bk.solipos'));
    const ic = i => icon(i.kind === 'app' ? 'apps' : i.kind === 'folder' ? 'files' : i.kind === 'update' ? 'arrowUp' : 'settings');
    const parts = s => s.parts.map(p => `<span class="chip" translate="no">${esc(t('bk.p.' + p.type, { v: p.type === 'volume' ? p.source : p.source }))}</span>`).join('');
    const draw = () => {
      box.innerHTML = data.errors.map(e => `<div class="t-err">${esc(e.name)}: ${esc(errText({ message: e.error }))}</div>`).join('')
        + (data.items.length ? `<div class="rs-list">${data.items.map(i => `<section class="mo-panel rs-item ${open.has(i.key) ? 'open' : ''}" data-key="${esc(i.key)}">
            <header data-tog role="button" tabindex="0" aria-expanded="${open.has(i.key)}"><span class="ico-sq">${ic(i)}</span><span class="grow st-h"><b translate="no">${esc(title(i))}</b><span class="t3" translate="no">${esc(i.node.name)}${i.node.exists ? '' : ` · ${t('rs.gone')}`} · ${esc(i.storage.name)}</span></span>
              <span class="t3 num rs-date">${esc(fmtDate(i.snapshots[0].created))}</span><span class="chip">${t('rs.copies', { n: i.snapshots.length })}</span>${icon('chevron', 'rs-ch')}</header>
            ${open.has(i.key) ? `<div class="rs-snaps">${i.snapshots.map((s, n) => `<div class="rs-snap" data-snap="${esc(s.id)}"><span class="num"><b>${esc(fmtDate(s.created))}</b></span><span class="t3 num">${fmtB(s.size)}</span><span class="rs-parts">${parts(s)}</span><span class="grow"></span>
              <button class="btn ${n === 0 ? 'pri' : ''}" data-restore>${icon('restart')}<span>${t('rs.go')}</span></button><button class="btn ghost ib" data-del title="${t('delete')}">${icon('trash')}</button></div>`).join('')}</div>` : ''}</section>`).join('')}</div>`
          : `<div class="mo-empty"><span class="t3">${t('rs.empty')}</span></div>`);
    };
    const load = async () => { data = await api('/api/backup/points'); draw(); };
    box.onclick = safe(async e => {
      const it = e.target.closest('[data-key]'); if (!it) return;
      const item = data.items.find(x => x.key === it.dataset.key);
      const sn = e.target.closest('[data-snap]');
      if (sn && e.target.closest('[data-restore]')) { if (await restoreDialog(item, sn.dataset.snap)) await load(); return; }
      if (sn && e.target.closest('[data-del]')) {
        const s = item.snapshots.find(x => x.id === sn.dataset.snap);
        if (!(await confirmBox(t('rs.rm.q', { d: fmtDate(s.created) })))) return;
        await api('/api/backup/snapshot?id=' + encodeURIComponent(s.id), { method: 'DELETE' }); await load(); return;
      }
      if (e.target.closest('[data-tog]')) { open.has(item.key) ? open.delete(item.key) : open.add(item.key); draw(); }
    });
    box.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    await load();
  },
};

async function appParts(node, name) {
  const p = await api(`/api/apps/${encodeURIComponent(name)}/move`, { headers: { 'X-Node': node } }).catch(() => null);
  return p ? { dir: p.type !== 'container', volumes: p.volumes, binds: p.binds } : null;
}
const partsText = p => [...(p.dir ? [t('bk.p.appdir')] : []), ...p.volumes.map(v => t('bk.p.volume', { v })), ...p.binds.map(v => t('bk.p.bind', { v }))].join(' · ');

function backupDialog(job) {
  return new Promise(resolve => {
    const cur = job ? JSON.parse(JSON.stringify(job)) : { name: '', items: [], dest: {}, schedule: { type: 'daily', time: '03:00', day: 1, every: 6 }, keep: 7, stop: true, notify: 'fail' };
    const machines = Node.list.length ? Node.list : [{ id: 'local', local: true, name: location.hostname, online: true }];
    const d = dialog(t('bk.edit'), `<div class="bk-form">
      <label class="field"><span>${t('st.f.name')}</span><input class="in" data-f="name" translate="no"></label>
      <div class="ed-h"><span>${t('bk.what')}</span></div>
      <div class="bk-src" data-src></div>
      <label class="bk-opt"><input type="checkbox" class="ad-cb" data-solipos><span>${t('bk.solipos')}</span><span class="t4">${t('bk.solipos.d')}</span></label>
      <div class="bk-sum t3" data-sum></div>
      <div class="bk-grid">
        <label class="field"><span>${t('bk.where')}</span><select class="in" data-f="dest"></select></label>
        <label class="field"><span>${t('bk.keep')}</span><input class="in num" type="number" min="1" max="365" data-f="keep"></label>
      </div>
      <div class="field"><span>${t('bk.when')}</span><div data-when></div></div>
      <div class="bk-grid bk-time"><label class="field" data-w="hours"><span>${t('bk.s.hours')}</span><select class="in" data-f="every">${[1, 3, 6, 12].map(n => `<option value="${n}">${n}</option>`).join('')}</select></label>
        <label class="field" data-w="weekly"><span>${t('bk.s.weekly')}</span><select class="in" data-f="day">${[1, 2, 3, 4, 5, 6, 0].map(n => `<option value="${n}">${t('wd.' + n)}</option>`).join('')}</select></label>
        <label class="field" data-w="time"><span>${t('bk.time')}</span><input class="in" type="time" data-f="time"></label></div>
      <label class="set-row mo-sw"><span>${t('bk.stop')}</span><input type="checkbox" class="sw" data-f="stop"></label>
      <div class="bk-grid"><label class="field"><span>${t('bk.notify')}</span><select class="in" data-f="notify">${['fail', 'all', 'none'].map(k => `<option value="${k}">${t('bk.n.' + k)}</option>`).join('')}</select></label></div>
      <div class="pv-err" data-err hidden></div></div>`,
    { size: 'wide', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('save')}</button>` });
    const el = d.el, f = k => $(`[data-f="${k}"]`, el);
    f('name').value = cur.name; f('keep').value = cur.keep; f('every').value = cur.schedule.every || 6; f('day').value = cur.schedule.day ?? 1; f('time').value = cur.schedule.time || '03:00'; f('stop').checked = cur.stop; f('notify').value = cur.notify || 'fail';
    $('[data-solipos]', el).checked = cur.items.some(i => i.kind === 'solipos');
    let sch = cur.schedule.type || 'daily';
    const paintWhen = () => { $$('[data-w]', el).forEach(x => { x.hidden = x.dataset.w === 'hours' ? sch !== 'hours' : x.dataset.w === 'weekly' ? sch !== 'weekly' : !(sch === 'daily' || sch === 'weekly'); }); };
    $('[data-when]', el).append(Seg.make(['manual', 'hours', 'daily', 'weekly'].map(k => [k, t('bk.s.' + k)]), sch, v => { sch = v; paintWhen(); }));
    paintWhen();
    api('/api/backup/dests').then(ds => {
      f('dest').innerHTML = ds.map(x => `<option value="${esc(x.id)}" ${x.error ? 'disabled' : ''}>${esc(x.local ? t('bk.local') : x.name)}</option>`).join('');
      f('dest').value = cur.dest.storage || (ds.find(x => !x.local && !x.error) || { id: 'local' }).id;
    });
    const picked = new Map(cur.items.filter(i => i.kind !== 'solipos').map(i => [`${i.kind}|${i.node}|${i.name || i.path}`, i]));
    const partsCache = new Map();
    const src = $('[data-src]', el);
    const sum = () => {
      let a = 0, v = 0, dirs = 0;
      for (const i of picked.values()) {
        if (i.kind === 'app') { a++; const p = partsCache.get(`${i.node}|${i.name}`); if (p) { v += p.volumes.length; dirs += p.binds.length; } }
        else dirs++;
      }
      const s = [a && t('bk.sum.apps', { n: a }), v && t('bk.sum.vols', { n: v }), dirs && t('bk.sum.dirs', { n: dirs }), $('[data-solipos]', el).checked && t('bk.p.solipos')].filter(Boolean);
      $('[data-sum]', el).textContent = s.length ? t('bk.sum', { s: s.join(', ') }) : '';
    };
    const drawSrc = async () => {
      src.innerHTML = machines.map(n => `<div class="bk-node" data-node="${esc(n.id)}"><div class="bk-node-h"><span class="dot ${n.online || n.local ? 'ok' : 'err'}"></span><b translate="no">${esc(nodeLabel(n.id))}</b><span class="grow"></span><button class="btn ghost" data-addf type="button">${icon('plus')}<span>${t('bk.addfolder')}</span></button></div><div class="bk-apps" data-apps><span class="dot inf pulse"></span></div></div>`).join('');
      await Promise.all(machines.map(async n => {
        const box = $(`[data-node="${CSS.escape(n.id)}"] [data-apps]`, src);
        let list = [];
        if (n.online || n.local) list = await api('/api/apps', { headers: { 'X-Node': n.id } }).catch(() => []);
        const folders = [...picked.values()].filter(i => i.kind === 'folder' && i.node === n.id);
        const rows = list.map(a => {
          const k = `app|${n.id}|${a.name}`;
          return `<label class="bk-row"><input type="checkbox" class="ad-cb" data-k="${esc(k)}" ${picked.has(k) ? 'checked' : ''}><span class="bk-n" translate="no">${esc(a.name)}</span><span class="t4 bk-parts" data-parts="${esc(n.id + '|' + a.name)}"></span></label>`;
        }).concat(folders.map(i => `<label class="bk-row"><input type="checkbox" class="ad-cb" data-k="${esc(`folder|${n.id}|${i.path}`)}" checked><span class="bk-n mono" translate="no">${esc(i.path)}</span><span class="t4">${t('bk.p.folder', { v: '' }).trim()}</span></label>`));
        box.innerHTML = rows.length ? rows.join('') : `<span class="t4">${n.online || n.local ? t('bk.noapps') : t('bk.offline')}</span>`;
        for (const a of list) {
          const key = `${n.id}|${a.name}`;
          const show = p => { const s = $(`[data-parts="${CSS.escape(key)}"]`, box); if (s && p) s.textContent = partsText(p); };
          if (partsCache.has(key)) show(partsCache.get(key));
          else appParts(n.id, a.name).then(p => { partsCache.set(key, p || { dir: true, volumes: [], binds: [] }); show(p); sum(); });
        }
      }));
      sum();
    };
    src.onchange = e => {
      const cb = e.target.closest('[data-k]'); if (!cb) return;
      const [kind, node, ...rest] = cb.dataset.k.split('|'), name = rest.join('|');
      if (cb.checked) picked.set(cb.dataset.k, kind === 'app' ? { kind, node, name } : { kind, node, path: name }); else picked.delete(cb.dataset.k);
      sum();
    };
    src.onclick = safe(async e => {
      const b = e.target.closest('[data-addf]'); if (!b) return;
      const node = b.closest('[data-node]').dataset.node;
      const p = await ask(t('bk.folder.q'), '/');
      if (!p || !p.startsWith('/') || p === '/') return;
      picked.set(`folder|${node}|${p}`, { kind: 'folder', node, path: p });
      drawSrc();
    });
    $('[data-solipos]', el).onchange = sum;
    drawSrc();
    let out = null;
    $('[data-c]', el).onclick = d.close;
    d.onclose = () => resolve(out);
    $('[data-ok]', el).onclick = async e => {
      const b = e.currentTarget, err = $('[data-err]', el);
      const items = [...picked.values()];
      if ($('[data-solipos]', el).checked) items.push({ kind: 'solipos' });
      const destId = f('dest').value;
      const body = { name: f('name').value.trim() || (items[0] ? (items[0].name || items[0].path || t('bk.solipos')) : ''), items, dest: destId && destId !== 'local' ? { storage: destId } : { local: true }, schedule: { type: sch, every: +f('every').value, day: +f('day').value, time: f('time').value || '03:00' }, keep: +f('keep').value || 7, stop: f('stop').checked, notify: f('notify').value };
      b.classList.add('busy'); b.disabled = true;
      try { out = await api(cur.id ? `/api/backup/jobs/${cur.id}` : '/api/backup/jobs', { method: cur.id ? 'PUT' : 'POST', body }); d.close(); }
      catch (er) { err.hidden = false; err.textContent = errText(er); } finally { b.classList.remove('busy'); b.disabled = false; }
    };
    f('name').focus();
  });
}

function restoreDialog(item, snapId) {
  return new Promise(resolve => {
    const s = item.snapshots.find(x => x.id === snapId);
    const machines = Node.list.length ? Node.list : [{ id: 'local', local: true, name: location.hostname, online: true }];
    const name = item.kind === 'app' ? item.app : item.kind === 'folder' ? item.path : item.kind === 'update' ? item.label : t('bk.solipos');
    const d = dialog(t('rs.title', { n: name }), `<div class="bk-form">
      <div class="t3">${esc(t('rs.from', { d: fmtDate(s.created) }))} · ${fmtB(s.size)}</div>
      <div class="rs-what">${s.parts.map(p => `<div class="rs-p">${icon(p.type === 'volume' ? 'disk' : p.type === 'solipos' ? 'settings' : 'files')}<span translate="no">${esc(t('bk.p.' + p.type, { v: p.source }))}</span></div>`).join('')}</div>
      ${item.kind === 'update' ? `<div class="t3">${esc(t('su.rs.what'))}</div>` : ''}
      ${item.kind !== 'solipos' && item.kind !== 'update' ? `<div class="bk-grid"><label class="field"><span>${t('rs.target')}</span><select class="in" data-f="node">${machines.map(n => `<option value="${esc(n.id)}" ${n.id === item.node.id ? 'selected' : ''} ${n.online || n.local ? '' : 'disabled'}>${esc(nodeLabel(n.id))}</option>`).join('')}</select></label>
        ${item.kind === 'folder' ? `<label class="field"><span>${t('rs.path')}</span><input class="in mono" data-f="path" value="${esc(item.path)}" translate="no"></label>` : ''}</div>` : ''}
      ${item.kind === 'folder' ? `<label class="bk-opt"><input type="checkbox" class="ad-cb" data-f="wipe"><span>${t('rs.wipe')}</span></label>` : ''}
      <div class="rs-warn" data-warn></div><div class="pv-err" data-err hidden></div></div>`,
    { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon('restart')}<span>${t('rs.go')}</span></button>` });
    const el = d.el, f = k => $(`[data-f="${k}"]`, el), warn = $('[data-warn]', el);
    const paintWarn = async () => {
      if (item.kind === 'solipos') { warn.innerHTML = `<span class="chip warn">${t('rs.restart')}</span>`; return; }
      if (item.kind === 'folder' || item.kind === 'update') { warn.innerHTML = `<span class="chip warn">${t('rs.replace')}</span>`; return; }
      const node = f('node').value;
      const has = await api(`/api/apps/${encodeURIComponent(item.app)}/move`, { headers: { 'X-Node': node } }).then(() => true, () => false);
      warn.innerHTML = has ? `<span class="chip warn">${t('rs.replace')}</span>` : `<span class="chip">${t('rs.new')}</span>`;
    };
    if (f('node')) f('node').onchange = paintWarn;
    paintWarn();
    let out = null;
    $('[data-c]', el).onclick = d.close;
    d.onclose = () => resolve(out);
    $('[data-ok]', el).onclick = async e => {
      const b = e.currentTarget; b.classList.add('busy'); b.disabled = true;
      try {
        const r = await api('/api/backup/restore', { method: 'POST', body: { id: snapId, node: f('node') ? f('node').value : undefined, path: f('path') ? f('path').value.trim() : undefined, wipe: f('wipe') ? f('wipe').checked : false } });
        out = r; d.close();
        const j = await jobDialog(r.job, t('rs.title', { n: name }));
        if (j.status === 'done') toast(t('rs.done'));
        if (r.restart) setTimeout(() => location.reload(), 6000);
      } catch (er) { const x = $('[data-err]', el); x.hidden = false; x.textContent = errText(er); b.classList.remove('busy'); b.disabled = false; }
    };
  });
}

Types.storage = {
  title: 'st.title', icon: 'storage', size: [980, 680], global: true,
  mount(w) {
    let tab = store.get('st.tab', 'st');
    w.body.innerHTML = `<div class="st"><div class="mo-tbl-bar st-tabs"><span data-seg></span></div><div class="st-page" data-page></div></div>`;
    const box = $('[data-page]', w.body);
    const show = safe(async () => { clearInterval(w.page); box.onclick = null; await StPage[tab](w, box); });
    $('[data-seg]', w.body).replaceWith(Seg.make([['st', t('st.tab.st')], ['bk', t('st.tab.bk')], ['rs', t('st.tab.rs')]], tab, v => { tab = v; store.set('st.tab', v); show(); }));
    w.onClose(() => clearInterval(w.page));
    w.refresh = show;
    show();
  },
};
