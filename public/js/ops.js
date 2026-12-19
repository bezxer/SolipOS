'use strict';

async function updateHistory() {
  const d = dialog(t('su.hist'), `<div class="uh-list"><div class="mo-wait"><span class="dot inf pulse"></span></div></div>`, { size: 'wide' });
  const box = $('.uh-list', d.el);
  const tone = { ok: 'ok', rolled_back: 'warn', failed: 'err', rollback_failed: 'err' };
  const draw = list => {
    box.innerHTML = list.length ? list.map(e => `<div class="uh-row" data-id="${esc(e.id)}">
      <span class="dot ${tone[e.status] || ''}"></span>
      <span class="grow uh-main"><b translate="no">${esc(e.label)}</b><span class="t3"><span translate="no">${esc(e.node.name)}</span> · ${esc(fmtDate(e.at))} · ${t('su.st.' + e.status)}</span>${e.error ? `<span class="t-err uh-err" translate="no">${esc(e.error)}</span>` : ''}</span>
      ${e.snapshot ? `<span class="chip">${esc(t('su.keep', { s: fmtB(e.size) }))}</span><button class="btn" data-rs>${icon('restart')}<span>${t('su.restore')}</span></button><button class="btn ghost ib" data-del title="${t('su.del')}">${icon('trash')}</button>` : ''}
    </div>`).join('') : `<div class="mo-empty"><span class="t3">${t('su.empty')}</span></div>`;
  };
  let list = [];
  const load = async () => { list = await api('/api/updates/history'); draw(list); };
  box.onclick = safe(async ev => {
    const row = ev.target.closest('[data-id]'); if (!row) return;
    const e = list.find(x => x.id === row.dataset.id);
    if (ev.target.closest('[data-del]')) {
      if (!await confirmBox(t('su.del.q', { n: e.label, d: fmtDate(e.at) }))) return;
      await api('/api/backup/snapshot?id=' + encodeURIComponent(e.snapshot), { method: 'DELETE' });
      return load();
    }
    if (ev.target.closest('[data-rs]')) {
      const r = await api('/api/backup/restore', { method: 'POST', body: { id: e.snapshot } });
      const j = await jobDialog(r.job, t('rs.title', { n: e.label }));
      if (j.status === 'done') toast(t('rs.done'));
      return load();
    }
  });
  await load();
}

function fmtAgoRc(ms) {
  const m = Math.max(1, Math.round((Date.now() - ms) / 60000));
  if (m < 60) return t('rc.ago.m', { n: m });
  const h = Math.round(m / 60);
  return h < 48 ? t('rc.ago.h', { n: h }) : t('rc.ago.d', { n: Math.round(h / 24) });
}

function recoverDialog(n) {
  return new Promise(async resolve => {
    const r = await api(`/api/recover/${encodeURIComponent(n.id)}`).catch(e => { toast(errText(e), 'err'); return null; });
    if (!r) return resolve(false);
    const targets = Node.list.filter(x => x.id !== n.id && (x.online || x.local));
    const body = r.apps.length ? `<div class="bk-form">
        <div class="rc-apps">${r.apps.map(a => `<label class="rc-app"><input type="checkbox" class="ad-cb" data-app="${esc(a.app)}" checked>
          <span class="ico-sq">${icon('apps')}</span><span class="grow rc-nm"><b translate="no">${esc(a.app)}</b><span class="t3">${esc(t('rs.from', { d: fmtDate(a.created) }))} · ${fmtB(a.size)} · <span translate="no">${esc(a.storage)}</span></span></span></label>`).join('')}</div>
        <label class="field"><span>${t('rs.target')}</span><select class="in" data-to>${targets.map(x => `<option value="${esc(x.id)}">${esc(nodeLabel(x.id))}</option>`).join('')}</select></label>
        <div class="pv-err" data-err hidden></div></div>`
      : `<div class="mo-empty"><span class="t3">${esc(t('rc.none', { m: n.name }))}</span></div>`;
    const d = dialog(t('rc.title', { m: n.name }), body, { size: 'narrow', foot: r.apps.length ? `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon('restart')}<span>${t('rc.go')}</span></button>` : `<button class="btn pri" data-c>${t('close')}</button>` });
    let out = false;
    d.onclose = () => resolve(out);
    $('[data-c]', d.el).onclick = d.close;
    const ok = $('[data-ok]', d.el);
    if (!ok) return;
    const sync = () => { ok.disabled = !$$('[data-app]:checked', d.el).length || !targets.length; };
    d.el.addEventListener('change', sync); sync();
    ok.onclick = async () => {
      ok.disabled = true; ok.classList.add('busy');
      try {
        const res = await api('/api/recover', { method: 'POST', body: { from: n.id, to: $('[data-to]', d.el).value, apps: $$('[data-app]:checked', d.el).map(x => x.dataset.app) } });
        out = true; d.close();
        const j = await jobDialog(res.job, t('rc.title', { m: n.name }));
        if (j.status === 'done') toast(t('rc.done'));
      } catch (e) { const x = $('[data-err]', d.el); x.hidden = false; x.textContent = errText(e); ok.disabled = false; ok.classList.remove('busy'); }
    };
  });
}
