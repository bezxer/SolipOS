'use strict';
// GPU users: who holds the video memory on a machine and how to make each one let go. Lives in Monitoring →
// Video cards (full) and Overview (short); the desk GPU card and every "GPU" link open that page.
const GPU_COLORS = ['var(--c-blue)', 'var(--c-amber)', 'var(--c-green)', 'var(--c-rose)', 'var(--c-cyan)', 'var(--c-orange)'];
const gpuInk = p => (p > 90 ? 'var(--ink-err)' : p > 75 ? 'var(--ink-warn)' : 'var(--text)');
const fmtMiB = m => fmtB(Math.max(0, m) * 1048576);

const GpuView = {
  // root: element to fill; node: machine id; short: Overview variant (top users only, link to the full page)
  mount(root, { node, short = false, onEmpty } = {}) {
    const H = { headers: { 'X-Node': node } };
    let d = null, seq = 0, dead = false;
    const busy = new Set();
    root.classList.add('gpv');
    root.innerHTML = `<header><b>${t('gpu.users')}</b><span class="t3" data-n></span><span class="grow"></span>
      ${short ? `<button class="btn ghost sm" data-full>${t('gpu.manage')}</button>` : `<button class="btn ghost sm" data-auto>${icon('moon')}<span></span></button>`}</header>
      <div class="gpv-cards" data-cards></div><div class="gpv-list" data-list><div class="gpv-wait"><span class="dot inf pulse"></span></div></div>`;
    const autoBtn = $('[data-auto]', root);
    if (short) $('[data-full]', root).onclick = () => openMon('gpu', node);

    const autoTag = u => {
      if (!u.container || u.state !== 'running') return '';
      if (u.keep) return `<span class="gp-tag" title="${t('gpu.keep.on')}">${icon('pin')}${t('gpu.keep.short')}</span>`;
      if (u.autoIn == null) return '';
      return `<span class="gp-tag">${icon('moon')}${t(u.autoHow === 'free' ? 'gpu.auto.free' : 'gpu.auto.sleep', { n: Math.ceil(u.autoIn / 60e3) })}</span>`;
    };

    const draw = () => {
      if (dead || !d) return;
      const list = $('[data-list]', root), cards = $('[data-cards]', root);
      if (!d.nvidia) { root.hidden = !!short; cards.innerHTML = ''; list.innerHTML = `<div class="gpv-none">${t('gpu.none')}</div>`; if (onEmpty) onEmpty(); return; }
      root.hidden = false;
      const using = d.users.filter(u => u.mem > 0);
      const rest = d.users.filter(u => !(u.mem > 0) && (u.state !== 'running' || u.kind || u.ports.length));
      const color = new Map(using.map((u, i) => [u.id, GPU_COLORS[i % GPU_COLORS.length]]));
      const total = d.gpus.reduce((a, g) => a + g.memTotal, 0) || 1;
      $('[data-n]', root).textContent = using.length ? String(using.length) : '';
      if (autoBtn) {
        $('span', autoBtn).textContent = d.auto.enabled ? t('gpu.auto.on', { n: d.auto.minutes }) : t('gpu.auto.off');
        autoBtn.classList.toggle('on', d.auto.enabled); autoBtn.title = t('gpu.auto.t');
      }

      // one line per card: who sits on which card, how full it is
      cards.innerHTML = d.gpus.map(g => {
        const mine = using.filter(u => u.procs.some(p => p.gpu === g.index));
        const other = Math.max(0, g.memUsed - mine.reduce((a, u) => a + u.mem, 0)), free = Math.max(0, g.memTotal - g.memUsed);
        const seg = (mem, c, title) => (mem > 0 ? `<i style="flex:${mem} 0 0;background:${c}" title="${esc(title)}"></i>` : '');
        return `<div class="gpv-card"><span class="nm" translate="no">${esc(g.name.replace(/^NVIDIA\s+/i, ''))}${d.gpus.length > 1 ? ` <span class="t4">#${g.index}</span>` : ''}</span>
          <div class="gp-bar" role="img" aria-label="${esc(`${g.name}: ${fmtMiB(g.memUsed)} / ${fmtMiB(g.memTotal)}`)}">${mine.map(u => seg(u.mem, color.get(u.id), `${u.app || u.container || u.name} · ${fmtMiB(u.mem)}`)).join('')}${seg(other, 'var(--text4)', t('gpu.other') + ' · ' + fmtMiB(other))}${seg(free, 'transparent', t('gpu.freeMem') + ' · ' + fmtMiB(free))}</div>
          <span class="v"><b style="color:${gpuInk(g.memUsed / g.memTotal * 100)}">${fmtMiB(g.memUsed)}</b> / ${fmtMiB(g.memTotal)}</span></div>`;
      }).join('');

      const row = u => {
        const on = u.state === 'running' || u.state === 'host', use = u.mem > 0, isBusy = busy.has(u.id);
        const name = u.container ? (u.app && u.app !== u.container ? u.app : u.container) : u.name;
        const sub = u.container ? [u.app && u.app !== u.container ? u.container : null, u.image].filter(Boolean).join(' · ') : `PID ${u.pid}`;
        const B = (how, ic, label) => `<button class="btn ghost gp-b" data-how="${how}" ${isBusy ? 'disabled' : ''} title="${esc(label)}">${icon(ic)}<span>${label}</span></button>`;
        const more = u.container && !short ? `<button class="btn ghost ib" data-more title="${t('more')}" aria-label="${t('more')}" ${isBusy ? 'disabled' : ''}>${icon('dots')}</button>` : '';
        // one main action per row, only where it does something for the GPU; the rest is in "⋯"
        const main = !u.container ? '' : u.state === 'sleeping' ? B('start', 'play', t('gpu.wake')) : !on ? B('start', 'play', t('start'))
          : use && u.kind ? B('free', 'eraser', t('gpu.free')) : use && u.ports.length ? B('sleep', 'moon', t('gpu.sleep')) : '';
        const state = u.state === 'sleeping' ? `<span class="gp-tag inf">${icon('moon')}${t('gpu.sleeping')}</span>`
          : !on ? `<span class="gp-tag">${t('gpu.stopped')}</span>` : `<span class="gp-tag">${t('gpu.idle')}</span>`;
        return `<div class="gp-row${isBusy ? ' busy' : ''}" data-id="${esc(u.id)}">
          <span class="gp-dot${use ? '' : ' off'}" style="${use ? '--c:' + color.get(u.id) : ''}"></span>
          <div class="gp-who"><b translate="no">${esc(name)}</b><span class="mono" translate="no">${esc(sub)}</span></div>
          <div class="gp-use">${use
            ? `<b>${fmtMiB(u.mem)}</b><span>${Math.round(u.mem / total * 100)}%${u.sm != null ? ' · ' + t('gpu.computeN', { n: Math.round(u.sm) }) : ''}</span>${autoTag(u)}`
            : state}</div>
          <div class="gp-acts">${isBusy ? `<span class="dot inf pulse"></span>` : short ? '' : main + more}</div>
        </div>`;
      };
      const shown = short ? using.slice(0, 4) : using;
      list.innerHTML = (shown.length ? shown.map(row).join('') : `<div class="gpv-none">${icon('check')}<span>${t('gpu.nobody')}</span></div>`)
        + (!short && rest.length ? `<div class="gpv-h2">${t('gpu.rest')}<span class="t3">${rest.length}</span></div>${rest.map(row).join('')}` : '');
    };

    const load = async () => {
      const my = ++seq;
      const r = await api('/api/gpu', H);
      if (my !== seq || dead) return;
      d = r; draw();
    };

    const act = async (u, how) => {
      const name = u.app || u.container;
      if (how === 'stop' && !await confirmBox(t('gpu.stop.q', { n: name }), { okText: t('stop') })) return;
      if (how === 'restart' && !await confirmBox(t('gpu.restart.q', { n: name }), { okText: t('restart') })) return;
      if (how === 'sleep' && u.sm > 15 && !await confirmBox(t('gpu.sleep.q', { n: name }), { okText: t('gpu.sleep') })) return;
      const before = d.gpus.reduce((a, g) => a + g.memUsed, 0);
      busy.add(u.id); draw();
      try {
        await api(`/api/gpu/${u.id.slice(0, 12)}/${how}`, { method: 'POST', ...H });
        await load();
        const freed = before - d.gpus.reduce((a, g) => a + g.memUsed, 0);
        toast(how === 'start' ? t('gpu.started', { n: name }) : how === 'sleep' ? t('gpu.slept', { n: name, s: fmtMiB(Math.max(0, freed)) })
          : freed > 64 ? t('gpu.freed', { s: fmtMiB(freed), n: name }) : t('gpu.done', { n: name }));
      } catch (e) { toast(errText(e), 'err'); } finally { busy.delete(u.id); draw(); }
    };
    const logs = u => { if (Node.cur !== node) Node.set(node); WS.open('logs', 'c:' + u.id); };
    const menuItems = u => {
      if (u.state !== 'running') return [{ label: t(u.state === 'sleeping' ? 'gpu.wake' : 'start'), icon: 'play', run: () => act(u, 'start') }, '-', { label: t('logs'), icon: 'logs', run: () => logs(u) }];
      const keep = { label: t(u.keep ? 'gpu.keep.off' : 'gpu.keep.on'), icon: 'pin', on: !!u.keep, run: safe(async () => { await api('/api/gpu/keep', { method: 'POST', body: { name: u.container, keep: !u.keep }, ...H }); await load(); }) };
      return [
        ...(u.mem > 0 && u.kind ? [{ label: t('gpu.free'), icon: 'eraser', run: () => act(u, 'free') }] : []),
        ...(u.ports.length || u.kind ? [{ label: t('gpu.sleep'), icon: 'moon', run: () => act(u, 'sleep') }] : []),
        { label: t('restart'), icon: 'restart', run: () => act(u, 'restart') },
        { label: t('stop'), icon: 'stop', run: () => act(u, 'stop') },
        '-', ...(u.autoHow ? [keep] : []), { label: t('logs'), icon: 'logs', run: () => logs(u) }];
    };
    const userOf = el => { const r = el.closest('[data-id]'); return r && d && d.users.find(x => x.id === r.dataset.id); };

    root.addEventListener('click', e => {
      if (autoBtn && e.target.closest('[data-auto]')) {
        const a = d.auto, set = body => safe(async () => { d.auto = await api('/api/gpu/auto', { method: 'PUT', body }); await load(); })();
        menu(autoBtn, [{ label: t('gpu.auto.off'), on: !a.enabled, run: () => set({ enabled: false }) }, '-',
          ...[5, 10, 15, 30, 60].map(m => ({ label: t('gpu.auto.on', { n: m }), on: a.enabled && a.minutes === m, run: () => set({ enabled: true, minutes: m }) }))]);
        return;
      }
      const m = e.target.closest('[data-more]');
      if (m && !m.disabled) {
        const u = userOf(m); if (!u) return;
        const mainLabel = (m.closest('[data-id]').querySelector('[data-how] span') || {}).textContent;
        const items = menuItems(u).filter(i => i === '-' || i.label !== mainLabel);
        menu(m, items.filter((i, k) => !(i === '-' && (k === 0 || items[k - 1] === '-'))));
        return;
      }
      const b = e.target.closest('[data-how]');
      if (b && !b.disabled) { const u = userOf(b); if (u) act(u, b.dataset.how); return; }
      if (short && e.target.closest('.gp-row')) openMon('gpu', node);
    });
    root.addEventListener('contextmenu', e => {
      const u = e.target.closest('.gp-row') && userOf(e.target); if (!u || !u.container || short) return;
      e.preventDefault(); menu(Ctx.at(e), menuItems(u));
    });

    const tick = setInterval(() => { if (!document.hidden && !busy.size && root.isConnected) load().catch(() => {}); }, 4000);
    load().catch(() => { if (short) root.hidden = true; });
    return { load, destroy() { dead = true; clearInterval(tick); } };
  },
};

// the separate GPU window is now Monitoring → Video cards; keep the type so old links and saved layouts still work
Types.gpu = {
  size: [480, 200], title: 'gpu.title', icon: 'gpu',
  mount(w) { const node = Node.cur; setTimeout(() => { WS.close(w); openMon('gpu', node); }); },
};
