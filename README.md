# Dockyard

One local web page to control Docker and Kubernetes on this machine. It has no dependencies: a small Node server runs your own `docker`, `kubectl`, `minikube`, `kind` and `helm`.

```bash
npm start        # http://localhost:7070
npm test
```

Use another port with `PORT=7071 npm start`. Requires Node 20 or newer.

## What it controls

- **Containers**: run, start, stop, restart, pause, kill, remove, live logs, shell, inspect, CPU and memory. Compose projects are grouped and can be started, stopped or taken down together.
- **Images, volumes, networks**: list, inspect, remove, pull, prune, disk usage.
- **Clusters**: start, stop and delete minikube profiles; create and delete kind clusters.
- **Kubernetes**: pods, workloads, services, config, storage, nodes, events and Helm releases. Logs, shell, port-forward, scale, restart, describe, edit, delete, apply YAML.

Shell opens a real terminal window through `x-terminal-emulator`.

## Safety

- Docker access is equivalent to root, so the server listens on 127.0.0.1 only and rejects requests made by other websites. Any program or user on this machine can still use it while it runs.
- Only clusters on this machine can be used: minikube, or an API server on a loopback address. Other contexts are listed as blocked and refused by the server. An SSH tunnel to a remote cluster looks local.
- The server can run only the commands in the `ACTIONS` table in `server.js`, always without a shell.
