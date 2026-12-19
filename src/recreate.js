'use strict';
const { docker } = require('./nodes');
const { jlog } = require('./jobs');

const IMAGE_DEFAULTS = ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'Volumes', 'Healthcheck', 'StopSignal'];
const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

function stripImageDefaults(cfg, ic, id) {
  if (cfg.Env && ic.Env) cfg.Env = cfg.Env.filter(e => !ic.Env.includes(e));
  for (const k of IMAGE_DEFAULTS) if (same(cfg[k], ic[k])) delete cfg[k];
  if (cfg.Labels && ic.Labels) {
    cfg.Labels = { ...cfg.Labels };
    for (const k in ic.Labels) if (cfg.Labels[k] === ic.Labels[k]) delete cfg.Labels[k];
  }
  if (cfg.Hostname === id.slice(0, 12)) delete cfg.Hostname;
  return cfg;
}

function keepAnonVolumes(old, host) {
  const taken = new Set([...(host.Binds || []).map(b => b.split(':')[1]), ...(host.Mounts || []).map(m => m.Target)]);
  for (const m of old.Mounts || []) {
    if (m.Type === 'volume' && !taken.has(m.Destination)) host.Binds = [...(host.Binds || []), `${m.Name}:${m.Destination}${m.RW ? '' : ':ro'}`];
  }
  return host;
}

const isShared = mode => mode === 'host' || mode === 'none' || mode.startsWith('container:');

function networkPlan(old, mode, wanted) {
  if (isShared(mode)) return { NetworkingConfig: undefined, extra: [] };
  const nets = (old && old.NetworkSettings.Networks) || {};
  const shortId = old ? old.Id.slice(0, 12) : '';
  const endpoint = n => (nets[n] ? {
    Aliases: (nets[n].Aliases || []).filter(a => a !== shortId && a !== old.Config.Hostname),
    IPAMConfig: nets[n].IPAMConfig || undefined,
    Links: nets[n].Links || undefined,
  } : {});
  const list = wanted || Object.keys(nets);
  const plain = mode === 'default' || mode === 'bridge';
  const primary = list.includes(mode) ? mode : null;
  return {
    NetworkingConfig: primary ? { EndpointsConfig: { [primary]: endpoint(primary) } } : undefined,
    extra: list.filter(n => n !== primary && !(n === 'bridge' && plain)).map(n => ({ name: n, cfg: endpoint(n) })),
  };
}

async function replaceContainer(j, old, body, extra) {
  const c = docker.getContainer(old.Id);
  const name = old.Name.slice(1);
  const running = old.State.Running;
  await c.stop().catch(e => { if (e.statusCode !== 304) throw e; });
  await c.rename({ name: `${name}-old-${Date.now().toString(36)}` });
  let nc;
  try {
    nc = await docker.createContainer(body);
    for (const n of extra) await docker.getNetwork(n.name).connect({ Container: nc.id, EndpointConfig: n.cfg });
    if (running) await nc.start();
  } catch (e) {
    jlog(j, `${name}: ${e.message}\n${name}: rolling back\n`);
    if (nc) await nc.remove({ force: true }).catch(() => {});
    await c.rename({ name }).catch(() => {});
    if (running) await c.start().catch(() => {});
    throw e;
  }
  await c.remove({ force: true }).catch(() => {});
  return nc.id;
}

module.exports = { stripImageDefaults, keepAnonVolumes, networkPlan, replaceContainer };
