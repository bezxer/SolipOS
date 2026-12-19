'use strict';
function pickArchive(cb) {
  const p = $('#filePick'); p.multiple = false; p.accept = '.zip,.tar,.tgz,.gz';
  p.onchange = () => { const f = p.files[0]; p.value = ''; if (f) safe(cb)(f); };
  p.click();
}

const fmtNum = n => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n || 0));
const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');

function miniMd(src) {
  const out = [];
  let list = false, code = null;
  const inline = s => esc(s)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, txt, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${txt}</a>`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const close = () => { if (list) { out.push('</ul>'); list = false; } };
  for (const raw of String(src).replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').split('\n')) {
    if (code !== null) {
      if (/^\s*```/.test(raw)) { out.push(`<pre>${esc(code.join('\n'))}</pre>`); code = null; } else code.push(raw);
      continue;
    }
    if (/^\s*```/.test(raw)) { close(); code = []; continue; }
    const line = raw.trim();
    if (!line) { close(); continue; }
    const hm = line.match(/^#{1,6}\s+(.*)$/);
    if (hm) { close(); out.push(`<h4>${inline(hm[1])}</h4>`); continue; }
    const lm = line.match(/^[-*+]\s+(.*)$/);
    if (lm) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(lm[1])}</li>`); continue; }
    close();
    const p = inline(line);
    if (p.trim()) out.push(`<p>${p}</p>`);
  }
  if (code) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  close();
  return out.join('');
}

function previewHtml(r) {
  const i = r.info || {};
  const letter = esc((i.title || r.name || '?')[0].toUpperCase());
  const ico = safeUrl(i.icon) || /^data:image\//.test(i.icon || '') ? `<img src="${esc(i.icon)}" alt="" referrerpolicy="no-referrer">` : letter;
  const badges = [
    i.official ? `<span class="chip ok">${icon('check')}${t('lk.official')}</span>` : '',
    i.version ? `<span class="chip mono" translate="no">${esc(i.version)}</span>` : '',
    i.stars ? `<span class="chip">★ ${fmtNum(i.stars)}</span>` : '',
    i.pulls ? `<span class="chip">${icon('download')}${fmtNum(i.pulls)}</span>` : '',
    i.license ? `<span class="chip" translate="no">${esc(i.license)}</span>` : '',
    i.updated ? `<span class="chip">${icon('clock')}${fmtAgo(Date.parse(i.updated))}</span>` : '',
    i.size ? `<span class="chip">${fmtB(i.size)}</span>` : '',
  ].join('');
  const links = [safeUrl(i.page) && `<a class="btn ghost" href="${esc(i.page)}" target="_blank" rel="noopener noreferrer">${icon('ext')}<span>${t('lk.open')}</span></a>`,
    safeUrl(i.homepage) && i.homepage !== i.page && `<a class="btn ghost" href="${esc(i.homepage)}" target="_blank" rel="noopener noreferrer">${icon('globe')}<span>${t('lk.site')}</span></a>`].filter(Boolean).join('');
  const risks = r.warnings.map(w => `<div class="pv-risk"><span class="dot warn"></span><span>${esc(t('rk.' + w.code, { d: w.detail, a: r.arch }))}</span>${w.service && r.services.length > 1 ? `<span class="t4 mono" translate="no">${esc(w.service)}</span>` : ''}</div>`).join('');
  const svcs = r.services.map(s => `<div class="pv-svc">
      <span class="pv-sn" translate="no">${esc(s.name)}</span>
      <span class="pv-si mono t3" translate="no" title="${esc(s.image)}">${s.image ? esc(s.image) : t('lk.build')}</span>
      <span class="pv-sp">${s.ports.length ? s.ports.map(p => `<span class="port" translate="no">${esc(p)}</span>`).join('') : `<span class="t4">${t('lk.noports')}</span>`}</span>
      <span class="pv-sa t4">${s.archs ? `<span class="${s.supported === false ? 't-warn' : ''}" translate="no">${esc(s.archs.join(' · '))}</span>` : ''}${s.size ? ` · ${fmtB(s.size)}` : ''}</span>
    </div>`).join('');
  return `<div class="pv-card">
      <div class="pv-head"><span class="pv-ico">${ico}</span><span class="grow"><span class="pv-title" translate="no">${esc(i.title || r.name)}</span><span class="pv-sub mono" translate="no">${esc(i.subtitle || '')}</span></span><span class="pv-links">${links}</span></div>
      ${badges ? `<div class="pv-badges">${badges}</div>` : ''}
      ${i.description ? `<p class="pv-desc" translate="no">${esc(i.description)}</p>` : ''}
    </div>
    ${risks ? `<div class="pv-sec"><div class="ed-h"><span>${t('lk.risks')}</span></div>${risks}</div>` : ''}
    ${svcs ? `<div class="pv-sec"><div class="ed-h"><span>${t('lk.services')}</span></div>${svcs}</div>` : ''}
    ${i.readme ? `<details class="more pv-sec"><summary>${icon('chevron')}${t('lk.readme')}</summary><div class="pv-md" translate="no">${miniMd(i.readme)}</div></details>` : ''}
    ${r.yaml ? `<details class="more pv-sec" ${r.editable && r.warnings.length ? 'open' : ''}><summary>${icon('chevron')}compose.yml</summary><div><textarea class="in code" name="lyaml" rows="12" translate="no" spellcheck="false" ${r.editable ? '' : 'readonly'}></textarea></div></details>` : ''}`;
}

function installDialog(mode = 'url', pre = {}) {
  if (mode === 'image') { WS.open('ctedit', 'new' + (pre.image ? ':' + pre.image : '')); return; }
  const d = dialog(t('install.title'), `
    <div data-seg></div>
    <div data-m="url" class="field" style="gap:var(--sp-4)">
      <form class="lk-row" data-lk><input class="in" name="url" placeholder="${t('lk.ph')}" translate="no" spellcheck="false" autocomplete="off"><button class="btn" data-check>${t('lk.check')}</button></form>
      <div class="lk-kinds t4" translate="no">Docker Hub · GitHub · ghcr.io · compose.yml · .zip · nginx:alpine</div>
      <div class="pv" data-pv></div>
      <label class="field" data-lname hidden><span>${t('f.name')}</span><input class="in" name="lname" translate="no"><span class="t-warn ed-hint" data-ltaken hidden>${t('e.app_exists')}</span></label>
    </div>
    <div data-m="archive" class="field" style="gap:var(--sp-4)">
      <div class="dropzone" tabindex="0">${icon('upload', 'lg')}<span data-f>${t('drop.archive')}</span><span class="t4">.zip · .tar · .tar.gz</span></div>
      <label class="field"><span>${t('f.name')}</span><input class="in" name="aname" translate="no"></label>
      <details class="more"><summary>${icon('chevron')}${t('params')}</summary><div>
        <div class="fgrid"><label class="field"><span>${t('f.ports')}</span><input class="in" name="aports" placeholder="8080:80" translate="no"></label>
        <label class="field"><span>${t('f.restart')}</span><select class="in" name="arestart">${RESTART_OPTS.map(x => `<option value="${x}">${t('rs.' + x)}</option>`).join('')}</select></label></div>
        <label class="field"><span>${t('f.volumes')}</span><textarea class="in code" name="avolumes" rows="2" placeholder="./data:/data" translate="no"></textarea></label>
        <label class="field"><span>${t('f.env')}</span><textarea class="in code" name="aenv" rows="2" placeholder="TZ=Europe/Kyiv" translate="no"></textarea></label>
      </div></details>
      <div class="progress" hidden><i></i></div>
    </div>
    <div data-m="compose" class="field" style="gap:var(--sp-4)">
      <label class="field"><span>${t('f.name')}</span><input class="in" name="cname" placeholder="my-app" translate="no"></label>
      <label class="field"><span>docker-compose.yml</span><textarea class="in code" name="cyaml" rows="12" translate="no" placeholder="services:\n  web:\n    image: nginx:alpine\n    ports:\n      - 8080:80\n    volumes:\n      - ./html:/usr/share/nginx/html"></textarea></label>
    </div>`,
  { size: 'wide', foot: `<label class="ed-check" data-hold hidden><input type="checkbox" name="hold"><span>${t('inst.hold')}</span></label><span class="grow" data-msg></span><button class="btn lg" data-c>${t('cancel')}</button><button class="btn pri lg" data-ok>${t('install')}</button>` });
  const v = n => $(`[name="${n}"]`, d.el).value.trim();
  const ok = $('[data-ok]', d.el), msg = $('[data-msg]', d.el);
  let file = null, cur = mode, pv = null;
  const taken = () => !!(pv && pv.taken && v('lname') === pv.name);
  const holdEl = $('[data-hold]', d.el);
  const sync = () => {
    ok.disabled = cur === 'url' && (!pv || taken());
    // the compose of an archive or a repo can be edited before the first start; pasted / linked compose is edited right here
    holdEl.hidden = !(cur === 'archive' || (cur === 'url' && pv && pv.kind !== 'compose' && pv.kind !== 'image'));
  };
  const hold = () => !holdEl.hidden && $('[name="hold"]', d.el).checked;
  const show = m => {
    if (m === 'image') { d.close(); WS.open('ctedit', 'new'); return; }
    cur = m; $$('[data-m]', d.el).forEach(x => { x.hidden = x.dataset.m !== m; }); sync();
    if (m === 'url') requestAnimationFrame(() => $('[name="url"]', d.el).focus());
  };
  $('[data-seg]', d.el).append(Seg.make([['url', t('m.url')], ['archive', t('m.archive')], ['compose', t('m.compose')], ['image', t('m.image')]], mode, show));
  show(mode);

  const pvEl = $('[data-pv]', d.el), nameF = $('[data-lname]', d.el), checkBtn = $('[data-check]', d.el);
  const checkTaken = () => { $('[data-ltaken]', d.el).hidden = !taken(); sync(); };
  $('[name="lname"]', d.el).oninput = checkTaken;
  $('[name="url"]', d.el).oninput = () => { if (pv) { pv = null; pvEl.innerHTML = ''; nameF.hidden = true; sync(); } };
  $('[data-lk]', d.el).onsubmit = safe(async e => {
    e.preventDefault();
    const url = v('url'); if (!url) return;
    checkBtn.disabled = true; checkBtn.classList.add('busy'); pv = null; sync(); nameF.hidden = true;
    pvEl.innerHTML = `<div class="pv-load"><span class="dot inf"></span>${t('lk.loading')}</div>`;
    try {
      pv = await api('/api/remote/inspect', { method: 'POST', body: { url } });
      pvEl.innerHTML = previewHtml(pv);
      const ta = $('[name="lyaml"]', pvEl); if (ta) ta.value = pv.yaml;
      $('[name="lname"]', d.el).value = pv.name; nameF.hidden = false; checkTaken();
    } catch (err) {
      pvEl.innerHTML = `<div class="pv-err"><span class="dot err"></span>${esc(errText(err))}</div>`;
    } finally { checkBtn.disabled = false; checkBtn.classList.remove('busy'); sync(); }
  });
  if (pre.url) { $('[name="url"]', d.el).value = pre.url; $('[data-lk]', d.el).requestSubmit(); }

  const dz = $('.dropzone', d.el);
  const setFile = f => {
    if (!/\.(zip|tar|tgz|tar\.gz)$/i.test(f.name)) return toast(t('e.bad_archive'), 'err');
    file = f; $('[data-f]', dz).innerHTML = `<b translate="no">${esc(f.name)}</b> <span class="t3">${fmtB(f.size)}</span>`;
    const nm = $('[name="aname"]', d.el); if (!nm.value) nm.placeholder = f.name.toLowerCase().replace(/\.(zip|tar|tgz|tar\.gz)$/i, '').replace(/[^a-z0-9_-]+/g, '-');
  };
  dz.onclick = () => pickArchive(async f => setFile(f));
  dz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dz.click(); } };
  dz.ondragover = e => { e.preventDefault(); dz.classList.add('over'); };
  dz.ondragleave = () => dz.classList.remove('over');
  dz.ondrop = e => { e.preventDefault(); dz.classList.remove('over'); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); };
  $('[data-c]', d.el).onclick = d.close;

  const follow = async (r, held) => {
    d.close();
    const j = await jobDialog(r.job, t('app.installing', { n: r.name }));
    refreshAll();
    if (j.status !== 'done') return;
    if (held) {
      const a = (await api('/api/apps').catch(() => [])).find(x => x.name === r.name);
      if (a && a.held) { WS.open('apps'); WS.open('compose', r.name); return; }
    }
    toast(t('app.installed', { n: r.name })); WS.open('apps');
  };
  ok.onclick = safe(async () => {
    ok.disabled = true;
    try {
      if (cur === 'url') {
        if (!pv) return;
        const name = v('lname') || pv.name;
        if (pv.kind === 'compose') return await follow(await api('/api/apps/compose', { method: 'POST', body: { name, yaml: $('[name="lyaml"]', d.el).value } }));
        return await follow(await api('/api/remote/install', { method: 'POST', body: { url: pv.url, name, subdir: pv.subdir || '', file: pv.file, hold: hold() } }), hold());
      }
      if (cur === 'archive') {
        if (!file) throw new Error('archive_required');
        const fd = new FormData();
        fd.append('name', v('aname')); fd.append('ports', v('aports')); fd.append('restart', v('arestart')); fd.append('volumes', v('avolumes')); fd.append('env', v('aenv'));
        if (hold()) fd.append('hold', '1');
        fd.append('archive', file);
        const pr = $('.progress', d.el); pr.hidden = false;
        msg.textContent = t('uploading', { n: file.name });
        return await follow(await uploadXHR('/api/apps/install', fd, p => { $('i', pr).style.width = (p * 100) + '%'; }), hold());
      }
      await follow(await api('/api/apps/compose', { method: 'POST', body: { name: v('cname'), yaml: $('[name="cyaml"]', d.el).value } }));
    } finally { msg.textContent = ''; ok.disabled = false; sync(); }
  });
}
