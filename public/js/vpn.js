'use strict';

const vpnApi = (node, p) => `/api/vpn/${encodeURIComponent(node)}${p}`;

function saveText(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

const fileSafe = (s, alt = 'vpn') => { const a = String(s).replace(/[^A-Za-z0-9_=+.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 15); return /[A-Za-z0-9]/.test(a) ? a : alt; };

function vpnAgo(sec) {
  if (!sec) return t('vp.never');
  const d = Date.now() / 1000 - sec;
  if (d < 180) return t('vp.online');
  return t('vp.seen', { t: fmtAgoRc(sec * 1000) });
}

function showConfig(title, r, file) {
  const d = dialog(title, `<div class="vp-res">
      ${r.qr ? `<div class="vp-qr">${r.qr}</div>` : ''}
      <div class="vp-side">
        ${r.address ? `<div class="t3">${t('vp.addr')} <b class="mono" translate="no">${esc(r.address)}</b></div>` : ''}
        <pre class="vp-conf" translate="no"></pre>
        ${r.warning ? `<div class="t-warn">${esc(t('vp.w.' + r.warning) === 'vp.w.' + r.warning ? r.warning : t('vp.w.' + r.warning))}</div>` : ''}
      </div></div>`,
  { size: 'wide', foot: `<button class="btn" data-cp>${icon('copy')}<span>${t('ed.copy')}</span></button><button class="btn pri" data-dl>${icon('download')}<span>${esc(file)}</span></button>` });
  $('pre', d.el).textContent = r.config;
  $('[data-dl]', d.el).onclick = () => saveText(file, r.config);
  $('[data-cp]', d.el).onclick = safe(async () => { await copyText(r.config); toast(t('ed.copied')); });
}

function endpointDialog(node, kind, tun, cur, port) {
  return new Promise(resolve => {
    const d = dialog(t('vp.out'), `<div class="bk-form">
      <label class="field"><span>${t('vp.endpoint')}</span><input class="in mono" name="ep" placeholder="home.example.net${kind === 'wg' ? ':' + (port || 51820) : ''}" value="${esc(cur.endpoint || '')}" translate="no"></label>
      ${kind === 'wg' ? `<label class="field"><span>DNS</span><input class="in mono" name="dns" placeholder="1.1.1.1" value="${esc(cur.dns || '')}" translate="no"></label>` : ''}
      <div class="pv-err" data-err hidden></div></div>`,
    { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${t('save')}</button>` });
    let ok = false;
    d.onclose = () => resolve(ok);
    $('[data-c]', d.el).onclick = d.close;
    $('[name=ep]', d.el).focus();
    $('[data-ok]', d.el).onclick = async () => {
      try {
        await api(vpnApi(node, `/${kind}/${encodeURIComponent(tun)}/settings`), { method: 'PUT', body: { endpoint: $('[name=ep]', d.el).value.trim(), dns: kind === 'wg' ? $('[name=dns]', d.el).value.trim() : '' } });
        ok = true; d.close();
      } catch (e) { const x = $('[data-err]', d.el); x.hidden = false; x.textContent = errText(e); }
    };
  });
}

function addDeviceDialog(row, tun, kind) {
  return new Promise(resolve => {
    const node = row.node.id, s = tun.settings || {};
    const needEp = kind === 'wg' ? !s.endpoint : !s.endpoint && !tun.template;
    let mode = 'server';
    const d = dialog(t('vp.add.t', { n: tun.name }), `<div class="bk-form">
      <label class="field"><span>${t('vp.dev')}</span><input class="in" name="nm" maxlength="32" placeholder="${kind === 'wg' ? t('vp.dev.ph') : 'phone-anna'}" autocomplete="off"></label>
      <div class="field"><span>${t('vp.route')}</span><span data-seg></span></div>
      ${needEp ? `<label class="field"><span>${t('vp.endpoint')}</span><input class="in mono" name="ep" placeholder="home.example.net" translate="no"></label>` : ''}
      <div class="pv-err" data-err hidden></div></div>`,
    { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon('plus')}<span>${t('vp.create')}</span></button>` });
    $('[data-seg]', d.el).append(Seg.make([['server', t('vp.srv')], ['home', t('vp.home')], ['full', t('vp.full')]], 'server', v => { mode = v; }));
    let out = false;
    d.onclose = () => resolve(out);
    $('[data-c]', d.el).onclick = d.close;
    const nm = $('[name=nm]', d.el); nm.focus();
    const ok = $('[data-ok]', d.el);
    nm.onkeydown = e => { if (e.key === 'Enter') ok.click(); };
    ok.onclick = async () => {
      const err = $('[data-err]', d.el); err.hidden = true;
      const name = nm.value.trim();
      if (!name) return nm.focus();
      if (kind === 'ov' && !/^[A-Za-z0-9_-]{1,32}$/.test(name)) { err.hidden = false; err.textContent = t('e.bad_client_name'); return; }
      ok.disabled = true; ok.classList.add('busy');
      try {
        const ep = $('[name=ep]', d.el);
        if (ep) {
          if (!ep.value.trim()) { ep.focus(); throw new Error('need_endpoint'); }
          await api(vpnApi(node, `/${kind}/${encodeURIComponent(tun.name)}/settings`), { method: 'PUT', body: { endpoint: ep.value.trim(), dns: s.dns || '' } });
        }
        const r = kind === 'wg'
          ? await api(vpnApi(node, `/wg/${encodeURIComponent(tun.name)}/peers`), { method: 'POST', body: { name, mode, port: tun.port } })
          : await api(vpnApi(node, `/ov/${encodeURIComponent(tun.name)}/clients`), { method: 'POST', body: { name, mode } });
        out = true; d.close();
        showConfig(name, r, `${fileSafe(name, r.address ? 'vpn-' + r.address.split('.').pop() : 'vpn')}.${kind === 'wg' ? 'conf' : 'ovpn'}`);
      } catch (e) { err.hidden = false; err.textContent = errText(e); ok.disabled = false; ok.classList.remove('busy'); }
    };
  });
}

function createWgDialog(rows, pre) {
  return new Promise(resolve => {
    const ok = rows.filter(r => r.node.online && r.state && r.state.supported);
    const used = (r, k) => new Set(((r.state && (k === 'wg' ? r.state.wireguard : r.state.openvpn)) || []).map(x => x.name));
    let kind = 'wg';
    const d = dialog(t('vp.new'), `<div class="bk-form">
      <div class="field"><span>${t('vp.kind')}</span><span data-kind></span></div>
      <label class="field"><span>${t('rs.target')}</span><select class="in" name="node">${ok.map(r => `<option value="${esc(r.node.id)}" ${r.node.id === pre ? 'selected' : ''}>${esc(r.node.name)}</option>`).join('')}</select></label>
      <div class="bk-grid"><label class="field"><span>${t('vp.port')}</span><input class="in mono" name="port" value="51820" inputmode="numeric"></label>
      <label class="field"><span>${t('vp.subnet')}</span><input class="in mono" name="subnet" value="10.8.0.0/24" translate="no"></label></div>
      <label class="field"><span>${t('vp.endpoint')}</span><input class="in mono" name="ep" placeholder="home.example.net" translate="no"></label>
      <div class="rs-warn"><span class="chip">${t('vp.new.fw')}</span></div>
      <div class="pv-err" data-err hidden></div></div>`,
    { size: 'narrow', foot: `<button class="btn" data-c>${t('cancel')}</button><button class="btn pri" data-ok>${icon('plus')}<span>${t('vp.create')}</span></button>` });
    const f = n => $(`[name=${n}]`, d.el);
    const port = () => { const p = f('port'); $('.rs-warn .chip', d.el).textContent = t('vp.new.fw', { p: p.value || (kind === 'wg' ? 51820 : 1194) }); };
    f('port').oninput = port; port();
    $('[data-kind]', d.el).append(Seg.make([['wg', 'WireGuard'], ['ov', 'OpenVPN']], 'wg', v => {
      kind = v;
      if (['51820', '1194', ''].includes(f('port').value)) f('port').value = v === 'wg' ? '51820' : '1194';
      if (['10.8.0.0/24', '10.9.0.0/24', ''].includes(f('subnet').value)) f('subnet').value = v === 'wg' ? '10.8.0.0/24' : '10.9.0.0/24';
      port();
    }));
    let out = false;
    d.onclose = () => resolve(out);
    $('[data-c]', d.el).onclick = d.close;
    $('[data-ok]', d.el).onclick = async () => {
      const err = $('[data-err]', d.el); err.hidden = true;
      const r = ok.find(x => x.node.id === f('node').value);
      const iface = kind === 'wg' ? ['wg0', 'wg1', 'wg2', 'wg3'].find(x => !used(r, 'wg').has(x)) || 'wg9'
        : ['server', 'server1', 'server2', 'server3'].find(x => !used(r, 'ov').has(x)) || 'server9';
      try {
        const body = { port: +f('port').value || (kind === 'wg' ? 51820 : 1194), subnet: f('subnet').value.trim(), endpoint: f('ep').value.trim() };
        const res = await api(vpnApi(r.node.id, kind === 'wg' ? '/wg' : '/ov'), { method: 'POST', body: kind === 'wg' ? { ...body, iface } : { ...body, name: iface } });
        out = true; d.close();
        await jobDialog(res.job, t('vp.new'));
      } catch (e) { err.hidden = false; err.textContent = errText(e); }
    };
  });
}

Types.vpn = {
  title: 'vp.title', icon: 'shield', size: [960, 680], global: true,
  mount(w) {
    w.tool(`<button class="btn">${icon('plus')}<span class="hide-xs">${t('vp.new')}</span></button>`).onclick = safe(async () => { if (await createWgDialog(rows)) load(); });
    w.body.innerHTML = `<div class="vp st-page"><div class="mo-wait"><span class="dot inf pulse"></span></div></div>`;
    const box = $('.vp', w.body);
    let rows = [];
    const peerRow = (row, tn, p) => {
      const on = p.handshake && Date.now() / 1000 - p.handshake < 180;
      const ip = (p.allowedIps || '').split(',')[0].replace(/\/32$/, '');
      return `<div class="vp-row" data-pk="${esc(p.publicKey)}"><span class="dot ${on ? 'ok' : ''}"></span>
        <span class="grow vp-nm"><b translate="no">${esc(p.name || p.publicKey.slice(0, 10) + '…')}</b><span class="t3"><span class="mono" translate="no">${esc(ip)}</span> · ${esc(vpnAgo(p.handshake))}${p.endpoint && on ? ` · <span class="mono" translate="no">${esc(p.endpoint.replace(/:\d+$/, ''))}</span>` : ''}</span></span>
        ${p.rx || p.tx ? `<span class="t3 num vp-tr">↓ ${fmtB(p.tx)} · ↑ ${fmtB(p.rx)}</span>` : ''}
        <button class="btn ghost ib" data-act="ren" title="${t('rename')}">${icon('pencil')}</button>
        ${p.hasConfig ? `<button class="btn ghost ib" data-act="qr" title="${t('vp.qr')}">${icon('download')}</button>` : ''}
        <button class="btn ghost ib" data-act="rm" title="${t('delete')}">${icon('trash')}</button></div>`;
    };
    const clientRow = c => `<div class="vp-row" data-cn="${esc(c.name)}"><span class="dot ${c.connected ? 'ok' : c.status === 'valid' ? '' : 'err'}"></span>
      <span class="grow vp-nm"><b translate="no">${esc(c.name)}</b><span class="t3">${c.status !== 'valid' ? t('vp.st.' + c.status) : c.connected ? `${t('vp.online')} · <span class="mono" translate="no">${esc((c.virtual || c.real || '').replace(/:\d+$/, ''))}</span>` : esc(t('vp.until', { d: c.expires }))}</span></span>
      ${c.connected ? `<span class="t3 num vp-tr">↓ ${fmtB(c.tx)} · ↑ ${fmtB(c.rx)}</span>` : ''}
      ${c.status === 'valid' ? `<button class="btn ghost ib" data-act="ovpn" title="${t('vp.file')}">${icon('download')}</button><button class="btn ghost ib" data-act="revoke" title="${t('vp.revoke')}">${icon('trash')}</button>` : ''}</div>`;
    const wgPanel = (row, tn) => `<section class="mo-panel vp-tun" data-kind="wg" data-tun="${esc(tn.name)}">
      <header><span class="ico-sq">${icon('shield')}</span><span class="grow st-h"><b translate="no">${esc(tn.name)} · WireGuard</b><span class="t3" translate="no">UDP ${tn.port || '—'} · ${esc(tn.address || '')}</span></span>
        <span class="chip ${tn.up ? 'ok' : ''}">${t(tn.up ? 'vp.up' : 'vp.down')}</span></header>
      <div class="vp-bar">
        <button class="btn ghost vp-ep" data-act="ep">${icon('globe')}<span translate="no" class="${tn.settings.endpoint ? '' : 't-warn'}">${esc(tn.settings.endpoint || t('vp.noep'))}</span></button>
        ${tn.internet === false ? `<button class="btn ghost vp-net" data-act="net">${icon('info')}<span class="t-warn">${t('vp.nonet')}</span></button>` : ''}
        <span class="grow"></span>
        <button class="btn ghost" data-act="${tn.up ? 'stop' : 'start'}">${icon(tn.up ? 'stop' : 'play')}<span>${t(tn.up ? 'stop' : 'start')}</span></button>
        <button class="btn pri" data-act="add">${icon('plus')}<span>${t('vp.adddev')}</span></button></div>
      <div class="vp-rows">${tn.peers.length ? tn.peers.map(p => peerRow(row, tn, p)).join('') : `<div class="vp-none t4">${t('vp.nodev')}</div>`}</div></section>`;
    const ovPanel = (row, tn) => `<section class="mo-panel vp-tun" data-kind="ov" data-tun="${esc(tn.name)}">
      <header><span class="ico-sq">${icon('shield')}</span><span class="grow st-h"><b translate="no">${esc(tn.name)} · OpenVPN</b><span class="t3" translate="no">${esc((tn.proto || 'udp').toUpperCase())} ${tn.port} · ${esc(tn.network || '')}</span></span>
        <span class="chip ${tn.active ? 'ok' : ''}">${t(tn.active ? 'vp.up' : 'vp.down')}</span></header>
      <div class="vp-bar">
        <button class="btn ghost vp-ep" data-act="ep">${icon('globe')}<span translate="no" class="${tn.settings.endpoint || tn.template ? '' : 't-warn'}">${esc(tn.settings.endpoint || (tn.template ? t('vp.fromtpl') : t('vp.noep')))}</span></button>
        <span class="grow"></span>
        <button class="btn ghost" data-act="${tn.active ? 'stop' : 'start'}">${icon(tn.active ? 'stop' : 'play')}<span>${t(tn.active ? 'stop' : 'start')}</span></button>
        ${tn.pki && !tn.problem ? `<button class="btn pri" data-act="add">${icon('plus')}<span>${t('vp.adddev')}</span></button>` : ''}</div>
      ${!tn.pki ? `<div class="vp-note t-warn">${t('vp.nopki')}</div>` : tn.problem ? `<div class="vp-note t-warn">${t('e.' + tn.problem)}</div>` : ''}
      <div class="vp-rows">${(() => {
        // revoked and expired certificates stay in the PKI forever; keep them out of the way
        const live = tn.clients.filter(c => c.status === 'valid'), old = tn.clients.filter(c => c.status !== 'valid');
        return (live.length ? live.map(clientRow).join('') : `<div class="vp-none t4">${t('vp.nodev')}</div>`)
          + (old.length ? `<details class="vp-old"><summary>${icon('chevron')}<span>${t('vp.old')}</span><span class="t3">${old.length}</span></summary>${old.map(clientRow).join('')}</details>` : '');
      })()}</div></section>`;
    const extra = row => {
      const out = [];
      for (const c of row.containers || []) out.push(`<div class="vp-row vp-ct"><span class="ico-sq">${icon('containers')}</span><span class="grow vp-nm"><b translate="no">${esc(c.name)}</b><span class="t3"><span translate="no">${esc(c.image)}</span> · ${t('vp.inct')}${c.udp.length ? ` · UDP ${c.udp.join(', ')}` : ''}</span></span>
        <span class="chip ${c.state === 'running' ? 'ok' : ''}">${t(c.state === 'running' ? 'vp.up' : 'vp.down')}</span>
        ${c.web.length && c.state === 'running' ? `<a class="btn ghost" target="_blank" rel="noopener" href="http://${esc(row.node.local ? location.hostname : row.node.host)}:${c.web[0]}">${icon('ext')}<span>${t('vp.openui')}</span></a>` : ''}</div>`);
      const ts = row.state && row.state.tailscale;
      if (ts) out.push(`<div class="vp-row vp-ct"><span class="ico-sq">${icon('net')}</span><span class="grow vp-nm"><b>Tailscale</b><span class="t3">${ts.state === 'Running' ? `<span class="mono" translate="no">${esc((ts.ips || [])[0] || '')}</span> · ${esc(t('vp.ts', { a: ts.online, b: ts.peers }))}` : esc(ts.state)}</span></span><span class="chip ${ts.state === 'Running' ? 'ok' : ''}">${t(ts.state === 'Running' ? 'vp.up' : 'vp.down')}</span></div>`);
      return out.length ? `<div class="vp-extra">${out.join('')}</div>` : '';
    };
    const nodeBlock = row => {
      const n = row.node, s = row.state || {};
      const head = `<div class="vp-node-h"><span class="dot ${n.online ? 'ok' : 'err'}"></span><b translate="no">${esc(n.name || location.hostname)}</b>${n.local ? `<span class="chip">${t('nd.this')}</span>` : ''}${s.lanIp ? `<span class="t3 mono" translate="no">${esc(s.lanIp)}</span>` : ''}</div>`;
      if (!n.online) return `<div class="vp-node">${head}<div class="vp-none t4">${t('nd.offline')}</div></div>`;
      if (s.error) return `<div class="vp-node">${head}<div class="vp-none t-err">${esc(errText(new Error(s.error)))}</div></div>`;
      const tuns = [...(s.wireguard || []).map(x => wgPanel(row, x)), ...(s.openvpn || []).map(x => ovPanel(row, x))];
      const ex = extra(row);
      const empty = !tuns.length && !ex;
      return `<div class="vp-node" data-node="${esc(n.id)}">${head}${tuns.join('')}${ex}
        ${empty ? `<div class="vp-empty"><span class="t3">${s.supported ? t('vp.empty') : t('vp.linux')}</span>${s.supported ? `<button class="btn" data-act="new">${icon('plus')}<span>${t('vp.new')}</span></button>` : ''}</div>` : ''}</div>`;
    };
    const draw = () => { box.innerHTML = rows.map(nodeBlock).join(''); };
    const load = async () => { rows = await api('/api/vpn'); draw(); };
    w.refresh = load;
    box.onclick = safe(async e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const nodeEl = b.closest('[data-node]'), row = rows.find(r => r.node.id === nodeEl.dataset.node), node = row.node.id;
      const act = b.dataset.act;
      if (act === 'new') { if (await createWgDialog(rows, node)) load(); return; }
      const tEl = b.closest('[data-tun]'), kind = tEl.dataset.kind;
      const tn = (kind === 'wg' ? row.state.wireguard : row.state.openvpn).find(x => x.name === tEl.dataset.tun);
      const base = `/${kind}/${encodeURIComponent(tn.name)}`;
      if (act === 'ep') { if (await endpointDialog(node, kind, tn.name, tn.settings || {}, tn.port)) load(); return; }
      if (act === 'add') { if (await addDeviceDialog(row, tn, kind)) load(); return; }
      if (act === 'net') {
        if (!await confirmBox(t('vp.nonet.q', { n: tn.name }), { okText: t('vp.nonet.fix') })) return;
        b.disabled = true; b.classList.add('busy');
        try { const r = await api(vpnApi(node, `${base}/internet`), { method: 'POST' }); toast(t(r.ok ? 'vp.nonet.ok' : 'vp.nonet.part'), r.ok ? 'ok' : 'warn'); } finally { await load(); }
        return;
      }
      if (act === 'start' || act === 'stop') {
        if (act === 'stop' && !await confirmBox(t('vp.stop.q', { n: tn.name }), { okText: t('stop') })) return;
        b.disabled = true; b.classList.add('busy');
        try { await api(vpnApi(node, `${base}/${act}`), { method: 'POST' }); } finally { await load(); }
        return;
      }
      if (act === 'qr') {
        const pk = b.closest('[data-pk]').dataset.pk, p = tn.peers.find(x => x.publicKey === pk);
        const r = await api(vpnApi(node, `${base}/peers/conf?key=${encodeURIComponent(pk)}`));
        return showConfig(p.name || 'peer', r, `${fileSafe(p.name, 'vpn-' + (p.allowedIps || '').split('/')[0].split('.').pop())}.conf`);
      }
      if (act === 'ren') {
        const pk = b.closest('[data-pk]').dataset.pk, p = tn.peers.find(x => x.publicKey === pk);
        const nm = await ask(t('rename'), p.name || '');
        if (!nm || nm === p.name) return;
        await api(vpnApi(node, `${base}/peers/name?key=${encodeURIComponent(pk)}`), { method: 'PUT', body: { name: nm } });
        return load();
      }
      if (act === 'rm') {
        const pk = b.closest('[data-pk]').dataset.pk, p = tn.peers.find(x => x.publicKey === pk);
        if (!await confirmBox(t('vp.rm.q', { n: p.name || pk.slice(0, 10) }))) return;
        const r = await api(vpnApi(node, `${base}/peers?key=${encodeURIComponent(pk)}`), { method: 'DELETE' });
        toast(r && r.warning ? t('vp.removed') + ' · ' + t('vp.w.live_sync') : t('vp.removed'), r && r.warning ? 'warn' : undefined); return load();
      }
      const cn = b.closest('[data-cn]') && b.closest('[data-cn]').dataset.cn;
      if (act === 'ovpn') {
        const r = await api(vpnApi(node, `${base}/clients/conf?name=${encodeURIComponent(cn)}`));
        return saveText(`${fileSafe(cn)}.ovpn`, r.config);
      }
      if (act === 'revoke') {
        if (!await confirmBox(t('vp.revoke.q', { n: cn }), { okText: t('vp.revoke') })) return;
        const r = await api(vpnApi(node, `${base}/clients?name=${encodeURIComponent(cn)}`), { method: 'DELETE' });
        toast(t(r.restarted ? 'vp.revoked.r' : 'vp.revoked')); return load();
      }
    });
    load().catch(e => { box.innerHTML = `<div class="mo-empty t-err">${esc(errText(e))}</div>`; });
    w.poll(async () => { if (!document.querySelector('.scrim')) await load(); }, 15000);
  },
};
