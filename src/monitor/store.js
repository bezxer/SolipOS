'use strict';
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../config');

const DIR = path.join(DATA_DIR, 'metrics');
const TIERS = [{ step: 1, size: 3600 }, { step: 60, size: 20160 }, { step: 3600, size: 8760 }];
const SHORT_ONLY = /^(cpu\.cores|cpu\.freq)\./;
fs.mkdirSync(DIR, { recursive: true });

class Tier {
  constructor({ step, size }) {
    this.step = step; this.size = size;
    this.slots = new Float64Array(size).fill(-1);
    this.series = new Map();
    this.bucket = -1; this.acc = new Map();
  }
  arr(key) {
    let a = this.series.get(key);
    if (!a) { a = new Float32Array(this.size).fill(NaN); this.series.set(key, a); }
    return a;
  }
  put(slot, values) {
    const i = slot % this.size;
    if (this.slots[i] !== slot) { this.slots[i] = slot; for (const a of this.series.values()) a[i] = NaN; }
    for (const k in values) this.arr(k)[i] = values[k];
  }
  add(tSec, values) {
    const b = Math.floor(tSec / this.step);
    if (b !== this.bucket) { this.flush(); this.bucket = b; }
    for (const k in values) {
      if (this.step > 1 && SHORT_ONLY.test(k)) continue;
      const v = values[k];
      if (!Number.isFinite(v)) continue;
      const a = this.acc.get(k);
      if (a) { a[0] += v; a[1]++; } else this.acc.set(k, [v, 1]);
    }
  }
  flush() {
    if (this.bucket < 0 || !this.acc.size) return;
    const out = {};
    for (const [k, [s, n]] of this.acc) out[k] = s / n;
    this.put(this.bucket, out);
    this.acc = new Map();
  }
  partial() {
    const out = {};
    for (const [k, [s, n]] of this.acc) out[k] = s / n;
    return out;
  }
  read(keys, from, to) {
    const n = Math.max(0, to - from + 1), cols = {};
    const cur = this.step > 1 ? this.partial() : null;
    for (const k of keys) {
      const a = this.series.get(k), out = new Array(n).fill(null);
      if (a) for (let s = from, j = 0; s <= to; s++, j++) {
        const i = ((s % this.size) + this.size) % this.size;
        if (this.slots[i] === s && !Number.isNaN(a[i])) out[j] = a[i];
      }
      if (cur && to === this.bucket && cur[k] != null) out[n - 1] = cur[k];
      cols[k] = out;
    }
    return cols;
  }
}

class NodeStore {
  constructor(id) {
    this.id = id; this.tiers = TIERS.map(t => new Tier(t)); this.last = 0; this.dirty = false;
    this.load();
  }
  ingest(tMs, values) {
    const s = Math.floor(tMs / 1000);
    if (s <= this.last) return;
    this.last = s; this.dirty = true;
    this.tiers[0].put(s, values);
    this.tiers[1].add(s, values);
    this.tiers[2].add(s, values);
  }
  query(keys, after, before, points) {
    const now = this.last || Math.floor(Date.now() / 1000);
    const end = before ? Math.min(before, now) : now;
    const start = after < 0 ? end + after : after;
    const span = Math.max(1, end - start);
    const tier = this.tiers.find(t => span <= t.step * t.size) || this.tiers[this.tiers.length - 1];
    const from = Math.floor(start / tier.step), to = Math.floor(end / tier.step);
    const raw = tier.read(keys, from, to);
    const n = to - from + 1, group = Math.max(1, Math.ceil(n / Math.max(1, points)));
    const series = {};
    for (const k of keys) {
      if (group === 1) { series[k] = raw[k].map(v => (v == null ? null : Math.round(v * 1000) / 1000)); continue; }
      const out = [];
      for (let i = 0; i < n; i += group) {
        let s = 0, c = 0;
        for (let j = i; j < i + group && j < n; j++) if (raw[k][j] != null) { s += raw[k][j]; c++; }
        out.push(c ? Math.round(s / c * 1000) / 1000 : null);
      }
      series[k] = out;
    }
    return { start: from * tier.step * 1000, step: tier.step * group * 1000, series };
  }
  file() { return path.join(DIR, this.id.replace(/[^\w-]/g, '_') + '.bin'); }
  save() {
    if (!this.dirty) return;
    const head = { v: 1, last: this.last, tiers: this.tiers.map(t => ({ step: t.step, size: t.size, bucket: t.bucket, acc: [...t.acc], keys: [...t.series.keys()] })) };
    const hb = Buffer.from(JSON.stringify(head));
    const parts = [Buffer.alloc(4), hb];
    parts[0].writeUInt32LE(hb.length);
    for (const t of this.tiers) {
      parts.push(Buffer.from(t.slots.buffer));
      for (const a of t.series.values()) parts.push(Buffer.from(a.buffer));
    }
    const tmp = this.file() + '.tmp';
    fs.writeFileSync(tmp, Buffer.concat(parts));
    fs.renameSync(tmp, this.file());
    this.dirty = false;
  }
  load() {
    let b;
    try { b = fs.readFileSync(this.file()); } catch { return; }
    try {
      const hl = b.readUInt32LE(0), head = JSON.parse(b.subarray(4, 4 + hl).toString());
      let off = 4 + hl;
      const take = (Ctor, n) => { const bytes = n * Ctor.BYTES_PER_ELEMENT, copy = Buffer.from(b.subarray(off, off + bytes)); off += bytes; return new Ctor(copy.buffer, copy.byteOffset, n); };
      head.tiers.forEach((h, i) => {
        const t = this.tiers[i];
        if (!t || h.step !== t.step || h.size !== t.size) throw new Error('layout');
        t.slots = take(Float64Array, t.size);
        for (const k of h.keys) t.series.set(k, take(Float32Array, t.size));
        t.bucket = h.bucket; t.acc = new Map(h.acc);
      });
      this.last = head.last;
    } catch { this.tiers = TIERS.map(t => new Tier(t)); }
  }
}

const nodes = new Map();
const get = id => { let s = nodes.get(id); if (!s) { s = new NodeStore(id); nodes.set(id, s); } return s; };
const saveAll = () => { for (const s of nodes.values()) try { s.save(); } catch (e) { console.error('[monitor] save', e.message); } };
const drop = id => { nodes.delete(id); fs.rm(path.join(DIR, id.replace(/[^\w-]/g, '_') + '.bin'), { force: true }, () => {}); };
setInterval(saveAll, 5 * 60 * 1000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { saveAll(); process.exit(0); });

module.exports = { get, saveAll, drop };
