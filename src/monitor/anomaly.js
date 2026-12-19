'use strict';
const Z = 4, MIN_TRAIN = 300, WINDOW = 300, ALPHA = 2 / 3601;

class Detector {
  constructor() { this.dims = new Map(); this.charts = new Map(); this.ticks = 0; }
  update(values) {
    this.ticks++;
    const tick = new Map();
    for (const key in values) {
      if (key.startsWith('g:')) continue;
      const v = values[key];
      if (!Number.isFinite(v)) continue;
      let d = this.dims.get(key);
      if (!d) { this.dims.set(key, { n: 0, last: v, mean: 0, vr: 0, hits: [] }); continue; }
      const diff = v - d.last;
      d.last = v;
      const chart = key.slice(0, key.lastIndexOf('.'));
      let c = tick.get(chart);
      if (!c) tick.set(chart, c = [0, 0]);
      if (d.n >= MIN_TRAIN) {
        const std = Math.max(Math.sqrt(d.vr), Math.abs(v) * 0.001, 1e-6);
        c[1]++;
        if (Math.abs(diff - d.mean) / std > Z) { c[0]++; d.hits.push(this.ticks); }
      }
      while (d.hits.length && d.hits[0] <= this.ticks - WINDOW) d.hits.shift();
      d.n++;
      const a = Math.max(1 / d.n, ALPHA), dm = diff - d.mean;
      d.mean += a * dm;
      d.vr = (1 - a) * (d.vr + a * dm * dm);
    }
    for (const [chart, c] of tick) {
      let w = this.charts.get(chart);
      if (!w) this.charts.set(chart, w = { ring: [], a: 0, t: 0 });
      w.ring.push(c); w.a += c[0]; w.t += c[1];
      if (w.ring.length > WINDOW) { const o = w.ring.shift(); w.a -= o[0]; w.t -= o[1]; }
    }
  }
  list() {
    const out = [];
    let trained = 0, total = 0;
    for (const d of this.dims.values()) { total++; if (d.n >= MIN_TRAIN) trained++; }
    for (const [chart, w] of this.charts) {
      if (!w.t) continue;
      const rate = w.a / w.t * 100;
      if (rate <= 0) continue;
      const dims = [];
      for (const [k, d] of this.dims) if (d.hits.length && k.startsWith(chart + '.') && k.lastIndexOf('.') === chart.length) dims.push({ dim: k.slice(chart.length + 1), hits: d.hits.length });
      dims.sort((a, b) => b.hits - a.hits);
      out.push({ chart, rate: Math.round(rate * 100) / 100, anomalous: rate > 2, dims: dims.slice(0, 6) });
    }
    out.sort((a, b) => b.rate - a.rate);
    return { learning: total ? Math.round(Math.min(100, Math.min(this.ticks, MIN_TRAIN) / MIN_TRAIN * 100)) : 0, trained, total, charts: out };
  }
  rates() {
    const r = {};
    for (const [chart, w] of this.charts) if (w.t) r[chart] = w.a / w.t * 100;
    return r;
  }
}

const nodes = new Map();
const get = id => { let d = nodes.get(id); if (!d) nodes.set(id, d = new Detector()); return d; };
module.exports = { get, drop: id => nodes.delete(id) };
