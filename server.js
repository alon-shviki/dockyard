'use strict';
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const PORT = Number(process.env.PORT) || 7070;

// ---------- input validation: everything ends up in an argv, never in a shell ----------
class BadInput extends Error {}
const bad = (msg) => { throw new BadInput(msg); };
// No leading "-", so a name can never be read as a flag.
const name = (v) => (typeof v === 'string' && v.length < 512 && /^[a-zA-Z0-9][\w.:/@-]*$/.test(v) ? v : bad(`Invalid name: ${v}`));
const oneOf = (v, list) => (list.includes(v) ? v : bad(`Not allowed: ${v}`));
const int = (v, min, max) => (/^\d+$/.test(v) && +v >= min && +v <= max ? String(+v) : bad(`Expected a number from ${min} to ${max}`));
const words = (v) => String(v || '').split(/\s+/).filter(Boolean);
const lines = (v) => String(v || '').split('\n').map((s) => s.trim()).filter(Boolean);

const KINDS = ['pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'services', 'ingresses',
  'configmaps', 'secrets', 'persistentvolumeclaims', 'nodes', 'namespaces', 'events'];
const kubectl = (p, ...args) => ['kubectl', `--context=${name(p.ctx)}`, ...args];
const ns = (p) => (p.ns ? [`--namespace=${name(p.ns)}`] : []);
const ref = (p) => `${oneOf(p.kind, KINDS)}/${name(p.name)}`;
const SHELL = ['sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh'];
const terminal = (...args) => ['x-terminal-emulator', '-e', ...args];

// ---------- the only commands this server can run ----------
// stream: send output live. keep: finish even if the browser goes away. detach: open a window and return.
const ACTIONS = {
  'docker.containers': { cmd: () => ['docker', 'ps', '-a', '--no-trunc', '--format', 'json'] },
  'docker.stats': { cmd: () => ['docker', 'stats', '--no-stream', '--no-trunc', '--format', 'json'] },
  'docker.images': { cmd: () => ['docker', 'images', '--format', 'json'] },
  'docker.volumes': { cmd: () => ['docker', 'volume', 'ls', '--format', 'json'] },
  'docker.networks': { cmd: () => ['docker', 'network', 'ls', '--format', 'json'] },
  'docker.df': { cmd: () => ['docker', 'system', 'df', '-v'], stream: true },
  'docker.container': { cmd: (p) => ['docker', oneOf(p.verb, ['start', 'stop', 'restart', 'pause', 'unpause', 'kill', 'rm']), name(p.id)] },
  'docker.project': { cmd: (p) => ['docker', 'compose', '-p', name(p.project), oneOf(p.verb, ['start', 'stop', 'restart', 'down'])], stream: true, keep: true },
  'docker.logs': { cmd: (p) => ['docker', 'logs', '-f', '--tail=500', name(p.id)], stream: true },
  'docker.inspect': { cmd: (p) => ['docker', 'inspect', name(p.id)], stream: true },
  'docker.shell': { cmd: (p) => terminal('docker', 'exec', '-it', name(p.id), ...SHELL), detach: true },
  'docker.pull': { cmd: (p) => ['docker', 'pull', name(p.image)], stream: true, keep: true },
  'docker.run': {
    cmd: (p) => ['docker', 'run', '-d',
      ...(p.name ? [`--name=${name(p.name)}`] : []),
      ...words(p.ports).map((v) => `--publish=${v}`),
      ...lines(p.env).map((v) => `--env=${v}`),
      ...lines(p.volumes).map((v) => `--volume=${v}`),
      name(p.image), ...words(p.command)],
    stream: true, keep: true,
  },
  'docker.remove': { cmd: (p) => ['docker', oneOf(p.type, ['image', 'volume', 'network']), 'rm', name(p.id)] },
  'docker.prune': { cmd: (p) => ['docker', oneOf(p.type, ['image', 'builder']), 'prune', '-f'], stream: true, keep: true },

  'cluster.minikube': { cmd: () => ['minikube', 'profile', 'list', '-o', 'json'] },
  'cluster.kind': { cmd: () => ['kind', 'get', 'clusters'] },
  'cluster.minikubeDo': {
    cmd: (p) => ['minikube', oneOf(p.verb, ['start', 'stop', 'delete']), '-p', name(p.name), ...(p.verb === 'start' ? ['--keep-context'] : [])],
    stream: true, keep: true,
  },
  'cluster.kindDo': { cmd: (p) => ['kind', oneOf(p.verb, ['create', 'delete']), 'cluster', '--name', name(p.name)], stream: true, keep: true },

  'k8s.get': { cmd: (p) => kubectl(p, 'get', oneOf(p.kind, KINDS), ...(p.ns ? ns(p) : ['-A']), '-o', 'json', '--request-timeout=8s') },
  'k8s.describe': { cmd: (p) => kubectl(p, 'describe', ref(p), ...ns(p)), stream: true },
  'k8s.yaml': { cmd: (p) => kubectl(p, 'get', ref(p), ...ns(p), '-o', 'yaml') },
  'k8s.logs': { cmd: (p) => kubectl(p, 'logs', ref(p), ...ns(p), '-f', '--tail=500', '--all-containers', '--max-log-requests=20'), stream: true },
  'k8s.shell': { cmd: (p) => terminal(...kubectl(p, 'exec', '-it', name(p.name), ...ns(p), '--', ...SHELL)), detach: true },
  'k8s.forward': {
    cmd: (p) => kubectl(p, 'port-forward', ref(p), `${int(p.local, 1, 65535)}:${int(p.remote, 1, 65535)}`, ...ns(p)),
    stream: true,
  },
  'k8s.delete': { cmd: (p) => kubectl(p, 'delete', ref(p), ...ns(p), '--wait=false') },
  'k8s.scale': { cmd: (p) => kubectl(p, 'scale', ref(p), ...ns(p), `--replicas=${int(p.replicas, 0, 1000)}`) },
  'k8s.restart': { cmd: (p) => kubectl(p, 'rollout', 'restart', ref(p), ...ns(p)) },
  'k8s.cordon': { cmd: (p) => kubectl(p, oneOf(p.verb, ['cordon', 'uncordon']), name(p.name)) },
  'k8s.apply': { cmd: (p) => kubectl(p, 'apply', ...ns(p), '-f', '-'), stdin: (p) => String(p.yaml) },
  // replace, not apply: it is rejected if the object changed since it was opened.
  'k8s.replace': { cmd: (p) => kubectl(p, 'replace', '-f', '-'), stdin: (p) => String(p.yaml) },
  'helm.list': { cmd: (p) => ['helm', 'list', '-a', `--kube-context=${name(p.ctx)}`, ...(p.ns ? ns(p) : ['-A']), '-o', 'json'] },
  'helm.uninstall': { cmd: (p) => ['helm', 'uninstall', name(p.name), `--kube-context=${name(p.ctx)}`, ...ns(p)] },
};

// ---------- cluster guard: only clusters on this machine ----------
// ponytail: an SSH tunnel to a remote cluster on a loopback port looks local. Add a per-context allowlist if you use those.
function isLocalCluster(cluster = {}) {
  if (cluster['proxy-url'] || cluster['tls-server-name']) return false;
  if ((cluster.extensions || []).some((e) => e.extension?.provider === 'minikube.sigs.k8s.io')) return true;
  let host;
  try { host = new URL(cluster.server).hostname; } catch { return false; }
  return host === 'localhost' || host === '[::1]' || host === '0.0.0.0' || host === 'kubernetes.docker.internal' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function contextsFrom(config) {
  const clusters = Object.fromEntries((config.clusters || []).map((c) => [c.name, c.cluster]));
  return (config.contexts || []).map((c) => ({
    name: c.name, local: isLocalCluster(clusters[c.context.cluster]), server: clusters[c.context.cluster]?.server,
  }));
}

// kubectl and helm wait 30 to 40 seconds for a stopped cluster, so check the port first.
function reachable(server, ms = 1000) {
  return new Promise((resolve) => {
    const u = new URL(server);
    const s = net.connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443) });
    const end = (up) => { s.destroy(); resolve(up); };
    s.setTimeout(ms, () => end(false));
    s.on('connect', () => end(true));
    s.on('error', () => end(false));
  });
}

function run([bin, ...args], stdin) {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { maxBuffer: 64 << 20, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: stdout, err: err ? stderr.trim() || err.message : '' }));
    child.stdin.on('error', () => {}); // the command may exit before reading its input
    child.stdin.end(stdin);
  });
}

async function contexts() {
  const r = await run(['kubectl', 'config', 'view', '-o', 'json']);
  return r.ok ? contextsFrom(JSON.parse(r.out)) : [];
}

function stream([bin, ...args], res, keep) {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (d) => { if (!res.destroyed) res.write(d); };
  child.stdout.on('data', write);
  child.stderr.on('data', write);
  child.on('error', (e) => { if (!res.destroyed) res.end(`${e.message}\n`); });
  child.on('close', (code) => { if (!res.destroyed && !res.writableEnded) res.end(`\n[${code === 0 ? 'finished' : `failed, exit code ${code}`}]\n`); });
  res.on('close', () => { if (!keep) child.kill(); });
}

function detach([bin, ...args]) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => resolve({ ok: false, out: '', err: `Could not open a terminal: ${e.message}` }));
    child.on('spawn', () => { child.unref(); resolve({ ok: true, out: '', err: '' }); });
  });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 5 << 20) bad('Request too large');
    chunks.push(c);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { bad('Invalid JSON'); }
  return body && typeof body === 'object' ? body : bad('Expected a JSON object');
}

// ---------- http ----------
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

async function handle(req, res) {
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  // Docker access is root access. The Host check stops DNS rebinding; the custom header stops
  // other websites, which cannot send it without a CORS preflight that is never granted.
  const port = req.socket.localPort;
  if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return json(403, { ok: false, err: 'Forbidden host' });

  if (req.method === 'GET' && Object.hasOwn(FILES, req.url)) {
    const [file, type] = FILES[req.url];
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
    return fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
  }
  if (req.method !== 'POST' || !req.url.startsWith('/api/')) return json(404, { ok: false, err: 'Not found' });
  if (req.headers['x-dockyard'] !== '1') return json(403, { ok: false, err: 'Forbidden' });

  const id = req.url.slice(5);
  if (id === 'contexts') return json(200, { ok: true, contexts: (await contexts()).map(({ name, local }) => ({ name, local })) });
  if (!Object.hasOwn(ACTIONS, id)) return json(404, { ok: false, err: 'Unknown action' });
  const action = ACTIONS[id];
  const p = await readBody(req);
  const argv = action.cmd(p);
  if (/^(k8s|helm)\./.test(id)) {
    const c = (await contexts()).find((x) => x.local && x.name === p.ctx);
    if (!c) return json(403, { ok: false, err: `"${p.ctx}" is not a cluster on this machine` });
    if (!(await reachable(c.server))) return json(503, { ok: false, err: `${p.ctx} is not running` });
  }
  if (action.stream) return stream(argv, res, action.keep);
  json(200, action.detach ? await detach(argv) : await run(argv, action.stdin?.(p)));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!(e instanceof BadInput)) console.error(e);
    if (res.headersSent) return res.destroy();
    res.writeHead(e instanceof BadInput ? 400 : 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, err: e.message }));
  });
});

if (require.main === module) {
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Try: PORT=7071 npm start` : e.message); process.exit(1); });
  server.listen(PORT, '127.0.0.1', () => console.log(`Dockyard: http://localhost:${PORT}`));
}
module.exports = { server, ACTIONS, isLocalCluster, reachable };
