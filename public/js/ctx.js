'use strict';
// Right-click everywhere. Order: text fields keep the browser's own menu (spell-check, paste); views that build
// their own menu (files, desk tiles) call preventDefault first; then terminal → text selection → shell parts
// (dock, machine chips, desk cards, title bars) → a row of a list (its own buttons and "more" items) →
// the window → the desktop.
const Ctx = {
  at(e) {
    const kb = (!e.clientX && !e.clientY) || Date.now() - (this.keyAt || 0) < 300; // ContextMenu key / Shift+F10
    if (kb) { const r = e.target.getBoundingClientRect(); return { x: r.left + 12, y: r.top + Math.min(r.height, 28), kb: true }; }
    return { x: e.clientX, y: e.clientY };
  },
  svg(b) { const s = b.querySelector('svg'); return s ? s.outerHTML : ''; },
  label(b) {
    const s = (b.getAttribute('title') || b.getAttribute('aria-label') || b.innerText || b.textContent || '').trim().split('\n')[0].trim().replace(/\s+/g, ' ');
    return s.length > 40 ? s.slice(0, 39) + '…' : s;
  },
  isOpener(b) { return b.matches('[data-more],[data-menu],[data-a="more"],[data-tmore],.more,.more-t') || this.label(b) === t('more'); },
  usable(b) { return !b.disabled && !b.matches('[data-tg],[aria-pressed],.seg button,[role=tab],[data-w]') && !b.closest('.seg,.menu') && this.label(b); },

  // buttons of a row become menu items; a "more" button is opened at the pointer instead
  fromRow(row, pt) {
    const btns = $$('button,[role=button]', row).filter(b => b.closest('.win-b,.desk-apps,#desk') && (b.offsetParent || b.closest('.acts')));
    const opener = btns.find(b => this.isOpener(b) && !b.closest('.acts'));
    const items = [], danger = [];
    for (const b of btns) {
      if (b === opener || !this.usable(b) || this.isOpener(b)) continue;
      const it = { label: this.label(b), iconHtml: this.svg(b), run: () => b.click() };
      const bad = b.classList.contains('danger') || /delete|remove|видал|удал|прибра|убра|forget|забут|забыть/i.test(it.label);
      (bad ? danger : items).push(it);
    }
    const seen = new Set(), uniq = a => a.filter(i => !seen.has(i.label) && seen.add(i.label));
    const all = [...uniq(items), ...(danger.length && items.length ? ['-'] : []), ...uniq(danger)];
    if (opener) { opener.click(); this.merge(all); this.move(pt); return true; }
    if (!all.length) return false;
    menu(pt, all);
    return true;
  },
  // the row's own "more" menu is open: put the row's visible buttons on top of it, so one menu has everything
  merge(items) {
    const m = $$('.menu').pop(); if (!m || !items.length) return;
    const top = document.createDocumentFragment();
    for (const it of items) {
      if (it === '-') { top.append(h('<hr>')); continue; }
      if ([...m.querySelectorAll('.mi span')].some(x => x.textContent === it.label)) continue;
      const b = h(`<button class="mi" role="menuitem">${it.iconHtml || (it.icon ? icon(it.icon) : '')}<span></span></button>`);
      $('span', b).textContent = it.label; b.onclick = () => { m.remove(); it.run(); };
      top.append(b);
    }
    if (top.childNodes.length && m.firstChild) top.append(h('<hr>'));
    m.prepend(top);
  },
  move(pt) {
    requestAnimationFrame(() => {
      const m = $$('.menu').pop(); if (!m) return;
      m.style.left = Math.max(8, Math.min(pt.x, innerWidth - m.offsetWidth - 8)) + 'px';
      m.style.top = Math.max(8, pt.y + m.offsetHeight + 8 > innerHeight ? pt.y - m.offsetHeight : pt.y) + 'px';
    });
  },

  // the smallest block around the pointer that carries its own actions
  row(target, win) {
    const stop = win ? win.body : $('#desk');
    for (let el = target; el && el !== stop && el !== document.body; el = el.parentElement) {
      if (el.matches('.seg,.mo-bar,.fbar,.win-tools,input,textarea,select,label')) return null;
      const r = el.getBoundingClientRect();
      if (r.height > 260 && !el.matches('section,.card,.wcard')) return null;
      const n = $$('button,[role=button]', el).filter(b => this.usable(b) || this.isOpener(b));
      if (n.filter(b => b.offsetParent).length > 8) return null; // a toolbar or a grid of choices, not one item
      if (n.length && r.height >= 28) return el;
    }
    return null;
  },

  winOf(el) { const s = el.closest('.win'); return s && WS.wins.find(w => w.el === s); },
  winItems(w) {
    const tools = $$('.win-tools button', w.el).filter(b => this.usable(b)).map(b => ({ label: this.label(b), iconHtml: this.svg(b), run: () => b.click() }));
    return [...tools, ...(tools.length ? ['-'] : []),
      { label: t('win.min'), icon: 'minus', run: () => WS.minimize(w) },
      { label: t(w.max ? 'cx.restore' : 'win.max'), icon: 'max', run: () => WS.toggleMax(w) },
      '-', { label: t('close'), icon: 'x', run: () => WS.close(w) }];
  },
  deskItems() {
    const open = k => ({ label: t(k === 'term' ? 'terminal' : k), icon: k, run: () => WS.open(k, k === 'term' ? Node.tag('host') : null) });
    const vis = WS.wins.filter(w => !w.min);
    return [...NODE_LAUNCH.map(open), '-', ...GLOBAL_LAUNCH.map(open), '-',
      { label: t('nd.title'), icon: 'server', run: () => WS.open('nodes') },
      ...($('#desk [data-g="gpu"]') ? [{ label: t('gpu.title'), icon: 'gpu', run: () => openMon('gpu', Node.cur) }] : []),
      { label: t('search'), icon: 'search', run: () => Spot.open() },
      { label: t(Palette.get() === 'dark' ? 'palette.light' : 'palette.dark'), icon: Palette.get() === 'dark' ? 'sun' : 'moon', run: togglePalette },
      { label: t('settings'), icon: 'settings', run: () => WS.open('settings') },
      ...(WS.wins.length ? ['-', ...(vis.length ? [{ label: t('w.home'), icon: 'home', run: () => WS.showDesk() }] : []), { label: t('cx.closeall'), icon: 'x', run: () => [...WS.wins].forEach(w => WS.close(w)) }] : [])];
  },
  dockItems(b) {
    const k = b.dataset.k;
    if (k === '@desk') return this.deskItems();
    if (k[0] === '@') { Dock.tray('@more', b); return null; }
    const w = WS.wins.find(x => x.id === (k[0] === '#' ? k.slice(1) : launchId(k)));
    if (!w) return [{ label: t('open'), iconHtml: this.svg(b), run: () => b.click() }];
    return [{ label: t(w.min ? 'cx.show' : 'win.min'), icon: w.min ? 'max' : 'minus', run: () => (w.min ? WS.restore(w) : WS.minimize(w)) },
      { label: t(w.max ? 'cx.restore' : 'win.max'), icon: 'max', run: () => { if (w.min) WS.restore(w); WS.toggleMax(w); } },
      '-', { label: t('close'), icon: 'x', run: () => WS.close(w) }];
  },
  chipItems(b) {
    const id = b.dataset.node, n = Node.get(id) || {}, on = id === 'local' || n.online, cur = Node.cur === id;
    const go = k => () => { Node.set(id); WS.open(k, k === 'term' ? Node.tag('host') : null); };
    return [
      ...(cur ? [] : [{ label: t('cx.switch'), icon: 'server', run: () => Node.set(id) }]),
      ...(on ? [{ label: t('terminal'), icon: 'term', run: () => WS.open('term', id === 'local' ? 'host' : `host@${id}`) },
        { label: t('files'), icon: 'files', run: go('files') }, { label: t('containers'), icon: 'containers', run: go('containers') }, { label: t('apps'), icon: 'apps', run: go('apps') }] : []),
      '-', { label: t('nd.title'), icon: 'server', run: () => WS.open('nodes') }];
  },
  statItems(card) {
    return [...(card && card.dataset.g === 'gpu' ? [{ label: t('gpu.title'), icon: 'gpu', run: () => openMon('gpu', Node.cur) }] : []),{ label: t('monitor'), icon: 'monitor', run: () => WS.open('monitor') },
      { label: t('containers'), icon: 'containers', run: () => WS.open('containers') },
      { label: t('terminal'), icon: 'term', run: () => WS.open('term', Node.tag('host')) }];
  },
  termItems(w, pt) {
    const term = w.term, sel = term.getSelection();
    return [
      ...(sel ? [{ label: t('cx.copy'), icon: 'copy', run: () => copyText(sel).then(() => toast(t('ed.copied'))).catch(e => toast(errText(e), 'err')) }] : []),
      { label: t('cx.paste'), icon: 'download', run: () => this.paste(text => (w.paste ? w.paste(text) : term.paste(text)), () => term.focus()) },
      { label: t('cx.selall'), icon: 'check', run: () => term.selectAll() },
      { label: t('cx.clear'), icon: 'refresh', run: () => term.clear() },
      '-', ...(w.reconnect ? [{ label: t('reconnect'), icon: 'refresh', run: () => w.reconnect() }] : []),
      ...this.winItems(w).filter(i => i !== '-' && !/reconnect/i.test(i.label || '') && i.label !== t('reconnect'))];
  },
  // reading the clipboard needs https; over plain http ask the user to paste into a field instead
  async paste(put, back) {
    if (navigator.clipboard && navigator.clipboard.readText && window.isSecureContext) {
      try { const s = await navigator.clipboard.readText(); if (s) return put(s); return back && back(); } catch {}
    }
    const d = dialog(t('cx.paste'), `<textarea class="inp mono" rows="5" aria-label="${t('cx.paste')}" style="width:100%"></textarea>`,
      { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('cx.paste')}</button>` });
    const ta = $('textarea', d.el); setTimeout(() => ta.focus());
    $('[data-c]', d.el).onclick = () => { d.close(); if (back) setTimeout(back, 50); };
    $('[data-ok]', d.el).onclick = () => { const v = ta.value; d.close(); setTimeout(() => (v ? put(v) : back && back()), 50); };
    ta.addEventListener('paste', () => setTimeout(() => $('[data-ok]', d.el).click()));
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('[data-ok]', d.el).click(); });
  },

  copyItem(tg) {
    const sel = getSelection(), txt = sel && !sel.isCollapsed ? sel.toString().trim() : '';
    if (!txt || !sel.containsNode(tg, true) || tg.closest('input,textarea')) return [];
    return [{ label: t('cx.copy'), icon: 'copy', run: () => copyText(txt).then(() => toast(t('ed.copied'))).catch(() => {}) }];
  },
  handle(e) {
    if (e.shiftKey && e.ctrlKey) return; // Ctrl+Shift+right-click: the browser's own menu
    const tg = e.target;
    // a view drew its own menu (files, containers, desk tiles…): add "Copy" for selected text and focus it for the keyboard
    if (e.defaultPrevented) {
      const m = $$('.menu').pop();
      if (m && tg instanceof Element) { this.merge(this.copyItem(tg)); if (this.at(e).kb) { const f = $('.mi', m); f && f.focus(); } }
      return;
    }
    if (!(tg instanceof Element) || tg.closest('input,textarea,select,[contenteditable=""],[contenteditable=true],.cm-editor,.CodeMirror,a[href]:not([href="#"]),.login,#login')) return;
    if (tg.closest('.menu,dialog,.dlg')) return;
    const pt = this.at(e), w = this.winOf(tg);
    const show = items => { if (!items) { e.preventDefault(); return; } e.preventDefault(); menu(pt, items); };

    if (w && w.term && tg.closest('.termbox')) return show(this.termItems(w, pt));
    const copyIt = this.copyItem(tg);

    const dock = tg.closest('#dock .dock-btn'); if (dock) return show(this.dockItems(dock));
    if (tg.closest('#dock')) return show(this.deskItems());
    const chip = tg.closest('.nchip[data-node]'); if (chip) return show(this.chipItems(chip));
    if (tg.closest('.nchip')) return show([{ label: t('nd.title'), icon: 'server', run: () => WS.open('nodes') }]);
    if (w && tg.closest('.win-h')) return show(this.winItems(w));

    const card = tg.closest('button,[role=button]');
    if (card && (w || tg.closest('#desk')) && !card.matches('.ib,.btn.ghost') && card.getBoundingClientRect().height >= 56 && this.usable(card))
      return show([...copyIt, { label: t('open') + ' · ' + this.label(card), iconHtml: this.svg(card), run: () => card.click() }, ...(w ? ['-', ...this.winItems(w)] : [])]);
    if (w) {
      const row = this.row(tg, w);
      if (row) {
        e.preventDefault();
        if (copyIt.length) { menu(pt, [...copyIt, '-', ...this.winItems(w)]); return; }
        if (this.fromRow(row, pt)) return;
      }
      return show([...copyIt, ...(copyIt.length ? ['-'] : []), ...this.winItems(w)]);
    }
    if (tg.closest('#desk')) {
      if (tg.closest('#desk [data-stats] > *')) {
        const off = tg.closest('.dk-off'); if (off && this.fromRow(off, pt)) return e.preventDefault();
        return show([...copyIt, ...this.statItems(tg.closest('#desk [data-stats] > *'))]);
      }
      const row = this.row(tg, null);
      if (row && !copyIt.length) { e.preventDefault(); if (this.fromRow(row, pt)) return; }
    }
    show([...copyIt, ...(copyIt.length ? ['-'] : []), ...this.deskItems()]);
  },
};
document.addEventListener('contextmenu', e => Ctx.handle(e));
document.addEventListener('keydown', e => {
  if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) Ctx.keyAt = Date.now();
  if (e.key === 'Escape' && $('.menu')) { $$('.menu').forEach(m => m.remove()); e.stopPropagation(); e.preventDefault(); }
}, true);
