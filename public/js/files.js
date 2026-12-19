'use strict';
const FTYPES = [
  [/\.(png|jpe?g|gif|webp|avif|bmp|ico|heic)$/i, 'image', '--c-rose'],
  [/\.(mp4|mkv|mov|avi|webm|m4v|ts)$/i, 'film', '--c-orange'],
  [/\.(mp3|flac|wav|ogg|m4a|aac|opus)$/i, 'music', '--c-cyan'],
  [/\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst|iso|img)$/i, 'archive', '--c-amber'],
  [/\.(js|mjs|ts|tsx|jsx|py|sh|bash|json|ya?ml|toml|conf|ini|env|xml|html?|css|scss|go|rs|php|rb|java|kt|c|cc|cpp|h|hpp|lua|sql|service|dockerfile)$|^(dockerfile|makefile|\.env.*)$/i, 'code', '--c-green'],
  [/\.(txt|md|log|csv|pdf|docx?|xlsx?|rtf)$/i, 'logs', '--c-blue'],
];
const ftype = (name, dir) => (dir ? ['files', '--c-blue'] : (FTYPES.find(([re]) => re.test(name)) || [0, 'file', null]).slice(1));
const isImg = n => /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(n);
const isBin = n => /\.(png|jpe?g|gif|webp|avif|bmp|ico|heic|mp4|mkv|mov|avi|webm|m4v|mp3|flac|wav|ogg|m4a|aac|opus|zip|tar|gz|tgz|bz2|xz|7z|rar|zst|iso|img|pdf|docx?|xlsx?|exe|bin|so|deb|rpm)$/i.test(n);
const dlUrl = p => Node.q('/api/files/download?path=' + encodeURIComponent(p));

async function dropFiles(dt) {
  const items = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!items.length) return [...dt.files].map(f => [f, f.name]);
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) { const f = await new Promise((res, rej) => entry.file(res, rej)); out.push([f, prefix + f.name]); return; }
    const rd = entry.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => rd.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) await walk(e, prefix + entry.name + '/');
    }
  };
  for (const e of items) await walk(e, '');
  return out;
}

// One upload queue for the whole page: every drop/pick/paste is appended to it, so a single bar shows the total
// (several drops at once used to fight over the same bar). Files go up in chunks; if the connection drops — laptop
// locked or asleep, Wi-Fi gone — the queue waits, asks the server how much of the file it already has and continues.
const Uploads = (() => {
  const CHUNK = 8 << 20;
  const q = [], subs = new Set();
  let cur = null, xhr = null, running = false, waiting = false, wake = null, totalB = 0, doneB = 0, n = 0, nDone = 0, failed = 0;
  const emit = () => subs.forEach(f => f(state()));
  const state = () => ({ active: running, waiting, n, nDone, totalB, doneB: doneB + (cur ? cur.sent : 0), failed });
  const sleep = ms => new Promise(r => { wake = r; setTimeout(r, ms); });
  const nudge = () => wake && wake();
  addEventListener('online', nudge);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && nudge());
  addEventListener('beforeunload', e => { if (running) { e.preventDefault(); e.returnValue = ''; } });
  const url = (it, extra) => it.base + '/chunk?' + new URLSearchParams({ path: it.dir, name: it.rel, id: it.id, total: it.file.size, ...extra });
  const req = (it, method, extra, body, onProg) => new Promise((resolve, reject) => {
    const x = xhr = new XMLHttpRequest();
    x.open(method, url(it, extra));
    if (it.node !== 'local') x.setRequestHeader('X-Node', it.node);
    if (body) x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.timeout = body ? 0 : 20000;
    if (onProg) x.upload.onprogress = e => onProg(e.loaded);
    let idle; const arm = () => { clearTimeout(idle); idle = setTimeout(() => x.abort(), 45000); }; // stalled socket after sleep
    if (body) { arm(); x.upload.addEventListener('progress', arm); }
    x.onload = () => {
      clearTimeout(idle);
      let d; try { d = JSON.parse(x.responseText); } catch { d = {}; }
      if (x.status === 401) { Login.show(); return reject(Object.assign(new Error('auth'), { retry: true })); }
      if (x.status === 409 && d.size != null) return resolve(d);
      if (x.status >= 500 || x.status === 499 || x.status === 0) return reject(Object.assign(new Error(d.error || 'net'), { retry: true }));
      x.status < 400 ? resolve(d) : reject(new Error(d.error || x.statusText));
    };
    x.onerror = x.ontimeout = x.onabort = () => { clearTimeout(idle); reject(Object.assign(new Error('network'), { retry: true })); };
    x.send(body || null);
  });
  async function one(it) {
    let tries = 0, have = null;
    for (;;) {
      try {
        if (it.cancel) throw new Error('cancel');
        if (have == null) have = (await req(it, 'GET', { check: 'done' })).size;
        it.sent = have; waiting = false; emit();
        if (have >= it.file.size && (it.file.size > 0 || it.made)) return;
        const end = Math.min(it.file.size, have + CHUNK);
        const r = await req(it, 'PUT', { offset: have }, it.file.slice(have, end), b => { it.sent = have + b; emit(); });
        have = r.size; it.made = true; tries = 0;
      } catch (e) {
        if (!e.retry || it.cancel) throw e;
        have = null; waiting = true; emit();
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(tries++, 5)));
      }
    }
  }
  async function run() {
    if (running) return; running = true; emit();
    while (q.length) {
      cur = q.shift(); cur.sent = 0;
      try { await one(cur); nDone++; } catch (e) { if (!cur.cancel) { failed++; toast(cur.rel + ': ' + e.message, 'err'); } }
      doneB += cur.file.size; cur.batch.left--;
      if (!cur.batch.left) cur.batch.done(cur.batch);
      cur = null; emit();
    }
    running = false; waiting = false;
    const msg = failed ? null : t('f.uploaded', { n: nDone });
    totalB = doneB = n = nDone = failed = 0; emit();
    if (msg) toast(msg);
  }
  return {
    add(list, base, dir, node, done) {
      if (!list.length) return;
      const batch = { left: list.length, dir, node, base, done, names: list.map(([, rel]) => rel.split('/')[0]) };
      for (const [file, rel] of list) {
        q.push({ file, rel, base, dir, node, batch, sent: 0, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 10) });
        totalB += file.size; n++;
      }
      emit(); run();
    },
    cancel() {
      for (const it of q.splice(0)) { doneB += it.file.size; it.batch.left--; }
      if (cur) { cur.cancel = true; xhr && xhr.abort(); req(cur, 'DELETE').catch(() => {}); }
      nudge(); emit();
    },
    sub(f) { subs.add(f); f(state()); return () => subs.delete(f); },
  };
})();

function imagePreview(p, url = dlUrl(p)) {
  const d = dialog(basename(p), `<div class="img-prev"><img src="${esc(url)}" alt=""></div>`, { size: 'wide', foot: `<a class="btn" href="${esc(url)}">${icon('download')}<span>${t('download')}</span></a>` });
  return d;
}

Types.files = {
  title: 'files', icon: 'files', size: [900, 600],
  async mount(w) {
    // "ct:<id>@<node>": the file system inside a container (opened from Containers / the desk); fixed to that container
    const ctm = String(w.arg || '').match(/^ct:([\w.-]+)@(.+)$/);
    let place = ctm ? { ct: ctm[1], node: ctm[2] } : store.get('fplace', null);
    const isCt = () => !!(place && place.ct);
    const isSt = () => !!(place && place.storage);
    const pkey = () => (isCt() ? 'ct:' + place.ct : isSt() ? 'st:' + place.storage : 'node:' + Node.cur);
    const F = (sub = '') => (isCt() ? `/api/containers/${place.ct}/fs${sub}` : isSt() ? `/api/storage/${place.storage}/files${sub}` : `/api/files${sub}`);
    const A = (u, o = {}) => api(u, isCt() ? { ...o, headers: { ...(o.headers || {}), 'X-Node': place.node } } : o);
    const dl = p => (isCt() ? F('/download') + '?' + new URLSearchParams({ path: p, node: place.node }) : isSt() ? F('/download') + '?path=' + encodeURIComponent(p) : dlUrl(p));
    const editArg = p => (isCt() ? `ct:${place.ct}@${place.node}:${p}` : isSt() ? `st:${place.storage}:${p}` : p);
    let shell = true;
    if (isCt()) { w.node = place.node; A(`/api/containers/${place.ct}/inspect`).then(d => { place.name = d.Name.slice(1); w.title(t('files') + ' · ' + place.name); paintPlace(); }).catch(() => {}); }
    let cwd = store.get('cwd:' + pkey(), '/'), view = store.get('fview', 'grid'), entries = [], sel = new Set(), anchor = null;
    const T = (ic, k, attr = '') => w.tool(`<button class="btn ghost ib" title="${t(k)}" ${attr}>${icon(ic)}</button>`);
    const bView = T(view === 'grid' ? 'list' : 'home', view === 'grid' ? 'f.list' : 'f.grid');
    const bDir = T('folderPlus', 'f.newdir'), bFile = T('filePlus', 'f.newfile'), bUl = T('upload', 'upload'), bUlDir = T('folderUp', 'f.updir');
    w.body.innerHTML = `<div class="fbar"><button class="btn ghost fplace" data-place></button><button class="btn ghost ib" data-up title="${t('f.up')}">${icon('up')}</button><div class="crumbs"></div><span class="grow"></span><span class="sub" data-info></span></div>
      <div class="fview" tabindex="0"></div>
      <div class="drop-ov">${icon('upload', 'lg')}<span>${t('f.drop')}</span></div>
      <div class="upbar" hidden><div class="up-h"><span data-ut></span><button class="btn ghost ib sm" data-upx title="${t('cancel')}">${icon('x')}</button></div><div class="progress"><i></i></div></div>`;
    const fv = $('.fview', w.body), info = $('[data-info]', w.body);
    let shown = cwd, seq = 0;
    const full = n => joinP(shown, n);
    const selected = () => entries.filter(f => sel.has(f.name));

    const render = () => {
      const parts = shown.split('/').filter(Boolean);
      $('.crumbs', w.body).innerHTML = `<button data-p="/">/</button>` + parts.map((p, i) => `<button data-p="/${parts.slice(0, i + 1).map(esc).join('/')}" translate="no">${esc(p)}</button>`).join('<span class="t4">›</span>');
      fv.className = 'fview ' + view;
      if (!entries.length) { fv.innerHTML = `<div class="quiet f-empty">${icon("files")}<span>${t("f.empty")}</span></div>`; info.textContent = ''; return; }
      fv.innerHTML = entries.map((f, i) => {
        const [ic, c] = ftype(f.name, f.dir), on = sel.has(f.name) ? 'sel' : '';
        const thumb = view === 'grid' && !f.dir && isImg(f.name) && f.size < 20e6 ? `<img src="${esc(dl(full(f.name)))}" loading="lazy" alt="">` : icon(ic, 'lg');
        if (view === 'grid') return `<div class="ftile ${on}" data-i="${i}" title="${esc(f.name)}"><span class="fic ${f.dir ? 'dir' : ''}" style="${c ? `--c:var(${c})` : ''}">${thumb}</span><span class="fn" translate="no">${esc(f.name)}</span><span class="fm">${f.dir ? '' : fmtB(f.size)}</span></div>`;
        return `<div class="row d ${on}" data-i="${i}"><span class="fic sm" style="${c ? `--c:var(${c})` : ''}">${icon(ic)}</span>
          <div class="grow nm" style="font-weight:${f.dir ? 600 : 400}" translate="no">${esc(f.name)}${f.link ? ' <span class="t4">↗</span>' : ''}</div>
          <div class="col w-num">${f.dir ? '' : fmtB(f.size)}</div><div class="col hide-s w-date t3">${fmtDate(f.mtime)}</div><div class="col mono hide-xs w-mode t3">${f.mode || ''}</div></div>`;
      }).join('');
      const s = selected();
      info.textContent = s.length ? t('f.selected', { n: s.length, s: fmtB(s.reduce((a, f) => a + (f.dir ? 0 : f.size), 0)) }) : t('f.items', { n: entries.length }) + (partial ? ' · ' + t('f.partial') : '');
    };
    let partial = false;
    const load = async (soft) => {
      const tok = ++seq, key = 'cwd:' + pkey();
      let d;
      try { d = await A(F() + '?path=' + encodeURIComponent(cwd)); }
      catch (e) {
        if (tok !== seq) return;
        // a remembered folder that is gone (or belongs to another machine): open the root instead of an empty window
        if (soft && cwd !== '/' && /ENOENT|bad_path|not found|no such|cannot find/i.test(e.message)) { store.set(key, '/'); cwd = '/'; return load(); }
        throw e;
      }
      if (tok !== seq) return;
      if (d.path !== shown) sel.clear();
      cwd = shown = d.path; store.set(key, cwd); entries = d.entries.filter(e => !/^\..+\.solipos-[a-z0-9]+\.part$/.test(e.name));
      shell = d.shell !== false; partial = !!d.partial;
      sel = new Set([...sel].filter(n => entries.some(f => f.name === n)));
      render();
    };
    const go = safe(async p => { if (p === cwd && p !== shown) return; cwd = p; sel.clear(); try { await load(); fv.scrollTop = 0; } catch (e) { cwd = shown; throw e; } });
    const open = f => {
      if (f.dir) return go(full(f.name));
      if (isImg(f.name)) return imagePreview(full(f.name), dl(full(f.name)));
      if (isBin(f.name)) { location.href = dl(full(f.name)); return; }
      WS.open('edit', editArg(full(f.name)));
    };
    const upbar = $('.upbar', w.body);
    const upload = list => {
      if (!list.length) return;
      Uploads.add(list, F(), shown, isCt() ? place.node : isSt() ? 'local' : Node.cur, b => {
        if (b.base === F() && b.dir === shown && (isSt() || isCt() || b.node === Node.cur)) { sel = new Set(b.names); load(true); }
      });
    };
    w.onClose(Uploads.sub(st => {
      upbar.hidden = !st.active;
      if (!st.active) return;
      $('[data-ut]', upbar).textContent = st.waiting ? t('f.upwait') : t('f.uploading', { n: `${Math.min(st.nDone + 1, st.n)}/${st.n}`, s: `${fmtB(st.doneB)} / ${fmtB(st.totalB)}` });
      $('i', upbar).style.width = (st.totalB ? Math.min(100, st.doneB / st.totalB * 100) : 0).toFixed(1) + '%';
      upbar.classList.toggle('wait', st.waiting);
    }));
    $('[data-upx]', upbar).onclick = () => Uploads.cancel();
    const remove = safe(async () => {
      const s = selected(); if (!s.length) return;
      if (!await confirmBox(s.length === 1 ? t(s[0].dir ? 'f.rmdir.q' : 'f.rm.q', { n: s[0].name }) : t('f.rmn.q', { n: s.length }))) return;
      for (const f of s) await A(F() + '?path=' + encodeURIComponent(full(f.name)), { method: 'DELETE' });
      sel.clear(); toast(t('deleted')); load();
    });
    const rename = safe(async f => { const n = await ask(t('rename'), f.name); if (!n || n === f.name) return; await A(F('/rename'), { method: 'POST', body: { from: full(f.name), to: joinP(shown, n) } }); sel = new Set([n]); load(); });
    const newDir = safe(async () => { const n = await ask(t('f.newdir')); if (!n) return; await A(F('/mkdir'), { method: 'POST', body: { path: joinP(shown, n) } }); sel = new Set([n]); load(); });
    const newFile = safe(async () => { const n = await ask(t('f.newfile')); if (!n) return; await A(F('/write'), { method: 'PUT', body: { path: joinP(shown, n), content: '', create: true } }); await load(); WS.open('edit', editArg(joinP(shown, n))); });
    const pick = dir => { const p = $('#filePick'); p.multiple = true; p.accept = ''; p.webkitdirectory = !!dir; p.onchange = () => { upload([...p.files].map(f => [f, f.webkitRelativePath || f.name])); p.value = ''; p.webkitdirectory = false; }; p.click(); };

    bView.onclick = () => { view = view === 'grid' ? 'list' : 'grid'; store.set('fview', view); bView.innerHTML = icon(view === 'grid' ? 'list' : 'home'); bView.title = t(view === 'grid' ? 'f.list' : 'f.grid'); render(); };
    bDir.onclick = newDir; bFile.onclick = newFile; bUl.onclick = () => pick(false); bUlDir.onclick = () => pick(true);
    $('[data-up]', w.body).onclick = () => go(shown.replace(/\/[^/]+$/, '') || '/');
    $('.crumbs', w.body).onclick = e => { const b = e.target.closest('button'); if (b) go(b.dataset.p); };

    const paintSel = () => {
      $$('[data-i]', fv).forEach(el => el.classList.toggle('sel', sel.has(entries[+el.dataset.i].name)));
      const s2 = selected();
      info.textContent = s2.length ? t('f.selected', { n: s2.length, s: fmtB(s2.reduce((a, f) => a + (f.dir ? 0 : f.size), 0)) }) : t('f.items', { n: entries.length });
    };
    let lastTap = { i: -1, t: 0 };
    fv.onclick = e => {
      const it = e.target.closest('[data-i]');
      if (!it) { sel.clear(); paintSel(); return; }
      const i = +it.dataset.i, f = entries[i], now = Date.now();
      if (lastTap.i === i && now - lastTap.t < 450 && !e.shiftKey && !e.ctrlKey && !e.metaKey) { lastTap = { i: -1, t: 0 }; open(f); return; }
      lastTap = { i, t: now };
      if (e.shiftKey && anchor != null) { const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)]; sel = new Set(entries.slice(a, b + 1).map(x => x.name)); }
      else if (e.ctrlKey || e.metaKey) { sel.has(f.name) ? sel.delete(f.name) : sel.add(f.name); anchor = i; }
      else { sel = new Set([f.name]); anchor = i; }
      paintSel();
    };
    fv.oncontextmenu = e => {
      e.preventDefault();
      const it = e.target.closest('[data-i]');
      if (!it) return menu(Ctx.at(e), [
        { label: t('f.newdir'), icon: 'folderPlus', run: newDir }, { label: t('f.newfile'), icon: 'filePlus', run: newFile },
        '-', { label: t('upload'), icon: 'upload', run: () => pick(false) }, { label: t('f.updir'), icon: 'folderUp', run: () => pick(true) }]);
      const f = entries[+it.dataset.i];
      if (!sel.has(f.name)) { sel = new Set([f.name]); anchor = +it.dataset.i; paintSel(); }
      const many = sel.size > 1;
      menu(Ctx.at(e), [
        ...(many ? [] : [{ label: t('open'), icon: f.dir ? 'files' : 'ext', run: () => open(f) }]),
        ...(many || f.dir ? [] : [{ label: t('download'), icon: 'download', run: () => { location.href = dl(full(f.name)); } }]),
        ...(isCt() ? [] : ['-', { label: t('fx.copy'), icon: 'copy', run: () => xfer(false) }, { label: t('fx.move'), icon: 'ext', run: () => xfer(true) }]),
        ...(isCt() && !shell ? [] : [...(many ? [] : [{ label: t('rename'), icon: 'pencil', run: () => rename(f) }]),
          '-', { label: many ? t('f.rmn', { n: sel.size }) : t('delete'), icon: 'trash', run: remove }])]);
    };
    fv.onkeydown = e => {
      if (e.target !== fv) return;
      const s = selected();
      if (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); remove(); }
      else if (e.key === 'Backspace') { e.preventDefault(); $('[data-up]', w.body).click(); }
      else if (e.key === 'Enter' && s.length === 1) open(s[0]);
      else if (e.key === 'F2' && s.length === 1) rename(s[0]);
      else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') { e.preventDefault(); sel = new Set(entries.map(f => f.name)); paintSel(); }
      else if (e.key === 'Escape') { sel.clear(); paintSel(); }
    };
    w.el.addEventListener('pointerdown', e => { if (!e.target.closest('input,textarea,button,.crumbs')) setTimeout(() => fv.focus({ preventScroll: true })); });

    let depth = 0;
    w.el.addEventListener('dragenter', e => { if (![...e.dataTransfer.types].includes('Files')) return; e.preventDefault(); depth++; w.el.classList.add('dropping'); });
    w.el.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
    w.el.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; w.el.classList.remove('dropping'); } });
    w.el.addEventListener('drop', async e => { e.preventDefault(); depth = 0; w.el.classList.remove('dropping'); WS.front(w); upload(await dropFiles(e.dataTransfer)); });

    const onPaste = e => {
      if (WS.focus !== w || w.min || (e.target instanceof Element && e.target.closest('input,textarea'))) return;
      const files = [...(e.clipboardData && e.clipboardData.files || [])];
      if (!files.length) return;
      e.preventDefault();
      const n = new Date(), z = v => String(v).padStart(2, '0'), stamp = `${n.getFullYear()}${z(n.getMonth() + 1)}${z(n.getDate())}-${z(n.getHours())}${z(n.getMinutes())}${z(n.getSeconds())}`;
      upload(files.map((f, i) => [f, !f.name || f.name === 'image.png' ? `paste-${stamp}${i ? '-' + i : ''}.${(f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg')}` : f.name]));
    };
    document.addEventListener('paste', onPaste);
    w.onClose(() => document.removeEventListener('paste', onPaste));

    w.refresh = load;
    const placeBtn = $('[data-place]', w.body);
    const paintPlace = () => {
      if (isCt()) { placeBtn.innerHTML = `${icon('containers')}<span translate="no">${esc(place.name || place.ct.slice(0, 12))}</span>`; placeBtn.disabled = true; return; }
      const st = isSt() && Storages.list.find(x => x.id === place.storage);
      placeBtn.innerHTML = `${icon(isSt() ? 'storage' : 'server')}<span translate="no">${esc(isSt() ? (st ? st.name : '…') : (Node.name() || location.hostname))}</span>`;
    };
    const setPlace = safe(async p => {
      place = p && p.storage ? { storage: p.storage } : null;
      store.set('fplace', place);
      cwd = store.get('cwd:' + pkey(), '/'); sel.clear();
      if (isSt() && !Storages.list.length) await Storages.load();
      paintPlace();
      await load(true).catch(async e => { if (isCt()) { if (cwd === '/') throw e; cwd = '/'; return load(); } if (isSt()) { cwd = '/'; await load(); } else throw e; });
    });
    placeBtn.onclick = async () => {
      await Storages.load();
      menu(placeBtn, [{ label: Node.name() || location.hostname, iconHtml: icon('server'), on: !isSt(), run: () => setPlace(null) },
        ...(Storages.list.length ? ['-'] : []), ...Storages.list.map(s => ({ label: s.name, iconHtml: icon('storage'), on: isSt() && place.storage === s.id, run: () => setPlace({ storage: s.id }) }))]);
    };
    const xfer = safe(async move => {
      const items = selected().map(f => ({ name: f.name, dir: f.dir }));
      if (!items.length) return;
      if (await xferDialog({ from: isSt() ? { storage: place.storage } : { node: Node.cur }, fromDir: shown, items }, move)) { sel.clear(); load(); }
    });
    w.setPlace = setPlace;
    if (isSt()) await Storages.load();
    paintPlace();
    w.onNode = () => { paintPlace(); if (isSt() || isCt()) return; cwd = store.get('cwd:' + pkey(), '/'); shown = cwd; entries = []; sel.clear(); render(); return load(true); };
    await load(true).catch(async e => { if (isSt()) { place = null; store.set('fplace', null); paintPlace(); } else if (cwd === '/') throw e; cwd = '/'; await load(); });
  },
};

function openCtFiles(id, node = Node.cur) {
  WS.open('files', `ct:${id}@${node}`);
}

function openPlace(p) {
  store.set('fplace', p && p.storage ? { storage: p.storage } : null);
  const w = WS.wins.find(x => x.type === 'files');
  if (w && w.setPlace) { if (w.min) WS.restore(w); else WS.front(w); w.setPlace(p); }
  else WS.open('files');
}

async function xferDialog(src, move) {
  await Storages.load();
  return new Promise(resolve => {
    const machines = (Node.list.length ? Node.list : [{ id: 'local', local: true, name: location.hostname, online: true }]).filter(n => n.local || n.online);
    const places = [...machines.map(n => ({ key: 'n:' + n.id, spec: { node: n.id }, name: nodeLabel(n.id), ic: 'server' })), ...Storages.list.filter(s => s.status && s.status.ok).map(s => ({ key: 's:' + s.id, spec: { storage: s.id }, name: s.name, ic: 'storage' }))];
    const srcKey = src.from.storage ? 's:' + src.from.storage : 'n:' + src.from.node;
    let cur = (places.find(p => p.key !== srcKey && p.spec.storage) || places.find(p => p.key !== srcKey) || places[0]).key;
    let dir = store.get('xdir:' + cur, '/');
    const n = src.items.length === 1 ? src.items[0].name : String(src.items.length);
    const d = dialog(t(move ? 'fx.movet' : 'fx.copyt', { n }), `<div class="fx"><div class="fx-places" data-places></div><div class="fx-br"><div class="fbar"><button class="btn ghost ib" data-up type="button">${icon('up')}</button><div class="crumbs" data-crumbs></div></div><div class="fx-list" data-list></div></div><div class="pv-err" data-err hidden></div></div>`,
      { size: 'wide', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon(move ? 'ext' : 'copy')}<span>${t('fx.here')}</span></button>` });
    const el = d.el, list = $('[data-list]', el), err = $('[data-err]', el);
    const P = () => places.find(p => p.key === cur);
    const url = p => (P().spec.storage ? `/api/storage/${P().spec.storage}/files?path=` : '/api/files?path=') + encodeURIComponent(p);
    const drawPlaces = () => { $('[data-places]', el).innerHTML = places.map(p => `<button type="button" class="fx-pl ${p.key === cur ? 'on' : ''}" data-k="${esc(p.key)}">${icon(p.ic)}<span translate="no">${esc(p.name)}</span></button>`).join(''); };
    const go = async p => {
      err.hidden = true;
      try {
        const r = await api(url(p), { headers: { 'X-Node': P().spec.node || 'local' } });
        dir = r.path; store.set('xdir:' + cur, dir);
        const parts = dir.split('/').filter(Boolean);
        $('[data-crumbs]', el).innerHTML = `<button type="button" data-p="/">/</button>` + parts.map((x, i) => `<button type="button" data-p="/${parts.slice(0, i + 1).map(esc).join('/')}" translate="no">${esc(x)}</button>`).join('<span class="t4">›</span>');
        const dirs = r.entries.filter(e => e.dir);
        list.innerHTML = dirs.length ? dirs.map(e => `<button type="button" class="fx-d" data-p="${esc(joinP(dir, e.name))}">${icon('files')}<span translate="no">${esc(e.name)}</span></button>`).join('') : `<div class="quiet">${t('f.empty')}</div>`;
      } catch (e) { if (p !== '/') return go('/'); err.hidden = false; err.textContent = errText(e); list.innerHTML = ''; }
    };
    $('[data-places]', el).onclick = e => { const b = e.target.closest('[data-k]'); if (!b) return; cur = b.dataset.k; drawPlaces(); go(store.get('xdir:' + cur, '/')); };
    list.onclick = e => { const b = e.target.closest('[data-p]'); if (b) go(b.dataset.p); };
    $('[data-crumbs]', el).onclick = e => { const b = e.target.closest('[data-p]'); if (b) go(b.dataset.p); };
    $('[data-up]', el).onclick = () => go(dir.replace(/\/[^/]+$/, '') || '/');
    let out = false;
    $('[data-c]', el).onclick = d.close;
    d.onclose = () => resolve(out);
    $('[data-ok]', el).onclick = async e => {
      const b = e.currentTarget; b.classList.add('busy'); b.disabled = true;
      try {
        const r = await api('/api/xfer', { method: 'POST', body: { ...src, to: P().spec, toDir: dir, move } });
        out = true; d.close();
        const j = await jobDialog(r.job, t(move ? 'fx.movet' : 'fx.copyt', { n }));
        if (j.status === 'done') toast(t('fx.done'));
      } catch (er) { err.hidden = false; err.textContent = errText(er); b.classList.remove('busy'); b.disabled = false; }
    };
    drawPlaces();
    go(dir);
  });
}
