<h1 align="center">
  <img src="docs/logo.png" width="144" height="144" alt=""><br>
  dot.dash
</h1>

One screen for a self-hosted machine: its vitals, every container on it, and
the services you care about. Start, stop and restart containers, read their
logs, and jump to their web interfaces.

![dot.dash showing two machines, sixteen containers and eleven services](docs/screenshot.jpg)

It is built to sit behind `tailscale serve`, so the dashboard for a machine
lives at that machine's own address, `https://server.your-tailnet.ts.net`, and
only people on your tailnet can reach it.

- **Vitals** for CPU (with per-core load and temperature), GPU, memory, network
  and disks, read straight from the system every two seconds and kept for an
  hour, with a crosshair on every chart
- **Containers** with state, health, CPU, memory and network, a sparkline each,
  and one-click open, restart, stop and start; click one for details and live logs
- **Services** checked over HTTP or TCP on their own schedule, each with its
  recent history drawn as Morse: a dot for every answer, a dash for every miss
- **More machines** in the same dashboard, [side by side](docs/screenshot-machines.jpg)
  or one at a time, each read from a dot.dash running there
- **No database, no accounts, no telemetry.** One process, one optional YAML
  file, and history that lives in memory. All it writes to disk is one small
  state file, and only once [alerts](#alerts) are set up

There is a [light theme](docs/screenshot-light.jpg) too, and the layout folds
down to a tablet and a phone.

## Quick start

You need Docker with the Compose plugin. From a checkout of this repository:

```bash
docker compose up -d --build
```

The dashboard is now on `http://127.0.0.1:7070`, on that machine only. With no
configuration it shows the machine and every container on it.

To publish it on your tailnet:

```bash
sudo tailscale serve --bg 7070
```

That serves it at `https://<machine>.<tailnet>.ts.net` with a real certificate
(HTTPS has to be enabled for the tailnet, under DNS in the admin console).
`tailscale serve status` shows the address, and `tailscale serve --https=443 off`
takes it down again.

Want to look before you install anything? With [Bun](https://bun.sh):

```bash
bun install && bun run build && bun run start:demo
```

This runs the whole interface on made-up machines and containers.

## On a Mac

Containers on a Mac run inside a Linux virtual machine, so a dot.dash in Docker
reports that machine's CPU, memory and network rather than the Mac's. Run it
natively instead. It finds the socket of Docker Desktop, OrbStack or Colima by
itself.

With [Bun](https://bun.sh) installed, build a single executable and have launchd
keep it running from login:

```bash
bun install && bun run build:mac

mkdir -p ~/.local/bin ~/.config/dotdash ~/Library/Logs/dotdash ~/Library/LaunchAgents
cp dist/dotdash ~/.local/bin/
sed "s|__HOME__|$HOME|g" contrib/macos/dev.dotdash.plist > ~/Library/LaunchAgents/dev.dotdash.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.dotdash.plist
launchctl kickstart gui/$(id -u)/dev.dotdash
```

The dashboard is now on `http://127.0.0.1:7070`, and `tailscale serve --bg 7070`
publishes it as it does on Linux. Its configuration goes in
`~/.config/dotdash/dotdash.yaml`, environment variables in `~/.config/dotdash/.env`,
and its log is in `~/Library/Logs/dotdash`. After changing `.env` or the
executable, restart it with `launchctl kickstart -k gui/$(id -u)/dev.dotdash`. To
remove it, run `launchctl bootout gui/$(id -u)/dev.dotdash` and delete the files.

Memory in use is counted the way Activity Monitor counts it. macOS has no public
way to read the CPU temperature, so it is shown only when
[macmon](https://github.com/vladkens/macmon) is installed (`brew install macmon`).
How busy the GPU is comes from macmon too, so without it no GPU is shown.
A container's memory limit is that of the virtual machine unless it has its own.

### Keeping the dashboard in Docker

The native dot.dash can also be the agent that a dashboard in a container reads.
Give it a token and restart it:

```bash
(umask 077; echo "DOTDASH_AGENT_TOKEN=$(openssl rand -hex 32)" >> ~/.config/dotdash/.env)
launchctl kickstart -k gui/$(id -u)/dev.dotdash
```

Put the same token in the dashboard's `.env` as `MAC_AGENT_TOKEN`, and point its
`config/dotdash.yaml` at the Mac:

```yaml
machines:
  - id: mac
    url: http://host.docker.internal:7070
    token: ${MAC_AGENT_TOKEN}
```

Then run it with this in place of `compose.yaml`. It needs neither the Docker
socket nor the host's files, because the agent supplies the containers too:

```yaml
services:
  dotdash:
    build: .
    env_file: .env
    ports:
      - 127.0.0.1:7071:7070
    volumes:
      - ./config:/config
```

The dashboard is on `http://127.0.0.1:7071`. Seen through the agent, its own
container is like any other, so stopping it from there takes the dashboard down.

## Configuration

Everything is optional. To change something, copy the example and edit it:

```bash
cp config/dotdash.example.yaml config/dotdash.yaml
```

[`config/dotdash.example.yaml`](config/dotdash.example.yaml) documents every
key. Saving the file applies it straight away; if it has a mistake, the log says
what is wrong and the previous configuration keeps running.

### Describing containers

A container is listed under its own name until you say otherwise. The tidiest
place to say so is on the container itself:

```yaml
services:
  jellyfin:
    image: jellyfin/jellyfin
    labels:
      dotdash.name: Jellyfin
      dotdash.url: https://jellyfin.your-tailnet.ts.net
      dotdash.icon: di:jellyfin
      dotdash.group: Media
```

| Label           | What it does                                                                           |
| --------------- | -------------------------------------------------------------------------------------- |
| `dotdash.name`  | Display name                                                                           |
| `dotdash.url`   | Where "open" goes                                                                      |
| `dotdash.icon`  | `di:<name>` from [dashboard-icons][di], an https address, or a file in `config/icons/` |
| `dotdash.group` | Group name                                                                             |
| `dotdash.hide`  | `"true"` leaves the container off the dashboard                                        |

The same can be set per container name under `containers.overrides` in the
config file, which wins over labels. A container with no `url` links to its
first published TCP port unless you set `containers.portLinks: false`. A `url`
can be any address, an app link included, except one that runs script
(`javascript:`, `data:` or `vbscript:`): the config file refuses it, and on a
label it is ignored with a warning in the log. The config file also refuses a
`url` with its `http://` left off, such as `localhost:8080`, for a container or
a service: that link would go nowhere.

[di]: https://github.com/homarr-labs/dashboard-icons

### Services

Anything with an address can be watched, whether or not it is a container:

```yaml
services:
  - name: Home Assistant
    url: https://home.your-tailnet.ts.net
    group: Home
  - name: Router
    url: https://192.168.1.1
    insecure: true # self-signed certificate
    interval: 1m
  - name: NAS shares
    tcp: nas.lan:445
```

An HTTP service is up when it answers with a status under 400, or with what you
list in `expect`. Checks run from the dot.dash container, which shares the
host's network, so `127.0.0.1` and LAN names resolve the way they do on the host.
A `url` that is checked has to be an `http://` or `https://` address; with `tcp`
or a `check` address of its own it is only where a click goes, and can be any
link that does not run script.

### Who can press the buttons

By default, anyone who can open the dashboard can act on containers. To narrow
that down to particular people:

```yaml
actions:
  allow:
    - you@example.com
```

`tailscale serve` tells dot.dash who is looking, so the people listed get the
buttons and everyone else gets a read-only view. `actions.enabled: false` makes
it read-only for everybody.

### More machines

Run dot.dash on each machine. On the ones you want to read from elsewhere, set a
token before starting it:

```bash
echo "DOTDASH_AGENT_TOKEN=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

and publish it with `tailscale serve --bg 7070` as above. Then, on the machine
whose dashboard you want them in:

```yaml
machines:
  - id: local
  - id: nas
    url: https://nas.your-tailnet.ts.net
    token: ${NAS_AGENT_TOKEN}
```

with `NAS_AGENT_TOKEN=...` in that machine's `.env`, which Compose passes to the
container. Vitals, containers, logs and actions for `nas` then go through its
dot.dash. The agent endpoints do not exist on a machine until a token is set
there.

The machines need not run the same version of dot.dash. What another one sends is
checked before any of it is shown: what this version does not know is left out,
and what an older one does not send yet is filled in. An answer that cannot be
read counts as the machine being unreachable, with the reason on the dashboard
and in the log, such as `nas sent an answer dot.dash could not read
(containers[2].ports: expected array)`.

With more than one machine, the dashboard opens on all of them side by side,
with the containers that need attention listed under each. The charts share a
scale, so the same height means the same load everywhere. Pick a machine in the
header, or press its number, to see it in full; "All", or 0, goes back. The
browser remembers which you were looking at.

![Two machines side by side with the services next to them](docs/screenshot-machines.jpg)

### Alerts

dot.dash can send a push notification to your phone when something goes down,
and one more when it is back, with nothing in between. It publishes to an
[ntfy](https://ntfy.sh) server you run yourself; the ntfy app on your phone
subscribes to it.

```yaml
alerts:
  ntfy:
    url: https://ntfy.your-tailnet.ts.net
    topic: dotdash
    token: ${NTFY_TOKEN}
  link: https://server.your-tailnet.ts.net # where tapping a notification goes
```

What counts as down:

| What        | Down when                                                                             | Back when                                              |
| ----------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| A machine   | Read through its agent and unanswered for a minute (`offlineAfter`)                   | It answers                                             |
| Docker      | Not answering for 30 seconds                                                          | It answers                                             |
| A container | It exits with an error, runs out of memory, dies, keeps restarting or turns unhealthy | It has run for 30 seconds, stopped cleanly, or is gone |
| A service   | Two checks in a row fail                                                              | A check succeeds                                       |

Stopping a container is not an error: an exit code of 0, or of the signals
`docker stop` and `docker kill` send (130, 137 and 143), stays quiet unless
Docker says the kernel killed it for memory. A container that crashes and is
restarted over and over is one alert, since it is only back once it stays up.
While a machine is not answering, nothing is said about its containers.
A container that had already stopped with an error when dot.dash starts, or
when alerts are first switched on, stays quiet until it has been seen in
another state. The price is that a crash while dot.dash was not running goes
unreported, unless its alert was open from before.

Docker only counts as down on a machine where it has answered since dot.dash
started, so a machine without Docker stays quiet. The price is that Docker
already being down when dot.dash starts goes unreported, unless its alert was
open from before.

Turn alerts off where you do not want them:

```yaml
machines:
  - id: local
  - id: laptop # often off on purpose
    url: https://laptop.your-tailnet.ts.net
    token: ${LAPTOP_AGENT_TOKEN}
    alerts: false
  - id: nas
    url: https://nas.your-tailnet.ts.net
    token: ${NAS_AGENT_TOKEN}
    alerts:
      mute: [backup-*] # container names, * and ? are wildcards

services:
  - name: Router
    url: https://192.168.1.1
    alerts: false
```

A single container can also be muted with the label `dotdash.alerts: "false"`,
or `alerts: false` under `containers.overrides` on the machine it runs on.

Alerts that are open are kept in `alerts-state.json` next to the config file,
so restarting dot.dash or editing the config does not send them again. Notices
that have not been delivered yet are kept there too, so they still go out, in
order, if dot.dash restarts while ntfy cannot be reached.

dot.dash has to be able to write in that directory. Where it cannot, as with a
read-only config directory or the image's `/config` mounted `:ro`, set
`DOTDASH_STATE` to the path of the file in a place it can write to. In a
container that place should be a volume, so the file outlasts the container:

```yaml
services:
  dotdash:
    environment:
      DOTDASH_STATE: /state/alerts-state.json
    volumes:
      - ./config:/config:ro
      - ./state:/state
```

A file that cannot be saved is one warning in the log, and open alerts are then
sent again after a restart. A file that cannot be read, or is not what dot.dash
wrote, is ignored with a warning: dot.dash starts with no open alerts and
replaces it at the next save.

A notice that cannot be delivered is tried again every 30 seconds, for up to
six hours from when it was raised; at most 200 wait at a time, and the oldest
make room after that. A redirect is not a delivery: the notice waits, and the
log says which address to set `alerts.ntfy.url` to. Only an answer that says
the request itself is wrong (400, 401, 403 or 413) drops a notice at once. A
notice that arrives a minute or more after it was raised ends with a line such
as `Happened 12 minutes before this arrived.`, since ntfy shows only when it
arrived.

#### Who watches the watcher

A dot.dash cannot report its own machine going down. Have a dot.dash on a
second machine read the first one and alert only on whether it answers, so
the two do not both report the same containers:

```yaml
# On the second machine
machines:
  - id: local
    alerts: false # the main dashboard reports on this machine
  - id: main
    url: https://main.your-tailnet.ts.net
    token: ${MAIN_AGENT_TOKEN}
    alerts: { containers: false }
alerts:
  ntfy: { url: https://ntfy.your-tailnet.ts.net, topic: dotdash, token: "${NTFY_TOKEN}" }
```

The main machine needs `DOTDASH_AGENT_TOKEN` set for that, as in
[More machines](#more-machines).

#### Where to run ntfy

Not on a machine it reports on. If ntfy runs on the main machine, the alert
that the main machine is down has nowhere to go, and the same holds for the
second machine. A small cloud server on your tailnet suits it: it stays up
through power and internet outages at home, which are exactly when you want
to hear something. Run it with `auth-default-access: deny-all`, give dot.dash
a token that may only publish to the topic, and publish it with
`tailscale serve` like dot.dash. A phone with Tailscale connected then reaches
it; on iPhone, also set `upstream-base-url: https://ntfy.sh` in ntfy's
`server.yml` so iOS delivers notifications instantly. Only a message id goes
through ntfy.sh; the phone fetches the text from your server.

### Environment

| Variable              | Default                       | Meaning                                             |
| --------------------- | ----------------------------- | --------------------------------------------------- |
| `DOTDASH_HOST`        | `127.0.0.1`                   | Address to listen on                                |
| `DOTDASH_PORT`        | `7070`                        | Port to listen on                                   |
| `DOTDASH_CONFIG`      | `config/dotdash.yaml`         | Config file (`/config/dotdash.yaml` in the image)   |
| `DOTDASH_STATE`       | next to the config file       | Alerts state file, when that directory is read-only |
| `DOTDASH_HOST_ROOT`   | empty                         | Where the host's `/` is mounted inside a container  |
| `DOCKER_HOST`         | `unix:///var/run/docker.sock` | Engine API: a unix socket, `tcp://` or `http://`    |
| `DOTDASH_AGENT_TOKEN` | empty                         | Turns on the agent endpoints for another dot.dash   |
| `DOTDASH_TRUST_PROXY` | off                           | Believe Tailscale identity headers from any address |
| `DOTDASH_DEMO`        | off                           | Show made-up data                                   |

## Security

dot.dash controls containers, so treat access to it like access to the Docker
socket.

- It listens on loopback unless you change `DOTDASH_HOST`. Put `tailscale serve`
  or another authenticating proxy in front; do not expose the port itself.
- Actions need a header that a page on another site cannot send, and are refused
  when the browser reports a cross-site request.
- Tailscale's identity headers are believed only when the request comes from a
  proxy on the same machine. If your proxy runs elsewhere, set
  `DOTDASH_TRUST_PROXY=1` and make sure nothing else can reach the port.
- The dashboard can start, stop, restart, pause and resume containers. It cannot
  remove them, run commands in them or change them, and it will not stop the
  container it runs in.
- To hand it less than the whole Docker socket, point `DOCKER_HOST` at a socket
  proxy that allows `GET /version`, `GET` on containers and `POST` on the five
  actions above.
- The host's filesystem is mounted read-only, to read disk usage, the OS name
  and temperature sensors.

## How it is put together

A single [Bun](https://bun.sh) process serves the API and the built interface.

| Part      | Made with                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Server    | Bun, [Hono](https://hono.dev), [Zod](https://zod.dev); `/proc`, `/sys` and the Docker Engine API read directly, system tools on macOS |
| Interface | React, [visx](https://airbnb.io/visx) for the charts, Tailwind CSS, Vite                                                              |
| Live data | One server-sent event stream: a snapshot, then small updates                                                                          |
| Tooling   | TypeScript, Biome, `bun test`                                                                                                         |

```
src/server    reading the machine, Docker, service checks, the HTTP API
src/client    the interface: tiles, charts, the container sheet
src/shared    the types both sides agree on
test          bun tests, including a stand-in Docker Engine on a unix socket
```

## Development

```bash
bun install
bun run dev        # API on :7070, interface with hot reload on :5173
bun run dev:demo   # the same, on made-up data
bun test
bun run typecheck
bun run lint
```

Outside a container, dot.dash reads the machine it runs on directly. It needs
to be able to open the Docker socket to list containers; without that, the
vitals still work and the containers tile says what went wrong. Podman's
Docker-compatible socket works as well: start it with `podman system service`
and point `DOCKER_HOST` at it.

### The layout

On a desktop the tiles sit on a grid twelve columns wide and eight rows tall
that fills the window exactly. Rearrange or resize them under `layout` in the
config file; the example lists the default arrangement. This is the view of one
machine; the view of all of them arranges itself. When no services are
configured, their place is taken by a tile ranking the busiest containers.

On a machine with a GPU, a GPU tile appears by itself beside the CPU tile, the
two sharing the CPU tile's place; with several GPUs it follows the busiest and
has a bar for each. A layout of your own can place it as type `gpu`, and on a
machine without one it says no GPU was found.

AMD GPUs are read through `/sys`, NVIDIA GPUs through `nvidia-smi`, and Apple
Silicon through macmon. In a container, `nvidia-smi` is only there when the
[NVIDIA Container Toolkit](https://github.com/NVIDIA/nvidia-container-toolkit)
gives the container the GPU. Intel GPUs on Linux are not read, nor is a Mac's
GPU without macmon, and Docker does not say how much of a GPU each container
uses.

## License

dot.dash is released under the [MIT License](LICENSE).
