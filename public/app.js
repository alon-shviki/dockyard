'use strict';
const $ = (id) => document.getElementById(id);

// All DOM is built from text nodes: container names and labels come from untrusted images.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

const post = (action, params, signal) => fetch(`/api/${action}`, {
  method: 'POST', headers: { 'x-dockyard': '1' }, body: JSON.stringify(params || {}), signal,
});
// Leaving a page cancels its reads, so they cannot use up the browser's 6 connections. Changes are never cancelled.
const READS = /^(contexts|k8s\.get|helm\.list|docker\.(containers|stats|images|volumes|networks)|cluster\.(minikube|kind))$/;
let reads = new AbortController();
async function api(action, params) {
  let r;
  try { r = await (await post(action, params, READS.test(action) ? reads.signal : undefined)).json(); } catch { throw new Error('Dockyard server is not reachable. Is "npm start" still running?'); }
  if (!r.ok) throw new Error(r.err || 'Command failed');
  return r;
}
const rowsOf = (out) => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ---------- messages ----------
let infoTimer;
function say(text, info) {
  clearTimeout(infoTimer);
  $('status').textContent = text;
  $('status').className = info ? 'info' : '';
  $('status').dataset.from = 'action';
  if (info) infoTimer = setTimeout(() => { $('status').textContent = ''; }, 4000);
}

// ---------- dialog: resolves to the field values, or null when cancelled ----------
function ask({ title, text, fields = [], ok = 'OK', danger, wide }) {
  return new Promise((resolve) => {
    const d = $('dialog');
    const inputs = {};
    let result = null;
    const submit = (e) => {
      e.preventDefault();
      result = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, k === 'yaml' ? el.value : el.value.trim()]));
      d.close();
    };
    d.className = wide ? 'wide' : '';
    d.setAttribute('aria-label', title);
    d.replaceChildren(h('form', { onsubmit: submit },
      h('h2', {}, title), text && h('p', {}, text),
      fields.map((f) => {
        inputs[f.name] = h(f.rows ? 'textarea' : 'input', {
          value: f.value ?? '', placeholder: f.placeholder, required: f.required, rows: f.rows, spellcheck: false,
          type: f.rows ? null : f.type || 'text', min: f.min, autocomplete: 'off',
        });
        return h('label', {}, f.label, f.hint && h('small', {}, ` ${f.hint}`), inputs[f.name]);
      }),
      h('div', { class: 'buttons' },
        h('button', { type: 'button', onclick: () => d.close() }, 'Cancel'),
        h('button', { class: danger ? 'danger' : 'primary' }, ok))));
    d.onclose = () => resolve(result);
    d.showModal();
  });
}

// ---------- output tabs ----------
const panels = [];
let active = null;
function drawTabs() {
  $('panels').hidden = !panels.length;
  $('tabs').replaceChildren(...panels.map((p) => h('div', { class: `tab${p === active ? ' on' : ''}` },
    h('button', { role: 'tab', 'aria-selected': String(p === active), onclick: () => show(p) }, p.title),
    h('button', { 'aria-label': `Close ${p.title}`, title: 'Close', onclick: () => closePanel(p) }, '✕'))));
}
function show(p) {
  active = p;
  $('panel').replaceChildren(...(p ? [p.pre] : []));
  if (p) p.pre.scrollTop = p.pre.scrollHeight;
  drawTabs();
}
function closePanel(p) {
  p.abort.abort();
  panels.splice(panels.indexOf(p), 1);
  if (p === active) show(panels.at(-1) || null); else drawTabs();
}
// Not awaited by callers, so a button is usable again while its log is still open.
function openStream(...args) { runStream(...args); }
async function runStream(title, action, params, top) {
  const old = panels.find((p) => p.title === title);
  if (old) closePanel(old);
  if (panels.filter((x) => x.live).length >= 4) return say('Four live tabs are already open. Close one first.');
  const p = { title, pre: h('pre', { tabIndex: 0 }), abort: new AbortController(), live: true };
  panels.push(p);
  show(p);
  const add = (s) => {
    const stick = !top && p.pre.scrollHeight - p.pre.scrollTop - p.pre.clientHeight < 40;
    p.pre.append(s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
    while (p.pre.childNodes.length > 3000) p.pre.firstChild.remove();
    if (stick) p.pre.scrollTop = p.pre.scrollHeight;
  };
  try {
    const res = await post(action, params, p.abort.signal);
    if (!res.ok) return add((await res.json()).err);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    for (let r; !(r = await reader.read()).done;) add(r.value);
  } catch (e) {
    if (e.name !== 'AbortError') add(`\n[connection lost: ${e.message}]`);
  } finally { p.live = false; refresh(); }
}

// ---------- helpers for rows ----------
const state = (text, level) => h('span', { class: `state ${level || ''}` }, text);
const btn = (label, onclick, cls) => ({ label, onclick, cls });
const act = (action, params, done) => async () => { await api(action, params); if (done) say(done, true); };
const sure = (title, text, ok, fn) => async () => { if (await ask({ title, text, ok, danger: true })) await fn(); };
function age(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - new Date(ts)) / 1000);
  return s < 120 ? `${Math.floor(s)}s` : s < 7200 ? `${Math.floor(s / 60)}m` : s < 172800 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

// ---------- docker ----------
let stats = {};
let statsBusy = false;
async function loadStats() {
  if (statsBusy) return;
  statsBusy = true;
  try { stats = Object.fromEntries(rowsOf((await api('docker.stats')).out).map((s) => [s.ID, s])); } catch { /* shown by the list itself */ }
  statsBusy = false;
}

const views = {};
views.containers = {
  title: 'Containers', cols: ['Name', 'State', 'Image', 'Ports', 'CPU', 'Memory', ''],
  tools: () => [btn('Run container', runContainer, 'primary')],
  async load() {
    loadStats();
    const list = rowsOf((await api('docker.containers')).out);
    const project = (c) => /(?:^|,)com\.docker\.compose\.project=([^,]*)/.exec(c.Labels)?.[1] || '';
    const groups = Map.groupBy(list, project);
    const out = [];
    for (const key of [...groups.keys()].sort()) {
      const items = groups.get(key);
      if (key) {
        const up = items.filter((c) => c.State === 'running').length;
        const go = (verb) => () => openStream(`${verb} ${key}`, 'docker.project', { project: key, verb });
        out.push({
          key: `project ${key}`, group: `${key} (${up} of ${items.length} running)`, find: items.map((c) => c.Names).join(' ') + key,
          actions: [up < items.length && btn('Start all', go('start')), up > 0 && btn('Stop all', go('stop')), up > 0 && btn('Restart all', go('restart')),
            btn('Down', sure(`Take down ${key}?`, `Stops and removes its ${items.length} containers and its network. Volumes are kept.`, 'Take down', go('down')), 'danger')],
        });
      } else if (groups.size > 1) out.push({ key: 'standalone', group: 'Standalone', find: items.map((c) => c.Names).join(' '), actions: [] });
      for (const c of items) {
        const n = c.Names;
        const run = c.State === 'running';
        const paused = c.State === 'paused';
        const s = run && stats[c.ID];
        const verb = (v, label = v) => btn(label, act('docker.container', { verb: v, id: c.ID }));
        out.push({
          key: c.ID,
          find: [n, c.Image, c.Status, c.Ports, key].join(' '),
          cells: [n, state(c.Status, /unhealthy|Restarting/.test(c.Status) || c.State === 'dead' ? 'err' : run ? 'ok' : paused ? 'warn' : ''),
            c.Image.replace(/sha256:([0-9a-f]{12})[0-9a-f]+/, '$1'), [...new Set(c.Ports.split(', ').map((x) => x.replace(/^(0\.0\.0\.0|\[::\]):/, '')))].join(', '), s ? s.CPUPerc : '', s ? s.MemUsage.split(' / ')[0] : ''],
          actions: [
            paused ? verb('unpause', 'Resume') : run ? verb('stop', 'Stop') : verb('start', 'Start'),
            run && verb('restart', 'Restart'), run && verb('pause', 'Pause'),
            btn('Logs', () => openStream(`logs ${n}`, 'docker.logs', { id: c.ID })),
            run && btn('Shell', act('docker.shell', { id: c.ID })),
            btn('Inspect', () => openStream(`inspect ${n}`, 'docker.inspect', { id: c.ID }, true)),
            run && btn('Kill', sure(`Kill ${n}?`, 'Stops it immediately without letting it shut down.', 'Kill', act('docker.container', { verb: 'kill', id: c.ID })), 'danger'),
            !run && !paused && btn('Remove', sure(`Remove ${n}?`, 'Deletes the container and any files written inside it. Named volumes are kept.', 'Remove', act('docker.container', { verb: 'rm', id: c.ID })), 'danger'),
          ],
        });
      }
    }
    return out;
  },
  empty: 'No containers yet. Use "Run container" to start one.',
};

async function runContainer(image) {
  const v = await ask({
    title: 'Run container', ok: 'Run',
    fields: [
      { name: 'image', label: 'Image', value: typeof image === 'string' ? image : '', placeholder: 'nginx:alpine', required: true },
      { name: 'name', label: 'Name', hint: 'optional' },
      { name: 'ports', label: 'Ports', hint: 'host:container, separated by spaces', placeholder: '127.0.0.1:8080:80' },
      { name: 'env', label: 'Environment', hint: 'one NAME=value per line', rows: 3 },
      { name: 'volumes', label: 'Volumes', hint: 'one source:/path per line', rows: 2 },
      { name: 'command', label: 'Command', hint: 'optional, split on spaces' },
    ],
  });
  if (v) openStream(`run ${v.name || v.image}`, 'docker.run', v);
}

const removeBtn = (type, id, label, text) => btn('Remove', sure(`Remove ${type} ${label}?`, text, 'Remove', act('docker.remove', { type, id })), 'danger');
views.images = {
  title: 'Images', cols: ['Repository', 'Tag', 'ID', 'Size', 'Created', ''],
  tools: () => [
    btn('Pull image', async () => {
      const v = await ask({ title: 'Pull image', ok: 'Pull', fields: [{ name: 'image', label: 'Image', placeholder: 'postgres:17-alpine', required: true }] });
      if (v) openStream(`pull ${v.image}`, 'docker.pull', v);
    }, 'primary'),
    btn('Disk usage', () => openStream('disk usage', 'docker.df', {}, true)),
    btn('Prune untagged', sure('Remove untagged images?', 'Deletes images that have no tag and are not used by a container.', 'Prune', () => openStream('prune images', 'docker.prune', { type: 'image' }))),
    btn('Prune build cache', sure('Clear the unused build cache?', 'The next builds will be slower.', 'Prune', () => openStream('prune build cache', 'docker.prune', { type: 'builder' }))),
  ],
  load: async () => rowsOf((await api('docker.images')).out).map((i) => {
    const full = i.Tag === '<none>' ? i.ID : `${i.Repository}:${i.Tag}`;
    return {
      key: `${i.ID} ${full}`, cells: [i.Repository, i.Tag, i.ID.replace('sha256:', '').slice(0, 12), i.Size, i.CreatedSince],
      actions: [btn('Run', () => runContainer(full)), btn('Inspect', () => openStream(`inspect ${full}`, 'docker.inspect', { id: full }, true)),
        removeBtn('image', full, full, 'You can pull or build it again later.')],
    };
  }),
  empty: 'No images.',
};
views.volumes = {
  title: 'Volumes', cols: ['Name', 'Driver', 'Location', ''],
  load: async () => rowsOf((await api('docker.volumes')).out).map((v) => ({
    key: v.Name, cells: [v.Name, v.Driver, v.Mountpoint],
    actions: [btn('Inspect', () => openStream(`inspect ${v.Name}`, 'docker.inspect', { id: v.Name }, true)),
      removeBtn('volume', v.Name, v.Name, 'All data in this volume is deleted permanently.')],
  })),
  empty: 'No volumes.',
};
views.networks = {
  title: 'Networks', cols: ['Name', 'Driver', 'Scope', 'ID', ''],
  load: async () => rowsOf((await api('docker.networks')).out).map((n) => ({
    key: n.ID, cells: [n.Name, n.Driver, n.Scope, n.ID.slice(0, 12)],
    actions: [btn('Inspect', () => openStream(`inspect ${n.Name}`, 'docker.inspect', { id: n.ID }, true)),
      !['bridge', 'host', 'none'].includes(n.Name) && removeBtn('network', n.ID, n.Name, 'Containers must be disconnected from it first.')],
  })),
  empty: 'No networks.',
};

// ---------- kubernetes ----------
let ctx = localStorage.ctx || '';
let namespace = localStorage.ns || '';
let ctxs = [];
async function loadContexts() {
  ctxs = (await api('contexts')).contexts;
  const local = ctxs.filter((c) => c.local).map((c) => c.name);
  if (!local.includes(ctx)) ctx = local[0] || '';
}
const setCtx = (v) => { ctx = localStorage.ctx = v; namespace = localStorage.ns = ''; go(); };

views.clusters = {
  title: 'Clusters', cols: ['Name', 'Type', 'State', ''],
  tools: () => [btn('New kind cluster', async () => {
    const v = await ask({ title: 'New kind cluster', text: 'Runs a Kubernetes node in a Docker container and makes it the current kubectl context.', ok: 'Create', fields: [{ name: 'name', label: 'Name', value: 'dev', required: true }] });
    if (v) openStream(`create ${v.name}`, 'cluster.kindDo', { verb: 'create', name: v.name });
  }, 'primary')],
  async load() {
    const [, mk, kd] = await Promise.all([loadContexts(), api('cluster.minikube').catch(() => null), api('cluster.kind').catch(() => null)]);
    const out = [];
    const known = new Set();
    const open = (c) => ctxs.some((x) => x.name === c && x.local) && btn('Open', () => { setCtx(c); location.hash = 'pods'; });
    const mkData = mk ? JSON.parse(mk.out) : {};
    for (const p of [...(mkData.valid || []), ...(mkData.invalid || [])]) {
      known.add(p.Name);
      const up = /^(Running|OK)$/.test(p.Status);
      const go = (verb) => () => openStream(`${verb} ${p.Name}`, 'cluster.minikubeDo', { verb, name: p.Name });
      out.push({
        key: `mk ${p.Name}`, cells: [p.Name, 'minikube', state(up ? 'Running' : p.Status && p.Status !== 'Unknown' ? p.Status : 'Not running', up ? 'ok' : '')],
        actions: [up ? btn('Stop', go('stop')) : btn('Start', go('start')), up && open(p.Name),
          btn('Delete', sure(`Delete cluster ${p.Name}?`, 'Everything in the cluster is deleted, including stored data.', 'Delete', go('delete')), 'danger')],
      });
    }
    for (const n of kd ? kd.out.split('\n').filter(Boolean) : []) {
      known.add(`kind-${n}`);
      out.push({
        key: `kind ${n}`, cells: [n, 'kind', state('Created')],
        actions: [open(`kind-${n}`), btn('Delete', sure(`Delete cluster ${n}?`, 'Everything in the cluster is deleted, including stored data.', 'Delete', () => openStream(`delete ${n}`, 'cluster.kindDo', { verb: 'delete', name: n })), 'danger')],
      });
    }
    for (const c of ctxs.filter((x) => !known.has(x.name))) {
      out.push({ key: c.name, cells: [c.name, c.local ? 'other local' : 'remote', state(c.local ? 'In kubeconfig' : 'Blocked: not on this machine', c.local ? '' : 'warn')], actions: [open(c.name)] });
    }
    return out;
  },
  empty: 'No clusters. Create one with "New kind cluster".',
};

const ready = (a = 0, b = 0) => state(`${a}/${b}`, a >= b ? 'ok' : 'warn');
function podState(p) {
  const all = [...(p.status.initContainerStatuses || []), ...(p.status.containerStatuses || [])];
  const waiting = all.map((c) => c.state?.waiting?.reason).find((r) => r && r !== 'PodInitializing' && r !== 'ContainerCreating');
  const text = p.metadata.deletionTimestamp ? 'Terminating' : waiting || p.status.reason || p.status.phase;
  const run = p.status.containerStatuses || [];
  return state(text, waiting || p.status.phase === 'Failed' ? 'err' : text === 'Succeeded' ? '' : text === 'Running' && run.every((c) => c.ready) ? 'ok' : 'warn');
}
const images = (o) => o.spec.template.spec.containers.map((c) => c.image).join(', ');
const count = (o) => String(Object.keys(o || {}).length);
// kind: [title, columns, cells(object), extra actions]
const K = {
  pods: ['Pods', ['State', 'Ready', 'Restarts', 'Node'], (o) => { const c = o.status.containerStatuses || []; return [podState(o), `${c.filter((x) => x.ready).length}/${o.spec.containers.length}`, String(c.reduce((n, x) => n + x.restartCount, 0)), o.spec.nodeName || '']; }, ['logs', 'shell', 'forward']],
  deployments: ['Deployments', ['Ready', 'Images'], (o) => [ready(o.status.readyReplicas, o.spec.replicas), images(o)], ['logs', 'scale', 'restart', 'forward']],
  statefulsets: ['StatefulSets', ['Ready', 'Images'], (o) => [ready(o.status.readyReplicas, o.spec.replicas), images(o)], ['logs', 'scale', 'restart']],
  daemonsets: ['DaemonSets', ['Ready', 'Images'], (o) => [ready(o.status.numberReady, o.status.desiredNumberScheduled), images(o)], ['logs', 'restart']],
  jobs: ['Jobs', ['Completed', 'Images'], (o) => [state(`${o.status.succeeded || 0}/${o.spec.completions ?? 1}`, o.status.failed && !o.status.succeeded ? 'err' : o.status.succeeded ? 'ok' : 'warn'), images(o)], ['logs']],
  cronjobs: ['CronJobs', ['Schedule', 'Suspended', 'Last run'], (o) => [o.spec.schedule, o.spec.suspend ? 'Yes' : 'No', age(o.status.lastScheduleTime)], []],
  services: ['Services', ['Type', 'Cluster IP', 'Ports'], (o) => [o.spec.type, o.spec.clusterIP || '', (o.spec.ports || []).map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol}`).join(', ')], ['forward']],
  ingresses: ['Ingresses', ['Class', 'Hosts'], (o) => [o.spec.ingressClassName || '', (o.spec.rules || []).map((r) => r.host || '*').join(', ')], []],
  configmaps: ['ConfigMaps', ['Keys'], (o) => [count(o.data)], []],
  secrets: ['Secrets', ['Type', 'Keys'], (o) => [o.type, count(o.data)], []],
  persistentvolumeclaims: ['Volume claims', ['State', 'Size', 'Class'], (o) => [state(o.status.phase, o.status.phase === 'Bound' ? 'ok' : 'warn'), o.status.capacity?.storage || '', o.spec.storageClassName || ''], []],
  nodes: ['Nodes', ['State', 'Version', 'CPU', 'Memory'], (o) => { const up = o.status.conditions.some((c) => c.type === 'Ready' && c.status === 'True'); return [state(`${up ? 'Ready' : 'Not ready'}${o.spec.unschedulable ? ', cordoned' : ''}`, !up ? 'err' : o.spec.unschedulable ? 'warn' : 'ok'), o.status.nodeInfo.kubeletVersion, o.status.capacity.cpu, `${(parseInt(o.status.capacity.memory, 10) / 1048576).toFixed(1)} GiB`]; }, ['cordon']],
  namespaces: ['Namespaces', ['State'], (o) => [state(o.status.phase, o.status.phase === 'Active' ? 'ok' : 'warn')], []],
};
const CLUSTER_WIDE = ['nodes', 'namespaces'];

function k8sActions(kind, o, extra) {
  const n = o.metadata.name;
  const p = { ctx, kind, name: n, ns: o.metadata.namespace };
  const make = {
    logs: () => btn('Logs', () => openStream(`logs ${n}`, 'k8s.logs', p)),
    shell: () => o.status.phase === 'Running' && btn('Shell', act('k8s.shell', p)),
    restart: () => btn('Restart', act('k8s.restart', p, `Restarting ${n}`)),
    scale: () => btn('Scale', async () => {
      const v = await ask({ title: `Scale ${n}`, ok: 'Scale', fields: [{ name: 'replicas', label: 'Replicas', type: 'number', min: 0, value: String(o.spec.replicas), required: true }] });
      if (v) await api('k8s.scale', { ...p, ...v });
    }),
    forward: () => btn('Forward', async () => {
      const spec = o.spec.template?.spec || o.spec;
      const port = String(o.spec.ports?.[0]?.port || spec.containers?.flatMap((c) => c.ports || [])[0]?.containerPort || '');
      const v = await ask({ title: `Forward a port to ${n}`, text: 'Stays open until you close its tab.', ok: 'Forward', fields: [
        { name: 'local', label: 'Port on this machine', type: 'number', min: 1, value: port && +port < 1024 ? String(8000 + +port) : port, required: true },
        { name: 'remote', label: 'Port in the cluster', type: 'number', min: 1, value: port, required: true }] });
      if (v) openStream(`forward ${v.local} to ${n}`, 'k8s.forward', { ...p, ...v });
    }),
    cordon: () => { const verb = o.spec.unschedulable ? 'uncordon' : 'cordon'; return btn(verb === 'cordon' ? 'Cordon' : 'Uncordon', act('k8s.cordon', { ...p, verb })); },
  };
  return [...extra.map((x) => make[x]()),
    btn('Describe', () => openStream(`describe ${n}`, 'k8s.describe', p, true)),
    btn('Edit', async () => {
      let yaml = (await api('k8s.yaml', p)).out;
      let error;
      for (;;) { // reopen with the text intact if Kubernetes rejects it
        const v = await ask({ title: `Edit ${n}`, text: error, ok: 'Save', wide: true, fields: [{ name: 'yaml', label: 'YAML', rows: 24, value: yaml }] });
        if (!v) return;
        yaml = v.yaml;
        try { await api('k8s.replace', { ctx, yaml }); return say(`Saved ${n}`, true); } catch (e) { error = e.message; }
      }
    }),
    kind !== 'nodes' && btn('Delete', sure(`Delete ${n}?`, kind === 'namespaces' ? 'Everything inside this namespace is deleted too.' : `Deletes it from ${ctx}${p.ns ? `, namespace ${p.ns}` : ''}.`, 'Delete', act('k8s.delete', p, `Deleting ${n}`)), 'danger')];
}

async function applyYaml() {
  let yaml = '';
  let error;
  for (;;) {
    const v = await ask({ title: 'Apply YAML', text: error || `Creates or updates resources in ${ctx}.`, ok: 'Apply', wide: true, fields: [{ name: 'yaml', label: 'YAML', rows: 20, value: yaml, required: true }] });
    if (!v) return;
    yaml = v.yaml;
    try { return say((await api('k8s.apply', { ctx, ns: namespace, yaml })).out, true); } catch (e) { error = e.message; }
  }
}

for (const [kind, [title, cols, cells, extra]] of Object.entries(K)) {
  const wide = CLUSTER_WIDE.includes(kind);
  views[kind] = {
    title, k8s: true, namespaced: !wide, cols: ['Name', ...(wide ? [] : ['Namespace']), ...cols, 'Age', ''],
    tools: () => [btn('Apply YAML', applyYaml)],
    load: async () => JSON.parse((await api('k8s.get', { ctx, kind, ns: wide ? '' : namespace })).out).items.map((o) => ({
      key: o.metadata.uid, cells: [o.metadata.name, ...(wide ? [] : [o.metadata.namespace]), ...cells(o), age(o.metadata.creationTimestamp)],
      actions: k8sActions(kind, o, extra),
    })),
    empty: `No ${title.toLowerCase()} here.`,
  };
}
views.events = {
  title: 'Events', k8s: true, namespaced: true, cols: ['Object', 'Namespace', 'Type', 'Reason', 'Message', 'Age'],
  load: async () => {
    const when = (e) => e.lastTimestamp || e.series?.lastObservedTime || e.eventTime || e.metadata.creationTimestamp;
    return JSON.parse((await api('k8s.get', { ctx, kind: 'events', ns: namespace })).out).items
      .sort((a, b) => new Date(when(b)) - new Date(when(a)))
      .map((e) => ({ key: e.metadata.uid, cells: [`${e.involvedObject.kind}/${e.involvedObject.name}`, e.metadata.namespace, state(e.type, e.type === 'Warning' ? 'warn' : 'ok'), e.reason, e.message, age(when(e))] }));
  },
  empty: 'No recent events.',
};
views.helm = {
  title: 'Helm releases', k8s: true, namespaced: true, cols: ['Name', 'Namespace', 'State', 'Chart', 'App version', 'Revision', ''],
  load: async () => JSON.parse((await api('helm.list', { ctx, ns: namespace })).out).map((r) => ({
    key: `${r.namespace}/${r.name}`, cells: [r.name, r.namespace, state(r.status, r.status === 'deployed' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'), r.chart, r.app_version, String(r.revision)],
    actions: [btn('Uninstall', sure(`Uninstall ${r.name}?`, 'Removes the release and the resources it created.', 'Uninstall', act('helm.uninstall', { ctx, name: r.name, ns: r.namespace })), 'danger')],
  })),
  empty: 'No Helm releases.',
};

// ---------- shell: navigation, polling, rendering ----------
const NAV = {
  Docker: ['containers', 'images', 'volumes', 'networks'],
  Kubernetes: ['clusters', ...Object.keys(K), 'events', 'helm'],
};
let view;
let rows = null;
const cache = new Map(); // last rows per page, shown at once while fresh ones load
const cacheKey = () => [view, ctx, namespace].join('|');
let token = 0;
let timer;

function button(b, key) {
  return h('button', {
    class: b.cls, 'data-key': `${key} ${b.label}`,
    async onclick(e) {
      const el = e.currentTarget;
      el.disabled = true;
      try { await b.onclick(); } catch (err) { say(err.message); }
      el.disabled = false;
      refresh();
    },
  }, b.label);
}

function render() {
  if (!rows) return;
  const v = views[view];
  const q = $('filter').value.trim().toLowerCase();
  const text = (r) => (r.find ?? r.cells.map((c) => (typeof c === 'string' ? c : c.textContent)).join(' ')).toLowerCase();
  const seen = rows.filter((r) => !q || text(r).includes(q));
  const focus = document.activeElement?.dataset?.key;
  if (!seen.length) return $('content').replaceChildren(h('p', { class: 'empty' }, q ? `Nothing matches "${q}".` : v.empty));
  const MONO = ['Image', 'Images', 'Ports', 'ID', 'Location', 'Cluster IP'];
  const NUM = ['CPU', 'Memory', 'Size', 'Age', 'Restarts'];
  $('content').replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, v.cols.map((c) => h('th', { scope: 'col' }, c || h('span', { 'aria-label': 'Actions' }))))),
    h('tbody', {}, seen.map((r) => {
      const actions = r.actions && h('td', {}, h('div', { class: 'actions' }, r.actions.filter(Boolean).map((b) => button(b, r.key))));
      return r.group
        ? h('tr', { class: 'group' }, h('td', { colSpan: v.cols.length - 1 }, r.group), actions)
        : h('tr', {}, r.cells.map((c, i) => h('td', { class: i === 0 ? 'main' : MONO.includes(v.cols[i]) ? 'mono' : NUM.includes(v.cols[i]) ? 'num' : null }, c)), actions);
    }))));
  if (focus) document.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

async function refresh() {
  clearTimeout(timer);
  const mine = ++token;
  const v = views[view];
  try {
    if (v.k8s) {
      if (!ctxs.length) await loadContexts();
      if (!ctx) throw new Error('No local cluster');
    }
    const next = await v.load();
    if (mine !== token) return;
    rows = next;
    cache.set(cacheKey(), next);
    if ($('status').dataset.from === 'load') $('status').textContent = '';
    render();
  } catch (e) {
    if (mine !== token) return;
    if (v.k8s) {
      rows = null;
      $('content').replaceChildren(h('div', { class: 'empty' }, h('p', {}, ctx ? `Cannot reach ${ctx}. It may be stopped.` : 'There is no Kubernetes cluster on this machine yet.'), h('a', { href: '#clusters' }, 'Go to Clusters')));
    }
    if (ctx || !v.k8s) { say(e.message); $('status').dataset.from = 'load'; }
  }
  if (!document.hidden) timer = setTimeout(refresh, view === 'clusters' ? 10000 : 3000);
}

async function drawScope() {
  const v = views[view];
  $('scope').replaceChildren();
  if (!v.k8s) return;
  await loadContexts().catch(() => {});
  const opts = (list, cur) => list.map(([value, label]) => h('option', { value, selected: value === cur }, label));
  const mine = view;
  const cluster = h('select', { 'aria-label': 'Cluster', onchange: (e) => setCtx(e.target.value) }, opts(ctxs.filter((c) => c.local).map((c) => [c.name, c.name]), ctx));
  $('scope').replaceChildren(cluster);
  if (!v.namespaced || !ctx) return;
  try {
    const names = JSON.parse((await api('k8s.get', { ctx, kind: 'namespaces' })).out).items.map((o) => o.metadata.name);
    if (mine !== view) return;
    if (namespace && !names.includes(namespace)) { namespace = localStorage.ns = ''; refresh(); }
    $('scope').replaceChildren(cluster, h('select', { 'aria-label': 'Namespace', onchange: (e) => { namespace = localStorage.ns = e.target.value; refresh(); } },
      opts([['', 'All namespaces'], ...names.map((n) => [n, n])], namespace)));
  } catch { /* refresh() reports an unreachable cluster */ }
}

function go() {
  const next = location.hash.slice(1);
  view = Object.hasOwn(views, next) ? next : 'containers';
  const v = views[view];
  reads.abort();
  reads = new AbortController();
  rows = cache.get(cacheKey()) || null;
  document.title = `${v.title} · Dockyard`;
  $('title').textContent = v.title;
  $('filter').value = '';
  $('status').textContent = '';
  if (rows) render(); else $('content').replaceChildren(h('p', { class: 'empty' }, 'Loading…'));
  $('tools').replaceChildren(...(v.tools?.() || []).map((b) => button(b, 'tool')));
  $('nav').replaceChildren(h('div', { class: 'brand' }, 'Dockyard'), ...Object.entries(NAV).flatMap(([title, items]) => [
    h('h2', {}, title), ...items.map((i) => h('a', { href: `#${i}`, 'aria-current': i === view ? 'page' : null }, views[i].title))]));
  drawScope();
  refresh();
}

$('filter').addEventListener('input', render);
addEventListener('hashchange', go);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
go();
