'use strict';

const imgTag = i => i.tags[0] || '<none>';
const imgShort = id => id.replace('sha256:', '').slice(0, 12);

function cleanupDialog(u) {
  return new Promise(resolve => {
    const unused = u.images.filter(i => !i.used.length);
    const sel = {
      images: new Set(unused.filter(i => !i.keep).map(i => i.id)),
      containers: new Set(), volumes: new Set(), build: u.build.size > 0,
    };
    const item = (kind, id, on, title, sub, size, extra = '') => `<label class="cl-it"><input type="checkbox" class="ad-cb" data-k="${kind}" data-id="${esc(id)}" ${on ? 'checked' : ''}>
      <span class="grow cl-nm"><b translate="no">${esc(title)}</b><span class="t3">${sub}</span></span>${extra}<span class="t3 num">${fmtB(size)}</span></label>`;
    const group = (kind, title, list, warn) => list.length ? `<section class="cl-grp" data-g="${kind}">
      <header><label class="cl-all"><input type="checkbox" class="ad-cb" data-all="${kind}"><b>${title}</b></label><span class="t3" data-gs></span>
      ${warn ? `<span class="chip warn">${warn}</span>` : ''}<span class="grow"></span><button class="btn ghost" data-open>${t('cl.list')}</button></header>
      <div class="cl-list" hidden>${list.join('')}</div></section>` : '';
    const imgs = unused.map(i => item('images', i.id, sel.images.has(i.id), i.dangling ? t('cl.notag') : i.tags.join(', '),
      `<span class="mono">${imgShort(i.id)}</span> · ${esc(fmtDate(i.created))}`, i.unique, i.keep ? `<span class="chip">${t('cl.snap')}</span>` : ''));
    const cts = u.containers.map(c => item('containers', c.id, false, c.name, `${esc(c.status)}${c.app ? ` · <span translate="no">${esc(c.app)}</span>` : ''}`, c.size));
    const vols = u.volumes.map(v => item('volumes', v.name, false, v.anon ? imgShort(v.name) + '…' : v.name, `${v.app ? `<span translate="no">${esc(v.app)}</span> · ` : ''}${v.anon ? t('cl.anon') : t('cl.named')}`, v.size));
    const body = `<div class="cln">
      ${group('images', t('cl.images'), imgs)}
      ${u.build.size ? `<section class="cl-grp"><header><label class="cl-all"><input type="checkbox" class="ad-cb" data-build ${sel.build ? 'checked' : ''}><b>${t('cl.build')}</b></label><span class="t3">${fmtB(u.build.size)}</span></header></section>` : ''}
      ${group('containers', t('cl.cts'), cts)}
      ${group('volumes', t('cl.vols'), vols, t('cl.vols.w'))}
      ${!imgs.length && !u.build.size && !cts.length && !vols.length ? `<div class="mo-empty"><span class="t3">${t('cl.clean')}</span></div>` : ''}
    </div>`;
    const d = dialog(t('cl.title'), body, { size: 'wide', foot: `<span class="t3 cl-tot" data-tot></span><span class="grow"></span><button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon('trash')}<span>${t('cl.go')}</span></button>` });
    let out = null;
    d.onclose = () => resolve(out);
    $('[data-c]', d.el).onclick = d.close;
    const sizes = { images: new Map(unused.map(i => [i.id, i.unique])), containers: new Map(u.containers.map(c => [c.id, c.size])), volumes: new Map(u.volumes.map(v => [v.name, v.size])) };
    const sync = () => {
      let tot = sel.build ? u.build.size : 0, n = (sel.build ? 1 : 0);
      for (const k of ['images', 'containers', 'volumes']) {
        let gs = 0;
        for (const id of sel[k]) { gs += sizes[k].get(id) || 0; n++; }
        tot += gs;
        const g = $(`[data-g="${k}"]`, d.el); if (!g) continue;
        const all = sizes[k].size, on = sel[k].size;
        const cb = $(`[data-all="${k}"]`, g); cb.checked = on === all && all > 0; cb.indeterminate = on > 0 && on < all;
        $('[data-gs]', g).textContent = `${on} / ${all} · ${fmtB([...sizes[k].values()].reduce((a, b) => a + b, 0))}`;
      }
      $('[data-tot]', d.el).textContent = n ? t('cl.will', { s: fmtB(tot) }) : '';
      $('[data-ok]', d.el).disabled = !n;
    };
    d.el.addEventListener('change', e => {
      const x = e.target;
      if (x.dataset.build != null) sel.build = x.checked;
      else if (x.dataset.all) { const k = x.dataset.all; $$(`[data-k="${k}"]`, d.el).forEach(c => { c.checked = x.checked; x.checked ? sel[k].add(c.dataset.id) : sel[k].delete(c.dataset.id); }); }
      else if (x.dataset.k) x.checked ? sel[x.dataset.k].add(x.dataset.id) : sel[x.dataset.k].delete(x.dataset.id);
      sync();
    });
    d.el.addEventListener('click', e => { const b = e.target.closest('[data-open]'); if (!b) return; const l = $('.cl-list', b.closest('.cl-grp')); l.hidden = !l.hidden; b.textContent = t(l.hidden ? 'cl.list' : 'cl.hide'); });
    sync();
    $('[data-ok]', d.el).onclick = safe(async () => {
      if (sel.volumes.size && !await confirmBox(t('cl.vols.q', { n: sel.volumes.size }), { okText: t('cl.go'), danger: true })) return;
      const r = await api('/api/cleanup', { method: 'POST', body: { images: [...sel.images], containers: [...sel.containers], volumes: [...sel.volumes], build: sel.build } });
      d.close();
      const j = await jobDialog(r.job, t('cl.title'));
      out = j;
      if (j.status === 'done' && j.result) toast(t('cl.done', { s: fmtB(j.result.freed) }) + (j.result.failed ? ' · ' + t('cl.skipped', { n: j.result.failed }) : ''));
      resolve(j);
    });
  });
}

Types.images = {
  size: [860, 600],
  title: 'images', icon: 'images',
  async mount(w) {
    w.tool(`<button class="btn ghost ib" title="${t('refresh')}">${icon('refresh')}</button>`).onclick = safe(() => load(true));
    w.body.innerHTML = `<div class="cmd bar-row"><input class="in" placeholder="nginx:alpine" translate="no"><button class="btn pri">${t('pull')}</button></div>
      <div class="cl-bar" data-sum hidden></div>
      <div class="img-filter"><span data-seg></span><span class="grow"></span><span class="t3" data-cnt></span></div>
      <div class="list"></div>`;
    let u = null, filter = 'all';
    $('[data-seg]', w.body).append(Seg.make([['all', t('cl.all')], ['unused', t('cl.unused')]], 'all', v => { filter = v; draw(); }));
    const summary = () => {
      const s = u.summary, el = $('[data-sum]', w.body);
      const bits = [];
      if (s.images.count) bits.push(t('cl.s.img', { n: s.images.count, s: fmtB(s.images.size) }));
      if (s.build.size > 0) bits.push(t('cl.s.build', { s: fmtB(s.build.size) }));
      if (s.containers.count) bits.push(t('cl.s.cts', { n: s.containers.count }));
      if (s.volumes.count) bits.push(t('cl.s.vols', { n: s.volumes.count, s: fmtB(s.volumes.size) }));
      el.hidden = false;
      el.innerHTML = s.reclaim > 0 || s.volumes.count
        ? `<span class="cl-big"><b>${fmtB(s.reclaim)}</b><span class="t3">${t('cl.can')}</span></span><span class="t3 cl-bits">${bits.join(' · ')}</span><span class="grow"></span><button class="btn" data-clean>${icon('trash')}<span>${t('cl.go')}</span></button>`
        : `<span class="dot ok"></span><span class="t3">${t('cl.clean')}</span>`;
      const b = $('[data-clean]', el);
      if (b) b.onclick = safe(async () => { const fresh = await api('/api/cleanup?fresh=1'); u = fresh; if (await cleanupDialog(fresh)) load(true); });
    };
    const draw = () => {
      const list = u.images.filter(i => filter === 'all' || !i.used.length).sort((a, b) => b.created - a.created);
      $('[data-cnt]', w.body).textContent = t('cl.cnt', { n: list.length, s: fmtB(list.reduce((a, i) => a + i.size, 0)) });
      $('.list', w.body).innerHTML = list.map(i => {
        const tag = imgTag(i);
        const run = i.used.filter(x => x.running).length;
        const use = i.used.length
          ? `<span class="${run ? '' : 't3'}" translate="no">${esc(i.used.slice(0, 2).map(x => x.name).join(', '))}${i.used.length > 2 ? ` +${i.used.length - 2}` : ''}</span>`
          : i.keep ? `<span class="t3">${t('cl.snap')}</span>` : `<span class="t-warn">${t('cl.nouse')}</span>`;
        return `<div class="row d" data-id="${esc(i.id)}" data-tag="${esc(tag)}">
          <span class="ico-sq">${icon('images')}</span>
          <div class="grow img-main"><div class="nm mono" translate="no">${esc(i.dangling ? t('cl.notag') : tag)}${i.tags.length > 1 ? ` <span class="t4">+${i.tags.length - 1}</span>` : ''}</div><div class="sub"><span class="mono">${imgShort(i.id)}</span> · ${use}</div></div>
          <div class="col hide-s w-date">${fmtDate(i.created)}</div>
          <div class="col w-num">${fmtB(i.size)}</div>
          <div class="col hide-xs" style="width:24px">${i.used.length ? `<span class="dot ${run ? 'ok' : ''}" title="${t('inuse')}"></span>` : ''}</div>
          <div class="acts"><button class="btn ghost ib more" data-more aria-label="${t('more')}" title="${t('more')}">${icon('dots')}</button>
            ${!i.dangling ? `<button class="btn ghost ib" data-a="run" title="${t('run')}">${icon('play')}</button>` : ''}
            <button class="btn ghost ib danger xtra" data-a="rm" title="${t('delete')}">${icon('trash')}</button>
          </div></div>`;
      }).join('') || `<div class="quiet">${t('none')}</div>`;
    };
    const load = async fresh => {
      try { u = await api('/api/cleanup' + (fresh ? '?fresh=1' : '')); }
      catch (e) { if (isNoDocker(e)) return noDocker($('.list', w.body), load); throw e; }
      summary(); draw();
    };
    const inp = $('.cmd input', w.body), pb = $('.cmd .btn', w.body);
    const pull = safe(async () => {
      const v = inp.value.trim(); if (!v) return;
      pb.disabled = true; pb.textContent = t('pulling');
      try { await api('/api/images/pull', { method: 'POST', body: { image: v } }); toast(t('pulled', { n: v })); inp.value = ''; await load(true); }
      finally { pb.disabled = false; pb.textContent = t('pull'); }
    });
    pb.onclick = pull; inp.onkeydown = e => { if (e.key === 'Enter') pull(); };
    $('.list', w.body).onclick = safe(async e => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      const row = b.closest('.row'), i = u.images.find(x => x.id === row.dataset.id);
      if (b.dataset.a === 'run') return WS.open('ctedit', 'new:' + row.dataset.tag);
      const name = i.dangling ? imgShort(i.id) : imgTag(i);
      if (i.used.some(x => x.running)) return toast(t('cl.running', { n: i.used.filter(x => x.running).map(x => x.name).join(', ') }), 'err');
      const q = i.used.length ? t('cl.rm.used', { n: name, c: i.used.map(x => x.name).join(', ') }) : i.keep ? t('cl.rm.snap', { n: name }) : t('img.rm.q', { n: name });
      if (!await confirmBox(q, { danger: true, okText: t('delete') })) return;
      await api(`/api/images/${encodeURIComponent(i.id)}?force=${i.used.length || i.tags.length > 1 ? 1 : 0}`, { method: 'DELETE' });
      toast(t('deleted')); load(true);
    });
    w.refresh = () => load(true);
    await load(true);
  },
};
