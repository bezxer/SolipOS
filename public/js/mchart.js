'use strict';
const MC = {
  colors() {
    const p = Palette.get();
    if (this._p === p && this._c) return this._c;
    const v = n => cssVar(n);
    this._p = p;
    this._c = {
      text: v('--text'), text2: v('--text2'), text3: v('--text3'), text4: v('--text4'), line: v('--border'), lineS: v('--border-s'), bg: v('--glass'),
      ok: v('--ok'), warn: v('--warn'), err: v('--err'), inf: v('--inf'),
      series: ['--c-blue', '--c-green', '--c-amber', '--c-cyan', '--c-orange', '--c-rose', '--text2', '--ink-inf', '--ink-ok', '--ink-warn'].map(v),
    };
    return this._c;
  },
  alpha(c, a) {
    if (c.startsWith('#')) {
      const n = c.length === 4 ? c.slice(1).split('').map(x => x + x).join('') : c.slice(1, 7);
      return `rgba(${parseInt(n.slice(0, 2), 16)},${parseInt(n.slice(2, 4), 16)},${parseInt(n.slice(4, 6), 16)},${a})`;
    }
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return c;
    const p = m[1].split(',').map(x => x.trim());
    return `rgba(${p[0]},${p[1]},${p[2]},${a})`;
  },
  lvColor(lv, alarm) {
    const c = this.colors();
    if (!lv) return c.text2;
    return alarm === false ? c.inf : lv === 2 ? c.err : c.warn;
  },
  fit(cv) {
    const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1;
    const w = Math.max(10, Math.round(r.width)), hh = Math.max(10, Math.round(r.height));
    if (cv.width !== w * d || cv.height !== hh * d) { cv.width = w * d; cv.height = hh * d; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    return { ctx, w, h: hh };
  },
  // smooth line through the points without overshoot (monotone cubic, Fritsch–Carlson): peaks stay where the data
  // is, a flat zero stays flat, and the curve never dips below 0 between two zeros
  curve(ctx, P, cont) {
    const n = P.length; if (!n) return;
    cont ? ctx.lineTo(P[0][0], P[0][1]) : ctx.moveTo(P[0][0], P[0][1]);
    if (n < 3) { for (let i = 1; i < n; i++) ctx.lineTo(P[i][0], P[i][1]); return; }
    const d = new Array(n - 1), m = new Array(n);
    for (let i = 0; i < n - 1; i++) { const dx = P[i + 1][0] - P[i][0]; d[i] = dx ? (P[i + 1][1] - P[i][1]) / dx : 0; }
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (!d[i]) { m[i] = m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], hh = a * a + b * b;
      if (hh > 9) { const k = 3 / Math.sqrt(hh); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
    }
    for (let i = 0; i < n - 1; i++) {
      const [x0, y0] = P[i], [x1, y1] = P[i + 1], dx = (x1 - x0) / 3;
      ctx.bezierCurveTo(x0 + dx, y0 + m[i] * dx, x1 - dx, y1 - m[i + 1] * dx, x1, y1);
    }
  },
  grad(ctx, col, y0, y1, a0, a1) {
    const g = ctx.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0, this.alpha(col, a0)); g.addColorStop(1, this.alpha(col, a1));
    return g;
  },
  // split a series into runs without gaps (null or a pause longer than 2.5 steps)
  runs(ts, arr, gap, ok = v => v != null) {
    const out = []; let cur = null;
    for (let j = 0; j < arr.length; j++) {
      if (!ok(arr[j]) || (cur && ts[j] - ts[j - 1] > gap)) { if (cur) out.push(cur); cur = null; if (!ok(arr[j])) continue; }
      (cur || (cur = [])).push(j);
    }
    if (cur) out.push(cur);
    return out;
  },
  bucket(ts, arr, bms) {
    const t = [], v = []; let cur = null, sum = 0, cnt = 0;
    const flush = () => { if (cur != null) { t.push((cur + 0.5) * bms); v.push(cnt ? sum / cnt : null); } };
    for (let j = 0; j < ts.length; j++) {
      const b = Math.floor(ts[j] / bms);
      if (b !== cur) { flush(); cur = b; sum = 0; cnt = 0; }
      if (arr[j] != null) { sum += arr[j]; cnt++; }
    }
    flush();
    return { t, v };
  },
  nice(min, max, n = 4) {
    if (!(max > min)) { max = min + 1; }
    const span = max - min, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
    const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step, ticks = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(10));
    return { lo, hi, ticks };
  },
};

function fmtV(v, unit = '', digits) {
  if (v == null || !Number.isFinite(v)) return '—';
  let u = unit, x = v;
  if (u === 'MiB' && Math.abs(x) >= 1024) { x /= 1024; u = 'GiB'; }
  if (u === 'GiB' && Math.abs(x) >= 1024) { x /= 1024; u = 'TiB'; }
  if (u === 'Mbit/s') { if (Math.abs(x) >= 1000) { x /= 1000; u = 'Gbit/s'; } else if (Math.abs(x) < 1 && x !== 0) { x *= 1000; u = 'kbit/s'; } }
  if (u === 'MiB/s' && Math.abs(x) < 1 && x !== 0) { x *= 1024; u = 'KiB/s'; }
  const a = Math.abs(x);
  const d = digits != null ? digits : a >= 100 || u === '°C' || u === 'rpm' || u === 'MHz' ? 0 : a >= 10 ? 1 : a >= 1 || a === 0 ? (u === '%' ? 1 : 2) : 2;
  const s = x.toLocaleString(LANG === 'en' ? 'en-US' : LANG, { minimumFractionDigits: 0, maximumFractionDigits: d });
  return u ? (u === '%' || u === '°C' ? s + u : `${s} ${u}`) : s;
}

const fmtTime = (ms, span) => {
  const d = new Date(ms), o = span > 2 * 86400e3 ? { day: '2-digit', month: '2-digit' } : span > 3600e3 * 6 ? { hour: '2-digit', minute: '2-digit' } : span > 600e3 ? { hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit', second: '2-digit' };
  return d.toLocaleString(LANG === 'en' ? 'en-GB' : LANG, o);
};
const fmtStamp = ms => new Date(ms).toLocaleString(LANG === 'en' ? 'en-GB' : LANG, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

class Series {
  constructor(keys) { this.keys = keys; this.t = []; this.v = Object.fromEntries(keys.map(k => [k, []])); this.step = 1000; }
  load(d) {
    this.step = d.step;
    const n = Math.max(0, ...Object.values(d.series).map(a => a.length));
    this.t = Array.from({ length: n }, (_, i) => d.start + i * d.step);
    for (const k of this.keys) this.v[k] = (d.series[k] || []).slice(0, n).concat(Array(Math.max(0, n - (d.series[k] || []).length)).fill(null));
  }
  push(t, values, from) {
    if (this.t.length && t <= this.t[this.t.length - 1]) return;
    this.t.push(t);
    for (const k of this.keys) this.v[k].push(values[k] ?? null);
    let cut = 0;
    while (cut < this.t.length && this.t[cut] < from) cut++;
    if (cut) { this.t.splice(0, cut); for (const k of this.keys) this.v[k].splice(0, cut); }
  }
  last(k) { const a = this.v[k]; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]; return null; }
}

class Chart {
  constructor(el, def, host) {
    this.el = el; this.def = def; this.host = host; this.hidden = new Set();
    this.keys = def.dims.map(d => `${def.id}.${d.id}`);
    this.s = new Series(this.keys);
    this.cv = $('canvas', el); this.leg = $('.mc-leg', el); this.tip = $('.mc-tip', el);
    this.bind();
    this.legend();
  }
  get range() { return this.host.view ? this.host.view() : this.host.window(); }
  bind() {
    const cv = this.cv;
    let drag = null;
    cv.addEventListener('pointermove', e => {
      const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
      if (drag) { drag.x1 = x; this.draw(); return; }
      this.host.cross(this.xToT(x), this);
    });
    cv.addEventListener('pointerleave', () => { if (!drag) this.host.cross(null, this); });
    cv.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const r = cv.getBoundingClientRect();
      drag = { x0: e.clientX - r.left, x1: e.clientX - r.left };
      cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener('pointerup', () => {
      if (!drag) return;
      const a = Math.min(drag.x0, drag.x1), b = Math.max(drag.x0, drag.x1);
      drag = null; this.dragBox = null;
      if (b - a > 8) this.host.zoom(this.xToT(a), this.xToT(b));
      else this.draw();
    });
    cv.addEventListener('dblclick', () => this.host.zoom(null));
    this._drag = () => drag;
    this.leg.addEventListener('click', e => {
      const b = e.target.closest('[data-k]'); if (!b) return;
      const k = b.dataset.k;
      if (e.altKey || e.metaKey) { const solo = this.hidden.size === this.keys.length - 1 && !this.hidden.has(k); this.hidden = new Set(solo ? [] : this.keys.filter(x => x !== k)); }
      else this.hidden.has(k) ? this.hidden.delete(k) : this.hidden.add(k);
      this.legend(); this.draw();
    });
  }
  color(i) { const c = MC.colors().series; return c[i % c.length]; }
  legend(at) {
    const d = this.def;
    this.leg.innerHTML = d.dims.map((x, i) => {
      const k = this.keys[i], v = at != null ? this.valAt(k, at) : this.s.last(k);
      return `<button class="mc-li ${this.hidden.has(k) ? 'off' : ''}" data-k="${esc(k)}"><i style="background:${this.color(i)}"></i><span translate="no">${esc(dimName(x.name))}</span><b>${fmtV(v, d.units)}</b></button>`;
    }).join('');
  }
  valAt(k, t) {
    const i = this.idx(t);
    return i < 0 ? null : this.s.v[k][i];
  }
  idx(t) {
    const a = this.s.t;
    if (!a.length || t == null) return -1;
    let lo = 0, hi = a.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < t) lo = m + 1; else hi = m; }
    if (lo > 0 && Math.abs(a[lo - 1] - t) < Math.abs(a[lo] - t)) lo--;
    return lo;
  }
  xToT(x) { const [a, b] = this.range; return a + (x - this.pad.l) / (this.pw || 1) * (b - a); }
  tToX(t) { const [a, b] = this.range; return this.pad.l + (t - a) / (b - a) * this.pw; }
  draw(cross) {
    if (!this.cv.isConnected) return;
    const { ctx, w, h } = MC.fit(this.cv), c = MC.colors(), d = this.def, [ta, tb] = this.range;
    this.pad = { l: 44, r: 8, t: 8, b: 20 };
    const pw = this.pw = w - this.pad.l - this.pad.r, ph = h - this.pad.t - this.pad.b;
    ctx.clearRect(0, 0, w, h);
    const vis = d.dims.map((x, i) => ({ x, i, k: this.keys[i], neg: x.neg ? -1 : 1 })).filter(o => !this.hidden.has(o.k));
    // with more samples than pixels the raw 1 s line is a jagged comb; average into buckets ~2.5 px wide. Buckets are
    // aligned to absolute time, so they do not shimmer while the window slides; hover still reads the exact sample
    const st = this.s.step || 1000, per = Math.max(1, Math.round((tb - ta) / st / Math.max(40, pw / 2.5))), bms = st * per;
    let T = this.s.t, V = this.s.v;
    if (per > 1) {
      T = []; V = Object.fromEntries(this.keys.map(k => [k, []]));
      const sum = {}, cnt = {}; let cur = null;
      const flush = () => { if (cur == null) return; T.push((cur + 0.5) * bms); for (const k of this.keys) V[k].push(cnt[k] ? sum[k] / cnt[k] : null); };
      for (let j = 0; j < this.s.t.length; j++) {
        const b = Math.floor(this.s.t[j] / bms);
        if (b !== cur) { flush(); cur = b; for (const k of this.keys) { sum[k] = 0; cnt[k] = 0; } }
        for (const k of this.keys) { const v = this.s.v[k][j]; if (v != null) { sum[k] += v; cnt[k]++; } }
      }
      flush();
    }
    const n = T.length, stacked = d.type === 'stacked';
    const val = (o, j) => { const v = V[o.k][j]; return v == null ? null : v * o.neg; };
    let lo = Infinity, hi = -Infinity;
    const acc = stacked ? new Array(n).fill(0) : null, accN = stacked ? new Array(n).fill(0) : null;
    const tops = {};
    for (const o of vis) {
      const arr = new Array(n);
      for (let j = 0; j < n; j++) {
        const v = val(o, j);
        if (v == null) { arr[j] = null; continue; }
        if (stacked) { if (v >= 0) { acc[j] += v; arr[j] = [acc[j] - v, acc[j]]; } else { accN[j] += v; arr[j] = [accN[j] - v, accN[j]]; } }
        else arr[j] = [0, v];
        lo = Math.min(lo, arr[j][1], arr[j][0]); hi = Math.max(hi, arr[j][1], arr[j][0]);
      }
      tops[o.k] = arr;
    }
    const th = d.threshold && this.host.th(d.threshold);
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    if (d.min != null) lo = Math.min(lo, d.min);
    if (d.max != null && hi <= d.max) hi = Math.max(hi, d.max);
    if (d.type !== 'line' || d.min != null) lo = Math.min(lo, 0);
    if (th && th.crit != null && hi < th.crit * 1.05 && hi > th.warn * 0.6) hi = th.crit * 1.05;
    const yt = MC.nice(lo, hi);
    // the scale glides to a new maximum instead of jumping when a spike arrives or leaves the window
    if (!this.yv || !this.host.live || this.host.custom || reduced()) this.yv = { lo: yt.lo, hi: yt.hi };
    else {
      const k = 0.16, sp = yt.hi - yt.lo || 1;
      this.yv.lo += (yt.lo - this.yv.lo) * k; this.yv.hi += (yt.hi - this.yv.hi) * k;
      if (Math.abs(yt.lo - this.yv.lo) < sp * 0.004 && Math.abs(yt.hi - this.yv.hi) < sp * 0.004) this.yv = { lo: yt.lo, hi: yt.hi };
      else this.host.redraw && this.host.redraw();
    }
    const yn = { lo: this.yv.lo, hi: this.yv.hi, ticks: yt.ticks.filter(v => v >= this.yv.lo - 1e-9 && v <= this.yv.hi + 1e-9) }, Y = v => this.pad.t + ph - (v - yn.lo) / (yn.hi - yn.lo || 1) * ph, X = t => this.pad.l + (t - ta) / (tb - ta) * pw;
    ctx.font = '11px ' + cssVar('--font-ui');
    ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
    for (const v of yn.ticks) {
      const y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = v === 0 ? c.lineS : c.line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(this.pad.l, y); ctx.lineTo(w - this.pad.r, y); ctx.stroke();
      ctx.fillStyle = c.text4; ctx.fillText(fmtV(Math.abs(v), '', Math.abs(yt.ticks[1] - yt.ticks[0]) < 1 ? 1 : 0), this.pad.l - 6, y);
    }
    if (th) {
      const col = th.alarm === false ? c.inf : null;
      const band = (from, to, cc) => { const y0 = Math.max(this.pad.t, Y(Math.min(to, yn.hi))), y1 = Math.min(this.pad.t + ph, Y(from)); if (y1 > y0) { ctx.fillStyle = MC.alpha(cc, 0.07); ctx.fillRect(this.pad.l, y0, pw, y1 - y0); } };
      band(th.warn, th.crit, col || c.warn); band(th.crit, yn.hi, col || c.err);
      ctx.setLineDash([3, 3]);
      for (const [v, cc] of [[th.warn, col || c.warn], [th.crit, col || c.err]]) if (v >= yn.lo && v <= yn.hi) { const y = Math.round(Y(v)) + 0.5; ctx.strokeStyle = MC.alpha(cc, 0.7); ctx.beginPath(); ctx.moveTo(this.pad.l, y); ctx.lineTo(w - this.pad.r, y); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    const span = tb - ta, xt = Math.max(2, Math.floor(pw / 110));
    for (let i = 0; i <= xt; i++) {
      const t = ta + span * i / xt, x = X(t);
      ctx.fillStyle = c.text4; ctx.textAlign = i === 0 ? 'left' : i === xt ? 'right' : 'center';
      ctx.fillText(fmtTime(t, span), x, h - 5);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(this.pad.l, this.pad.t - 2, pw, ph + 4); ctx.clip();
    const gap = bms * 2.5;
    const order = stacked ? vis.slice().reverse() : vis;
    const base = Y(Math.min(Math.max(0, yn.lo), yn.hi)), few = vis.length <= 3;
    for (const o of order) {
      const arr = tops[o.k], col = this.color(o.i);
      for (const sg of MC.runs(T, arr, gap)) {
        const top = sg.map(j => [X(T[j]), Y(arr[j][1])]);
        if (d.type !== 'line' || few) {
          ctx.beginPath(); MC.curve(ctx, top);
          if (d.type === 'line') { ctx.lineTo(top[top.length - 1][0], base); ctx.lineTo(top[0][0], base); }
          else MC.curve(ctx, sg.map(j => [X(T[j]), Y(arr[j][0])]).reverse(), true);
          ctx.closePath();
          ctx.fillStyle = stacked ? MC.grad(ctx, col, this.pad.t, this.pad.t + ph, 0.42, 0.2) : MC.grad(ctx, col, this.pad.t, this.pad.t + ph, d.type === 'line' ? 0.12 : 0.26, 0);
          ctx.fill();
        }
        ctx.beginPath(); MC.curve(ctx, top);
        ctx.strokeStyle = col; ctx.lineWidth = 1.75; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
        if (sg.length === 1) { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(top[0][0], top[0][1], 2, 0, 7); ctx.fill(); }
      }
    }
    ctx.restore();
    const dr = this._drag && this._drag();
    if (dr) { const a = Math.min(dr.x0, dr.x1), b = Math.max(dr.x0, dr.x1); ctx.fillStyle = MC.alpha(c.text, 0.08); ctx.fillRect(a, this.pad.t, b - a, ph); }
    if (cross != null && cross >= ta && cross <= tb) {
      const j0 = this.idx(cross), tj = j0 >= 0 ? this.s.t[j0] : null;
      let j = -1; if (tj != null && n) { j = 0; while (j < n - 1 && Math.abs(T[j + 1] - tj) <= Math.abs(T[j] - tj)) j++; }
      if (j >= 0) {
        const x = Math.round(X(tj)) + 0.5;
        ctx.strokeStyle = c.lineS; ctx.lineWidth = 1; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(x, this.pad.t); ctx.lineTo(x, this.pad.t + ph); ctx.stroke(); ctx.setLineDash([]);
        for (const o of vis) { const a = tops[o.k][j]; if (!a) continue; ctx.fillStyle = c.bg; ctx.beginPath(); ctx.arc(x, Y(a[1]), 4.5, 0, 7); ctx.fill(); ctx.fillStyle = this.color(o.i); ctx.beginPath(); ctx.arc(x, Y(a[1]), 3, 0, 7); ctx.fill(); }
      }
    }
    this.yn = yn;
  }
  cross(t, mine) {
    this.draw(t);
    this.legend(t);
    if (!mine || t == null) { this.tip.hidden = true; return; }
    const j = this.idx(t);
    if (j < 0) { this.tip.hidden = true; return; }
    this.tip.hidden = false;
    this.tip.textContent = fmtStamp(this.s.t[j]);
    const x = this.tToX(this.s.t[j]);
    this.tip.style.left = Math.min(Math.max(x, 60), this.cv.clientWidth - 60) + 'px';
  }
  csv() {
    const head = ['time', ...this.def.dims.map(x => x.name)];
    const rows = this.s.t.map((t, j) => [new Date(t).toISOString(), ...this.keys.map(k => this.s.v[k][j] ?? '')].join(','));
    const blob = new Blob([head.join(',') + '\n' + rows.join('\n') + '\n'], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${this.def.id}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}

function dimName(n) {
  const k = 'mo.d.' + n;
  return I18N.uk[k] ? t(k) : n;
}

const Spark = {
  draw(cv, s, key, g, [ta, tb]) {
    const { ctx, w, h } = MC.fit(cv), c = MC.colors();
    ctx.clearRect(0, 0, w, h);
    let arr = s.v[key] || [], ts = s.t;
    const st = s.step || 1000, per = Math.max(1, Math.round((tb - ta) / st / Math.max(30, w / 2.5))), bms = st * per;
    if (per > 1) { const b = MC.bucket(ts, arr, bms); ts = b.t; arr = b.v; }
    let lo = g.pct != null ? 0 : g.min ?? 0, hi = lo;
    for (const v of arr) if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
    hi = g.crit != null ? Math.max(hi * 1.1, g.crit * 1.12) : Math.max(hi * 1.15, g.max != null && g.max < hi * 3 ? g.max : 0, lo + 1);
    if (!(hi > lo)) hi = lo + 1;
    const Y = v => 2 + (h - 4) * (1 - (v - lo) / (hi - lo)), X = t => (t - ta) / (tb - ta) * w;
    const work = g.alarm === false;
    if (g.warn != null) {
      const cw = work ? c.inf : c.warn, cc = work ? c.inf : c.err;
      const yw = Y(Math.min(Math.max(g.warn, lo), hi)), yc = Y(Math.min(Math.max(g.crit, lo), hi));
      ctx.fillStyle = MC.alpha(cw, 0.035); ctx.fillRect(0, yc, w, yw - yc);
      ctx.fillStyle = MC.alpha(cc, 0.045); ctx.fillRect(0, 0, w, yc);
      ctx.setLineDash([2, 3]); ctx.lineWidth = 1;
      for (const [v, cc2] of [[g.warn, cw], [g.crit, cc]]) if (v > lo && v < hi) { const y = Math.round(Y(v)) + 0.5; ctx.strokeStyle = MC.alpha(cc2, 0.28); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    const col = MC.lvColor(g.lv, g.alarm);
    for (const sg of MC.runs(ts, arr, bms * 2.5)) {
      const P = sg.map(j => [X(ts[j]), Y(arr[j])]);
      ctx.beginPath(); MC.curve(ctx, P); ctx.lineTo(P[P.length - 1][0], h); ctx.lineTo(P[0][0], h); ctx.closePath();
      ctx.fillStyle = MC.grad(ctx, col, 0, h, 0.2, 0); ctx.fill();
      ctx.beginPath(); MC.curve(ctx, P);
      ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
    }
  },
};
