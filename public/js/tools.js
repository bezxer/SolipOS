'use strict';
Types.edit = {
  size: [820, 600],
  title: p => basename(String(p).replace(/^(st:[^:]+|ct:[^:]+):/, '')), icon: 'file',
  async mount(w) {
    const m = String(w.arg).match(/^st:([^:]+):(.*)$/), c = String(w.arg).match(/^ct:([\w.-]+)@([^:]+):(.*)$/);
    const base = c ? `/api/containers/${c[1]}/fs` : m ? `/api/storage/${m[1]}/files` : '/api/files', fpath = c ? c[3] : m ? m[2] : w.arg;
    const A = (u, o = {}) => api(u, c ? { ...o, headers: { ...(o.headers || {}), 'X-Node': c[2] } } : o);
    if (c) w.node = c[2];
    const save = w.tool(`<button class="btn pri">${icon('save')}<span>${t('save')}</span></button>`);
    w.body.innerHTML = `<div class="sub mono bar-row" translate="no"></div><textarea class="editor" spellcheck="false" translate="no"></textarea>`;
    $('.sub', w.body).textContent = fpath;
    const ta = $('textarea', w.body);
    try { ta.value = (await A(base + '/read?path=' + encodeURIComponent(fpath))).content; }
    catch (e) { ta.disabled = true; save.disabled = true; ta.value = errText(e); return; }
    let clean = ta.value;
    const mark = () => w.title(basename(fpath) + (ta.value !== clean ? ' •' : ''));
    const doSave = safe(async () => { await A(base + '/write', { method: 'PUT', body: { path: fpath, content: ta.value } }); clean = ta.value; mark(); toast(t('saved')); });
    save.onclick = doSave;
    ta.oninput = mark;
    ta.onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); doSave(); }
      if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end'); mark(); }
    };
  },
};

Types.compose = {
  size: [760, 640],
  title: n => n + ' · compose', icon: 'code',
  async mount(w) {
    const name = w.arg, url = `/api/apps/${encodeURIComponent(name)}/compose`;
    const prevB = w.tool(`<button class="btn ghost" hidden>${icon('undo')}<span>${t('cmp.prev')}</span></button>`);
    const apply = w.tool(`<button class="btn pri">${icon('play')}<span>${t('apply')}</span></button>`);
    w.body.innerHTML = `<div class="cmp-bar"><span class="mono t3" data-file translate="no"></span><span class="chip warn" data-held hidden>${t('cmp.held')}</span><span class="grow"></span><span class="t4" data-pos></span></div>
      <div class="cmp-ed"><pre class="cmp-ln" aria-hidden="true"></pre><textarea class="editor" spellcheck="false" translate="no" wrap="off"></textarea></div>`;
    const ta = $('textarea', w.body), ln = $('.cmp-ln', w.body), pos = $('[data-pos]', w.body);
    let d = await api(url), clean = d.yaml;
    const paintInfo = () => {
      $('[data-file]', w.body).textContent = d.file;
      $('[data-held]', w.body).hidden = !d.held;
      prevB.hidden = !d.prev;
    };
    const lines = () => { const n = ta.value.split('\n').length; if (ln._n !== n) { ln._n = n; ln.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); } ln.scrollTop = ta.scrollTop; };
    const caret = () => { const b = ta.value.slice(0, ta.selectionStart).split('\n'); pos.textContent = `${b.length}:${b[b.length - 1].length + 1}`; };
    const mark = () => w.title(name + ' · compose' + (ta.value !== clean ? ' •' : ''));
    ta.value = d.yaml; paintInfo(); lines(); mark();
    ta.oninput = () => { lines(); mark(); };
    ta.onscroll = () => { ln.scrollTop = ta.scrollTop; };
    ta.onkeyup = ta.onclick = caret;
    prevB.onclick = () => { if (d.prev == null) return; ta.value = d.prev; lines(); mark(); toast(t('cmp.prev.t')); };
    apply.onclick = safe(async () => {
      const r = await api(url, { method: 'PUT', body: { yaml: ta.value } });
      const j = await jobDialog(r.job, t('app.updating', { n: name })); refreshAll();
      if (j.status !== 'done') return; // the file on disk was put back; the text stays here to fix
      clean = ta.value; d = await api(url); paintInfo(); mark();
      toast(t('app.updated', { n: name }));
    });
    ta.onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); apply.click(); }
      if (e.key === 'Tab') {
        e.preventDefault();
        const s0 = ta.selectionStart, s1 = ta.selectionEnd, v = ta.value, a = v.lastIndexOf('\n', s0 - 1) + 1;
        if (s0 === s1 && !e.shiftKey) ta.setRangeText('  ', s0, s1, 'end');
        else { // indent / outdent the selected lines
          const blk = v.slice(a, s1), out = blk.split('\n').map(l => (e.shiftKey ? l.replace(/^ {1,2}/, '') : '  ' + l)).join('\n');
          ta.setRangeText(out, a, s1, 'select');
        }
        lines(); mark();
      }
      if (e.key === 'Enter') { // keep the indentation of the line (YAML lives on it), one level more after "key:"
        const s0 = ta.selectionStart, v = ta.value, a = v.lastIndexOf('\n', s0 - 1) + 1, line = v.slice(a, s0);
        const ind = line.match(/^\s*(- )?/)[0].replace('- ', '  ') + (/:\s*$/.test(line) ? '  ' : '');
        e.preventDefault(); ta.setRangeText('\n' + ind, s0, ta.selectionEnd, 'end'); lines(); mark();
      }
    };
  },
};


Types.logs = {
  size: [880, 520],
  title: a => t('logs') + ' · ' + a.slice(2, a[0] === 'c' ? 14 : 99), icon: 'logs',
  async mount(w) {
    const kind = w.arg[0], ref = w.arg.slice(2);
    const sel = w.tool(`<select class="in sm" style="width:96px">${[100, 300, 1000, 5000].map(n => `<option ${n === 300 ? 'selected' : ''}>${n}</option>`).join('')}</select>`);
    w.tool(`<button class="btn ghost ib" title="${t('refresh')}">${icon('refresh')}</button>`).onclick = safe(() => load());
    w.body.innerHTML = `<pre class="log" translate="no"></pre>`;
    const pre = $('pre', w.body);
    if (kind === 'c') api(`/api/containers/${ref}/inspect`).then(d => w.title(t('logs') + ' · ' + d.Name.slice(1))).catch(() => {});
    let first = true;
    const load = async () => {
      const url = kind === 'c' ? `/api/containers/${ref}/logs?tail=${sel.value}` : kind === 's' ? `/api/stacks/${encodeURIComponent(ref)}/logs?tail=${sel.value}` : `/api/apps/${encodeURIComponent(ref)}/logs?tail=${sel.value}`;
      const txt = await api(url);
      const bottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      pre.textContent = txt || '—';
      if (bottom || first) pre.scrollTop = pre.scrollHeight; first = false;
    };
    sel.onchange = safe(() => { first = true; return load(); });
    await load(); w.poll(load, 3000);
  },
};

Types.term = {
  size: [860, 520],
  title: a => { const x = a.split('@')[0]; return t('terminal') + ' · ' + (x === 'host' ? t('host') : x.slice(0, 12)); }, icon: 'term',
  async mount(w) {
    w.tool(`<button class="btn ghost ib" title="${t('reconnect')}">${icon('refresh')}</button>`).onclick = () => connect();
    w.body.innerHTML = `<div class="termbox"></div>`;
    const [target, node] = w.arg.split('@');
    w.node = node || 'local';
    if (target !== 'host') api(`/api/containers/${target}/inspect`, { headers: { 'X-Node': w.node } }).then(d => w.title(t('terminal') + ' · ' + d.Name.slice(1))).catch(() => {});
    const term = w.term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: cssVar('--font-mono'), theme: xtermTheme(), scrollback: 5000, allowProposedApi: false });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit); term.open($('.termbox', w.body));
    const refit = () => { if (!w.el.hidden) try { fit.fit(); } catch {} };
    const ro = new ResizeObserver(refit); ro.observe($('.termbox', w.body));
    const onPal = () => { term.options.theme = xtermTheme(); };
    document.addEventListener('palette', onPal);
    let ws = null;
    const connect = () => {
      if (ws) { ws.onclose = null; ws.close(); }
      term.reset(); refit();
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws/${target === 'host' ? 'terminal' : 'exec/' + target}?cols=${term.cols}&rows=${term.rows}${node ? '&node=' + encodeURIComponent(node) : ''}`);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = e => (e.data === '\x00noshell' ? term.write(`\x1b[33m${t('term.noshell')}\x1b[0m\r\n`) : term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data)));
      ws.onclose = () => term.write(`\r\n\x1b[90m[${t('term.closed')}]\x1b[0m\r\n`);
      term.focus();
    };
    term.onData(d => ws && ws.readyState === 1 && ws.send(JSON.stringify({ t: 'i', d })));
    // Paste: send the text as typed, without the bracketed-paste markers (ESC[200~ … ESC[201~). When the shell on the
    // other side is not expecting them (sh, a password prompt, a program that left the mode on) they show up as "~"
    // and junk around the command. The trailing newline is dropped so a pasted command waits for Enter.
    w.paste = text => {
      const clean = String(text).replace(/\x1b\[20[01]~/g, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').replace(/\n/g, '\r');
      if (clean && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'i', d: clean }));
      term.scrollToBottom(); term.focus();
    };
    term.textarea.addEventListener('paste', e => {
      e.preventDefault(); e.stopImmediatePropagation();
      w.paste((e.clipboardData || window.clipboardData).getData('text/plain'));
    }, true);
    term.onResize(({ cols, rows }) => ws && ws.readyState === 1 && ws.send(JSON.stringify({ t: 'r', c: cols, r: rows })));
    w.el.addEventListener('mousedown', () => setTimeout(() => term.focus()));
    w.reconnect = () => connect();
    w.onClose(() => { ro.disconnect(); document.removeEventListener('palette', onPal); if (ws) { ws.onclose = null; ws.close(); } term.dispose(); });
    requestAnimationFrame(connect);
  },
};

document.addEventListener('click', e => {
  const m = e.target.closest('.acts > [data-more]'); if (!m) return;
  e.stopPropagation();
  const btns = $$('.btn:not([data-more])', m.parentNode).filter(b => !b.offsetParent);
  const danger = btns.filter(b => b.classList.contains('danger')), rest = btns.filter(b => !b.classList.contains('danger'));
  menu(m, [...rest.map(b => ({ label: b.title, iconHtml: b.innerHTML, run: () => b.click() })), ...(danger.length && rest.length ? ['-'] : []), ...danger.map(b => ({ label: b.title, iconHtml: b.innerHTML, run: () => b.click() }))]);
}, true);

// Restart / stop / start take seconds (a stop waits up to 10 s for the process). Until the call returns, the item shows
// "Перезапуск…" with a pulsing dot wherever it is listed (desk tile, Apps, Containers), its actions are disabled, and a
// toast says how it ended — before, nothing on screen changed and it was unclear whether the click did anything.
const Pending = {
  m: new Map(),
  get(...keys) { for (const k of keys) if (k && this.m.has(k)) return this.m.get(k); return null; },
  // a container is also busy while its app or compose stack is being restarted
  ofCt(c) { const l = c.Labels || {}, p = l['com.docker.compose.project']; return this.get('c:' + c.Id, p && 's:' + p, p && 'a:' + p, l['solipos.app'] && 'a:' + l['solipos.app']); },
  label: a => t('pd.' + a),
  async run(key, act, name, fn) {
    if (this.m.has(key)) return;
    const a = act === 'unpause' ? 'start' : act;
    this.m.set(key, a); this.paint();
    let ok = false;
    try { const r = await fn(); ok = !r || r.status !== 'error'; return r; }
    finally { this.m.delete(key); this.paint(); refreshAll(); if (ok && t('pd.' + a + '.ok') !== 'pd.' + a + '.ok') toast(t('pd.' + a + '.ok', { n: name })); }
  },
  paint() { WS.wins.forEach(w => w.repaint && w.repaint()); if (booted) Desk.draw(); },
};

function refreshAll() { WS.wins.forEach(w => w.refresh && w.refresh().catch(() => {})); if (booted) Desk.apps().catch(() => {}); }
