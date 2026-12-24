'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { server, ACTIONS, isLocalCluster, reachable } = require('./server.js');

test('only clusters on this machine count as local', () => {
  const minikube = [{ name: 'cluster_info', extension: { provider: 'minikube.sigs.k8s.io' } }];
  assert(isLocalCluster({ server: 'https://127.0.0.1:41000' }));
  assert(isLocalCluster({ server: 'https://192.168.49.2:8443', extensions: minikube }));
  for (const s of ['https://X.gr7.eu-west-1.eks.amazonaws.com', 'https://10.0.0.4:6443', 'https://127.0.0.1.evil.com', 'https://localhost.evil.com', '', undefined]) {
    assert(!isLocalCluster({ server: s }), String(s));
  }
  assert(!isLocalCluster({ server: 'https://127.0.0.1:1', 'proxy-url': 'http://x' }));
  assert(!isLocalCluster(undefined));
});

test('a stopped cluster is detected quickly', async (t) => {
  const s = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.on('listening', r));
  t.after(() => s.close());
  assert.equal(await reachable(`https://127.0.0.1:${s.address().port}`), true);
  const start = Date.now();
  assert.equal(await reachable('https://192.0.2.1:8443', 200), false); // TEST-NET, never answers
  assert(Date.now() - start < 1000);
});

test('names cannot become flags and verbs are allowlisted', () => {
  const rejects = (id, p) => assert.throws(() => ACTIONS[id].cmd(p), undefined, `${id} ${JSON.stringify(p)}`);
  rejects('docker.container', { verb: 'rm', id: '--force' });
  rejects('docker.container', { verb: 'exec', id: 'a' });
  rejects('docker.container', { verb: 'rm', id: ['a'] });
  rejects('docker.run', { image: '--privileged' });
  rejects('k8s.get', { ctx: 'minikube', kind: '--all' });
  rejects('k8s.delete', { ctx: 'minikube', kind: 'pods', name: 'a b' });
  rejects('k8s.scale', { ctx: 'minikube', kind: 'deployments', name: 'a', replicas: '-1' });
  assert.deepEqual(ACTIONS['docker.run'].cmd({ image: 'nginx:1', ports: '80:80 81:81', env: 'A=b c\n' }),
    ['docker', 'run', '-d', '--publish=80:80', '--publish=81:81', '--env=A=b c', 'nginx:1']);
});

test('requests from other sites and to other clusters are refused', async (t) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();
  const post = (url, headers, body = '{}') => new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', path: url, method: 'POST', headers, agent: false }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  });
  const ok = { 'x-dockyard': '1' };
  assert.equal(await post('/api/contexts', {}), 403);
  assert.equal(await post('/api/contexts', { ...ok, host: `evil.com:${port}` }), 403);
  assert.equal(await post('/api/contexts', ok), 200);
  assert.equal(await post('/api/constructor', ok), 404);
  assert.equal(await post('/api/docker.logs', ok, '{"id":"-f"}'), 400);
  assert.equal(await post('/api/docker.logs', ok, 'null'), 400);
  assert.equal(await post('/api/k8s.get', ok, '{"ctx":"no-such-local-cluster","kind":"pods"}'), 403);
});
