'use strict';
const nodes = require('./nodes');
const { docker } = nodes;
const { httpErr } = require('./util');
const { jlog } = require('./jobs');
const { imageRef, isSelf, pullImage } = require('./docker');
const { stripImageDefaults, keepAnonVolumes, networkPlan, replaceContainer } = require('./recreate');
const { guard } = require('./safeupdate');

const CHECK_EVERY = 6 * 3600e3;
const PARALLEL = 4;

const byNode = new Map();
const per = () => {
  const id = nodes.current().id;
  if (!byNode.has(id)) byNode.set(id, { state: {}, checking: false, last: 0 });
  return byNode.get(id);
};

const Updates = {
  get checking() { return per().checking; },
  get last() { return per().last; },

  needs(c) {
    const s = per().state[imageRef(c.Image)];
    return !!s && !s.error && !s.local && (s.update || (s.id && c.ImageID && s.id !== c.ImageID));
  },

  async checkRef(ref) {
    const img = await docker.getImage(ref).inspect().catch(() => null);
    if (!img) return { error: 'no_local', checked: Date.now() };
    const local = (img.RepoDigests || []).map(d => d.split('@')[1]);
    if (!local.length) return { id: img.Id, local: true, checked: Date.now() };
    const dist = await docker.getImage(ref).distribution();
    const remote = dist && dist.Descriptor && dist.Descriptor.digest;
    return { id: img.Id, remote, update: !!remote && !local.includes(remote), checked: Date.now() };
  },

  async checkAll() {
    const p = per();
    if (p.checking) return;
    p.checking = true;
    try {
      const refs = [...new Set((await docker.listContainers({ all: true })).map(c => imageRef(c.Image)).filter(Boolean))];
      let i = 0;
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        while (i < refs.length) {
          const r = refs[i++];
          try { p.state[r] = await this.checkRef(r); } catch (e) { p.state[r] = { error: e.message, checked: Date.now() }; }
        }
      }));
      p.last = Date.now();
    } finally { p.checking = false; }
  },

  recheck() { this.checkAll().catch(() => {}); },

  recheckEverywhere() {
    for (const n of [nodes.local, ...nodes.list()]) nodes.runIn(n, () => this.recheck());
  },
};

setTimeout(() => Updates.recheckEverywhere(), 20000).unref();
setInterval(() => Updates.recheckEverywhere(), CHECK_EVERY).unref();

async function pullFor(j, id) {
  const old = await docker.getContainer(id).inspect();
  const name = old.Name.slice(1);
  if (isSelf(old.Id)) throw httpErr(400, 'self_update');
  const ref = imageRef(old.Config.Image);
  if (!ref) throw httpErr(400, 'no_tag');
  jlog(j, `${name}: pull ${ref}\n`);
  await pullImage(ref);
  const neu = await docker.getImage(ref).inspect();
  return neu.Id !== old.Image;
}

async function respawn(j, old, ref, start) {
  const name = old.Name.slice(1);
  const oldImg = await docker.getImage(old.Image).inspect().catch(() => ({ Config: {} }));
  const cfg = stripImageDefaults({ ...old.Config, Image: ref }, oldImg.Config || {}, old.Id);
  const host = keepAnonVolumes(old, { ...old.HostConfig });
  const plan = networkPlan(old, host.NetworkMode || 'default');
  const cur = await docker.getContainer(old.Id).inspect();
  await replaceContainer(j, { ...cur, State: { ...cur.State, Running: start } }, { name, ...cfg, HostConfig: host, NetworkingConfig: plan.NetworkingConfig }, plan.extra);
}

const groupKey = c => (c.Labels && c.Labels['com.docker.compose.project']) || c.Names[0].slice(1);

async function updateMany(j, ids) {
  const all = await docker.listContainers({ all: true });
  const groups = new Map();
  for (const id of ids) {
    const c = all.find(x => x.Id === id || x.Id.startsWith(id));
    if (!c) continue;
    const k = groupKey(c);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c.Id);
  }
  let n = 0;
  const failed = [];
  let lastE = null;
  for (const [label, list] of groups) {
    let infos = null, cur = list;
    try {
      const done = await guard(j, {
        label,
        prepare: async () => {
          const changed = [];
          for (const id of list) { try { if (await pullFor(j, id)) changed.push(id); } catch (e) { jlog(j, `! ${e.message}\n`); if (list.length === 1) throw e; } }
          cur = changed;
          return changed.length > 0;
        },
        ids: async () => { infos = await Promise.all(cur.map(id => docker.getContainer(id).inspect())); return cur; },
        apply: async () => {
          for (const old of infos) {
            jlog(j, `${old.Name.slice(1)}: ${old.Image.slice(7, 19)} -> new image\n`);
            await respawn(j, old, imageRef(old.Config.Image), old.State.Running);
          }
        },
        rollback: async man => {
          for (const im of man.images) {
            const c = (await docker.listContainers({ all: true })).find(x => x.Names[0] === '/' + im.name);
            if (!c) continue;
            await respawn(j, await docker.getContainer(c.Id).inspect(), im.ref, im.running);
          }
        },
      });
      if (done) n++;
    } catch (e) { failed.push(label); lastE = e; jlog(j, `! ${label}: ${e.message}\n`); }
  }
  Updates.recheck();
  jlog(j, `\n${n} updated\n`);
  if (failed.length) throw groups.size === 1 ? lastE : Object.assign(new Error('some_failed'), { failed });
}

module.exports = { Updates, updateMany, respawn };
