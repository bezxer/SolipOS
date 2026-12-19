'use strict';
const PW_METRICS = [
  ['cpu_int_mt', 'MB/s'], ['cpu_int_1t', 'MB/s'], ['cpu_fp_mt', 'GFLOPS'], ['cpu_fp_1t', 'GFLOPS'], ['cpu_hash_1t', 'MB/s'], ['mem_bw_gbs', 'GB/s'],
  ['disk_seq_read_mbs', 'MB/s'], ['disk_seq_write_mbs', 'MB/s'], ['disk_rand_iops', 'IOPS'], ['net_mbps', 'Mbit/s'],
  ['gpu_fp32_gflops', 'GFLOPS'], ['gpu_fp16_gflops', 'GFLOPS'], ['gpu_mem_bw_gbs', 'GB/s'],
];
const PW_PEAK = { mem_bw_gbs: 'mem_bw_gbs', net_mbps: 'net_mbps', gpu_fp32_gflops: 'gpu_fp32_gflops', gpu_mem_bw_gbs: 'gpu_mem_bw_gbs' };
const pwNum = (v, unit) => (v == null ? '—' : fmtV(v, unit === 'IOPS' ? '' : unit, v >= 100 ? 0 : undefined) + (unit === 'IOPS' ? ' IOPS' : ''));
const pwRatio = r => t('mo.pw.ratio', { x: r.toLocaleString(LANG === 'en' ? 'en-US' : LANG, { maximumFractionDigits: r >= 10 ? 0 : r >= 1 ? 1 : 2 }) });
const fmtGB = b => (b ? `${(b / 2 ** 30).toFixed(b >= 10 * 2 ** 30 ? 0 : 1)} GB` : '—');
const fmtCache = b => (!b ? '' : b >= 2 ** 20 ? `${Math.round(b / 2 ** 20)} MB` : `${Math.round(b / 1024)} KB`);
const fmtWhen = ms => new Date(ms).toLocaleString(LANG === 'en' ? 'en-GB' : LANG, { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });

const MonPower = {
  async mount(mon) {
    const pg = mon.pg, node = mon.node;
    let profile = store.get('mon.profile', 'quick'), d = null, poll = null;
    pg.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    const load = async () => {
      d = await api(`/api/mon/power?node=${encodeURIComponent(node)}`);
      if (mon.sec !== 'power' || mon.node !== node) return;
      if (poll && d.bench && d.bench.running && $('[data-run]', pg)) drawRun(); else draw();
      const running = d.bench && d.bench.running;
      if (running && !poll) poll = setInterval(() => load().catch(() => {}), 1000);
      if (!running && poll) { clearInterval(poll); poll = null; }
    };
    mon.page = { close: () => clearInterval(poll) };
    const draw = () => {
      const inv = d.inv, last = d.last, r = last ? last.results : {}, b = d.bench, run = b && b.running;
      const neck = d.neck && d.neck.weak;
      const idx = (k, v) => `<div class="mo-tile pw-idx"><span class="t3">${t('mo.pw.' + k)}</span><b>${v != null ? v.toLocaleString(LANG === 'en' ? 'en-US' : LANG) : '—'}</b><span class="t4 mo-td">${v != null ? pwRatio(v / 1000) : t('mo.pw.norun')}</span></div>`;
      pg.innerHTML = `<div class="mo-tiles">${idx('compute', last && last.compute)}${idx('storage', last && last.storage)}
          <div class="mo-tile pw-idx"><span class="t3">${t('mo.pw.neck')}</span><b class="pw-neck">${neck ? esc(t('mo.pw.part.' + neck)) : last ? t('mo.pw.balanced') : '—'}</b><span class="t4 mo-td">${last ? esc(fmtWhen(last.at)) : ''}</span></div></div>
        <section class="mo-panel pw-run"><header><b>${t('mo.pw.bench')}</b><span class="grow"></span></header><div class="pw-run-b" data-run></div></section>
        <div class="mo-grid pw-grid">
          <section class="mo-panel"><header><b>${t('mo.pw.results')}</b>${last ? `<span class="t3">${t('mo.pw.prof.' + last.profile)}${last.maxTemp ? ` · ${fmtV(last.maxTemp, '°C')}` : ''}</span>` : ''}</header>${MonPower.results(r, inv)}</section>
          <section class="mo-panel"><header><b>${t('mo.pw.caps')}</b></header>${MonPower.caps(d.caps)}</section>
          <section class="mo-panel"><header><b>${t('mo.pw.passport')}</b></header>${MonPower.passport(inv)}</section>
          ${d.history.length ? `<section class="mo-panel"><header><b>${t('mo.pw.history')}</b></header><table class="mo-tbl pw-hist"><tbody>${d.history.map(h => `<tr><td class="num t3">${esc(fmtWhen(h.at))}</td><td class="t3">${t('mo.pw.prof.' + h.profile)}</td><td class="r num">${h.compute ?? '—'}</td><td class="r num t3">${h.storage ?? '—'}</td><td class="t-err ell">${h.error ? esc(pwErr(h.error)) : ''}</td></tr>`).join('')}</tbody></table></section>` : ''}
        </div>`;
      drawRun();
    };
    const drawRun = () => {
      const last = d.last, b = d.bench, run = b && b.running;
      const box = $('[data-run]', pg);
      if (run) {
        const step = b.steps[b.stepIdx];
        box.innerHTML = `<div class="pw-prog"><span class="mo-bar1 pw-bar"><i style="width:${Math.round((b.progress || 0) * 100)}%"></i></span><span class="num t3">${Math.round((b.progress || 0) * 100)}%</span></div>
          <div class="pw-row"><span class="dot inf pulse"></span><span>${step ? esc(t('mo.b.' + step.id)) : ''}</span><span class="t4">${b.stepIdx + 1} / ${b.steps.length}${b.eta ? ` · ~${b.eta}s` : ''}${b.maxTemp ? ` · ${fmtV(b.maxTemp, '°C')}` : ''}</span><span class="grow"></span><button class="btn" data-cancel>${icon('stop')}<span>${t('cancel')}</span></button></div>`;
      } else {
        box.innerHTML = `<div class="pw-row"><span data-prof></span><span class="grow"></span>${d.status !== 'online' ? `<span class="t4">${t('nd.offline')}</span>` : ''}<button class="btn pri" data-go ${d.status !== 'online' ? 'disabled' : ''}>${icon('play')}<span>${t('mo.pw.go')}</span></button></div>
          ${d.fail ? `<div class="t-err">${esc(pwErr(d.fail.error))}</div>` : ''}${last && last.throttle ? `<div class="t-warn">${t('mo.pw.throttle')}</div>` : ''}`;
        $('[data-prof]', box).replaceWith(Seg.make([['quick', t('mo.pw.prof.quick')], ['full', t('mo.pw.prof.full')]], profile, v => { profile = v; store.set('mon.profile', v); }));
      }
    };
    pg.onclick = safe(async e => {
      if (e.target.closest('[data-go]')) { await api('/api/mon/power/bench', { method: 'POST', body: { node, profile } }); await load(); }
      if (e.target.closest('[data-cancel]')) { await api('/api/mon/power/cancel', { method: 'POST', body: { node } }); await load(); }
    });
    try { await load(); } catch (e) { pg.innerHTML = `<div class="mo-wait">${esc(errText(e))}</div>`; }
  },
  results(r, inv) {
    const rows = PW_METRICS.filter(([k]) => r[k]);
    if (!rows.length) return `<div class="mo-empty t3">${t('mo.pw.norun')}</div>`;
    const peak = (inv && inv.peak) || {};
    return `<table class="mo-tbl pw-res"><tbody>${rows.map(([k, u]) => {
      const m = r[k], p = peak[PW_PEAK[k]];
      return `<tr><td>${esc(t('mo.m.' + k))}${m.detail ? ` <span class="t4" translate="no">${esc(m.detail)}</span>` : ''}</td><td class="r num"><b>${pwNum(m.value, u)}</b></td><td class="r num t4">${p ? `/ ${pwNum(p, u)}` : ''}</td></tr>`;
    }).join('')}</tbody></table>`;
  },
  caps(list) {
    if (!list || !list.length) return `<div class="mo-empty t3">—</div>`;
    return `<table class="mo-tbl pw-caps"><tbody>${list.map(c => {
      let label = t('mo.cap.' + c.id, { b: c.b }), v;
      if (c.id === 'llm_tps') { label += ` <span class="t4">${t('mo.cap.on.' + c.where)}</span>`; v = `${fmtV(c.value, '')} ${t('mo.cap.tps')}`; }
      else if (c.unit === 'B') v = `${c.value}B${c.extra ? ` <span class="t4">· Q8 ${c.extra}B</span>` : ''}`;
      else if (c.id === 'fileshare') v = `${fmtV(c.value, 'MB/s', 0)} <span class="t4">· ${t('mo.pw.part.' + c.limit)}</span>`;
      else v = String(c.value);
      return `<tr title="${esc(c.how)}"><td>${label}</td><td class="r num"><b>${v}</b></td></tr>`;
    }).join('')}</tbody></table>`;
  },
  passport(inv) {
    if (!inv) return `<div class="mo-empty t3">—</div>`;
    const c = inv.cpu || {}, h = inv.host || {};
    const row = (k, v) => (v ? `<tr><td class="t3">${t('mo.pp.' + k)}</td><td translate="no">${v}</td></tr>` : '');
    const dimm = inv.dimms && inv.dimms.length ? `${inv.dimms.length} × ${esc(fmtGB(inv.dimms[0].size))} ${esc(inv.dimms[0].type || '')}${inv.memSpeed ? ` · ${inv.memSpeed} MT/s` : ''}${inv.memChannels ? ` · ${t('mo.pp.ch', { n: inv.memChannels })}` : ''}${inv.ecc ? ' · ECC' : ''}` : '';
    return `<table class="mo-tbl pw-pp"><tbody>
      ${row('cpu', esc(c.model))}
      ${row('cores', `${c.cores} / ${c.threads}${c.sockets > 1 ? ` · ${c.sockets} × CPU` : ''}${c.mhz ? ` · ${(c.mhz / 1000).toFixed(2)} GHz` : ''}`)}
      ${row('isa', esc((c.isa || []).join(' · ')))}
      ${row('cache', [c.l2 && `L2 ${fmtCache(c.l2)}`, c.l3 && `L3 ${fmtCache(c.l3)}`].filter(Boolean).join(' · '))}
      ${row('ram', esc(fmtGB(inv.ram)) + (inv.swap ? ` <span class="t4">+ swap ${esc(fmtGB(inv.swap))}</span>` : ''))}
      ${row('dimms', dimm)}
      ${(inv.gpus || []).map(g => row('gpu', `${esc(g.name)}${g.vram ? ` · ${esc(fmtGB(g.vram))}` : ''}${g.pcie ? ` · PCIe ${esc(g.pcie)}` : ''}${g.driver ? ` <span class="t4">${esc(g.driver)}</span>` : ''}`)).join('')}
      ${(inv.disks || []).map(x => row('disk', `${esc(x.name)} · ${esc(fmtB(x.size))} · ${esc(x.kind.toUpperCase())}${x.model ? ` <span class="t4">${esc(x.model)}</span>` : ''}`)).join('')}
      ${(inv.nics || []).map(n => row('nic', `${esc(n.name)}${n.speed ? ` · ${n.speed >= 1000 ? n.speed / 1000 + ' Gbit/s' : n.speed + ' Mbit/s'}` : ''}`)).join('')}
      ${row('os', esc([h.platform, h.platformVersion, h.kernel && `· ${h.kernel}`, h.virt && `· ${h.virt}`].filter(Boolean).join(' ')))}
    </tbody></table>`;
  },
};

function pwErr(e) {
  const [k, rest] = String(e).split(/:(.*)/s);
  const key = 'e.' + k.trim();
  return I18N.uk[key] ? t(key) + (rest && k.trim() === 'bench_overheat' ? ` · ${rest.trim()}` : '') : e;
}

const MonCompare = {
  async mount(mon, box) {
    box.innerHTML = `<div class="mo-wait"><span class="dot inf pulse"></span></div>`;
    const f = await api('/api/mon/power/fleet').catch(() => null);
    if (!f || mon.sec !== 'fleet') return;
    const cols = [['compute', 'idx'], ['storage', 'idx'], ['cpu_int_mt', 'MB/s'], ['cpu_int_1t', 'MB/s'], ['cpu_fp_mt', 'GFLOPS'], ['mem_bw_gbs', 'GB/s'], ['disk_seq_read_mbs', 'MB/s'], ['disk_rand_iops', 'IOPS'], ['net_mbps', 'Mbit/s'], ['gpu_fp32_gflops', 'GFLOPS']];
    const get = (n, k) => (k === 'compute' || k === 'storage' ? n[k] : n.results && n.results[k] ? n.results[k].value : null);
    const used = cols.filter(([k]) => f.nodes.some(n => get(n, k) != null));
    const best = Object.fromEntries(used.map(([k]) => [k, Math.max(...f.nodes.map(n => get(n, k) || 0))]));
    const list = f.nodes.slice().sort((a, b) => (b.compute || 0) - (a.compute || 0));
    if (!used.length) { box.innerHTML = `<div class="mo-empty t3">${t('mo.pw.norunall')}</div>`; return; }
    box.innerHTML = `<div class="pw-cmp-wrap"><table class="mo-tbl pw-cmp"><thead><tr><th>${t('mo.t.machine')}</th>${used.map(([k]) => `<th class="r">${esc(t(k === 'compute' || k === 'storage' ? 'mo.pw.' + k : 'mo.ms.' + k))}</th>`).join('')}<th class="r">RAM</th><th class="r">VRAM</th></tr></thead><tbody>
      ${list.map(n => `<tr class="click" data-node="${esc(n.id)}"><td translate="no"><b>${esc(n.name)}</b><span class="t4 ell mo-cmd">${esc(n.cpu ? `${n.cpu.model} · ${n.cpu.cores}/${n.cpu.threads}` : '')}</span></td>
        ${used.map(([k, u]) => { const v = get(n, k); return `<td class="r num">${v == null ? '<span class="t4">—</span>' : `<b>${u === 'idx' ? v.toLocaleString(LANG === 'en' ? 'en-US' : LANG) : pwNum(v, u)}</b><span class="pw-cb"><i style="width:${Math.max(3, v / best[k] * 100)}%"></i></span>`}</td>`; }).join('')}
        <td class="r num t3">${fmtGB(n.ram)}</td><td class="r num t3">${n.vram ? fmtGB(n.vram) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
    box.onclick = e => { const r = e.target.closest('tr[data-node]'); if (r) { mon.node = r.dataset.node; mon.save(); mon.go('power'); } };
  },
};

const MON_HELP = ['levels', 'reading', 'charts', 'history', 'alerts', 'notify', 'rules', 'anomalies', 'power', 'index', 'caps', 'machines', 'export'];
const MonHelp = {
  mount(mon) {
    mon.pg.innerHTML = `<div class="pw-help">${MON_HELP.map(k => `<section class="mo-panel"><header><b>${t('mo.h.' + k)}</b></header><p>${t('mo.h.' + k + '.t')}</p></section>`).join('')}</div>`;
  },
};
