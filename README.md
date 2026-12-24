# Dockyard

One local web page to control Docker and Kubernetes on your machine.

Dockyard is a small Node server with no dependencies and no build step. It runs the `docker`, `kubectl`, `minikube`, `kind` and `helm` commands you already have, and shows the results in the browser.

![Containers page with a Compose project, CPU and memory use, and a live log](docs/containers.png)

![Pods page for a local kind cluster](docs/pods.png)

<sub>Screenshots show demo data.</sub>

## Start

You need [Node.js](https://nodejs.org) 20 or newer, and Docker.

```bash
git clone https://github.com/alon-shviki/dockyard.git
cd dockyard
npm start
```

Open http://localhost:7070. There is nothing to install. To use another port, run `PORT=7071 npm start`.

These are needed only for the matching pages:

| Tool | Used for |
| --- | --- |
| `docker compose` | Actions on a whole Compose project |
| `kubectl` | All Kubernetes pages |
| `minikube`, `kind` | Creating, starting and deleting local clusters |
| `helm` | Helm releases |
| `x-terminal-emulator` | The Shell buttons (Debian, Ubuntu and similar) |

Dockyard is developed and tested on Linux.

## What it controls

| Area | Actions |
| --- | --- |
| Containers | Run, start, stop, restart, pause, kill, remove, live logs, shell, inspect, CPU and memory |
| Compose projects | Start, stop, restart or take down all containers together |
| Images, volumes, networks | List, inspect, remove; pull and prune images, clear the build cache, show disk usage |
| Clusters | Start, stop and delete minikube profiles; create and delete kind clusters |
| Workloads | Pods, Deployments, StatefulSets, DaemonSets, Jobs, CronJobs: logs, shell, port-forward, scale, restart |
| Other resources | Services, Ingresses, ConfigMaps, Secrets, volume claims, Nodes, Namespaces, Events |
| Any of these except Events | Describe and edit as YAML; delete (except Nodes); apply new YAML |
| Helm | List and uninstall releases |

Up to four live tabs, such as logs and port-forwards, can be open at once. Closing a tab ends its log or port-forward.

## Security

**Anyone who can use Dockyard has the equivalent of root on your machine**, because that is what access to Docker gives. Do not expose it to a network, through a reverse proxy, a tunnel or a container port.

What it does to stay local:

- It listens on `127.0.0.1` only.
- It rejects requests with any other `Host`, which stops DNS rebinding, and requires a custom header, which stops other websites from sending commands through your browser.
- It can run only the commands listed in `ACTIONS` in [`server.js`](server.js). They run without a shell, and names are checked so they cannot be read as flags.
- The page builds everything from plain text under a strict Content Security Policy, so a hostile container name or label cannot run code.
- It works only with clusters on this machine: minikube, or an API server on a loopback address. Other contexts in your kubeconfig are shown as blocked, and the server refuses them.

What it does not protect against:

- There is no login. Any program or user on the same machine can use it while it runs.
- An SSH tunnel to a remote cluster on a loopback port looks like a local cluster.
- Secrets and environment variables are visible in the page through Edit and Inspect.

To report a vulnerability, use [private reporting](https://github.com/alon-shviki/dockyard/security/advisories/new) instead of a public issue.

## Development

```bash
npm test
```

The tests cover the cluster guard, input checks and request checks, and need `kubectl` for one case.

| File | Contents |
| --- | --- |
| `server.js` | HTTP server, allowed commands, safety checks |
| `public/app.js` | The whole interface, in plain JavaScript |
| `public/style.css` | Light and dark themes, following the system setting |
| `test.js` | Tests, using Node's built-in runner |

To add an action, add an entry to `ACTIONS` in `server.js` and a button in `public/app.js`.
