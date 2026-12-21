import type {
  ContainerAction,
  ContainerInfo,
  ContainerState,
  FsUsage,
  GpuReading,
  Health,
  LogLine,
  MachineInfo,
  ServicePoint,
  ServiceState,
} from "../shared/types";
import type { LogOptions, MachineSource, SourceEvent } from "./sources";

/**
 * Demo mode: made-up machines, containers and services that move like real
 * ones. Everything downstream of a source (history, streaming, actions, logs)
 * runs exactly as it does against real hardware.
 */

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TB = 1024 ** 4;

/** Small seeded generator so the demo looks the same on every start. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A value that wanders around a mean and drifts back to it. */
class Wander {
  private value: number;
  constructor(
    private readonly rand: () => number,
    private readonly mean: number,
    private readonly spread: number,
    private readonly pull = 0.08,
  ) {
    this.value = mean;
  }
  next(): number {
    const noise = (this.rand() + this.rand() + this.rand() - 1.5) * this.spread;
    this.value += (this.mean - this.value) * this.pull + noise;
    return this.value;
  }
}

interface DemoContainerSpec {
  name: string;
  label?: string;
  image: string;
  project: string | null;
  cpu: number;
  mem: number;
  ports?: [number, number][];
  url?: string;
  state?: ContainerState;
  health?: Health;
  exitCode?: number;
  net?: number;
}

interface DemoGpuSpec {
  name: string;
  memTotal: number;
  /** Percent busy between jobs. */
  usageMean: number;
  /** Share of the memory in use between jobs. */
  memMean: number;
  temp: number;
}

interface DemoMachineSpec {
  id: string;
  seed: number;
  info: Omit<MachineInfo, "bootTime">;
  uptimeDays: number;
  memTotal: number;
  swapTotal: number;
  cpuMean: number;
  memMean: number;
  netMean: number;
  temp: number;
  gpu?: DemoGpuSpec;
  fs: FsUsage[];
  containers: DemoContainerSpec[];
}

const link = (name: string) => `https://${name}.home.example`;

export const DEMO_MACHINES: DemoMachineSpec[] = [
  {
    id: "atlas",
    seed: 7,
    info: {
      hostname: "atlas",
      os: "Debian GNU/Linux 13 (trixie)",
      kernel: "6.12.48-amd64",
      arch: "x64",
      cpuModel: "AMD Ryzen 7 5700X",
      cores: 16,
      docker: "29.1.2",
    },
    uptimeDays: 41.3,
    memTotal: 64 * GB,
    swapTotal: 8 * GB,
    cpuMean: 17,
    memMean: 0.41,
    netMean: 2.4 * MB,
    temp: 52,
    gpu: {
      name: "NVIDIA GeForce RTX 3060",
      memTotal: 12 * GB,
      usageMean: 6,
      memMean: 0.18,
      temp: 41,
    },
    fs: [
      {
        mount: "/",
        device: "/dev/nvme0n1p2",
        type: "ext4",
        total: 476 * GB,
        used: 198 * GB,
        avail: 254 * GB,
      },
      {
        mount: "/mnt/media",
        device: "/dev/md0",
        type: "xfs",
        total: 14.5 * TB,
        used: 9.9 * TB,
        avail: 4.6 * TB,
      },
      {
        mount: "/mnt/backup",
        device: "/dev/sdc1",
        type: "ext4",
        total: 3.6 * TB,
        used: 3.2 * TB,
        avail: 0.4 * TB,
      },
    ],
    containers: [
      {
        name: "traefik",
        label: "Traefik",
        image: "traefik:v3.5",
        project: "edge",
        cpu: 0.6,
        mem: 62 * MB,
        ports: [
          [80, 80],
          [443, 443],
        ],
        net: 900_000,
      },
      {
        name: "jellyfin",
        label: "Jellyfin",
        image: "jellyfin/jellyfin:10.11",
        project: "media",
        cpu: 38,
        mem: 1.9 * GB,
        ports: [[8096, 8096]],
        url: link("jellyfin"),
        health: "healthy",
        net: 1_400_000,
      },
      {
        name: "immich-server",
        label: "Immich",
        image: "ghcr.io/immich-app/immich-server:v2.3",
        project: "immich",
        cpu: 4.2,
        mem: 720 * MB,
        ports: [[2283, 2283]],
        url: link("photos"),
        health: "healthy",
        net: 120_000,
      },
      {
        name: "immich-ml",
        label: "Immich ML",
        image: "ghcr.io/immich-app/immich-machine-learning:v2.3",
        project: "immich",
        cpu: 11,
        mem: 2.3 * GB,
        health: "healthy",
      },
      {
        name: "immich-postgres",
        label: "Immich Postgres",
        image: "ghcr.io/immich-app/postgres:16",
        project: "immich",
        cpu: 1.4,
        mem: 410 * MB,
        health: "healthy",
      },
      {
        name: "immich-valkey",
        label: "Immich Valkey",
        image: "valkey/valkey:8",
        project: "immich",
        cpu: 0.3,
        mem: 21 * MB,
        health: "healthy",
      },
      {
        name: "homeassistant",
        label: "Home Assistant",
        image: "ghcr.io/home-assistant/home-assistant:2026.12",
        project: "home",
        cpu: 2.6,
        mem: 610 * MB,
        ports: [[8123, 8123]],
        url: link("home"),
        net: 46_000,
      },
      {
        name: "mosquitto",
        label: "Mosquitto",
        image: "eclipse-mosquitto:2",
        project: "home",
        cpu: 0.1,
        mem: 9 * MB,
        ports: [[1883, 1883]],
      },
      {
        name: "paperless",
        label: "Paperless",
        image: "ghcr.io/paperless-ngx/paperless-ngx:2.20",
        project: "docs",
        cpu: 1.1,
        mem: 880 * MB,
        ports: [[8000, 8000]],
        url: link("paperless"),
        health: "healthy",
      },
      {
        name: "vaultwarden",
        label: "Vaultwarden",
        image: "vaultwarden/server:1.35",
        project: "vault",
        cpu: 0.1,
        mem: 58 * MB,
        ports: [[8222, 80]],
        url: link("vault"),
        health: "healthy",
      },
      {
        name: "forgejo",
        label: "Forgejo",
        image: "codeberg.org/forgejo/forgejo:13",
        project: "dev",
        cpu: 0.9,
        mem: 240 * MB,
        ports: [
          [3000, 3000],
          [2222, 22],
        ],
        url: link("git"),
      },
      {
        name: "grafana",
        label: "Grafana",
        image: "grafana/grafana:12.3",
        project: "observe",
        cpu: 0.7,
        mem: 190 * MB,
        ports: [[3001, 3000]],
        url: link("grafana"),
      },
      {
        name: "prometheus",
        label: "Prometheus",
        image: "prom/prometheus:v3.8",
        project: "observe",
        cpu: 2.2,
        mem: 530 * MB,
        ports: [[9090, 9090]],
      },
      {
        name: "adguard",
        label: "AdGuard Home",
        image: "adguard/adguardhome:v0.107",
        project: "edge",
        cpu: 0.8,
        mem: 140 * MB,
        ports: [
          [53, 53],
          [3002, 3000],
        ],
        url: link("dns"),
        net: 24_000,
      },
      {
        name: "miniflux",
        label: "Miniflux",
        image: "miniflux/miniflux:2.2",
        project: "reading",
        cpu: 0.2,
        mem: 44 * MB,
        ports: [[8085, 8080]],
        url: link("rss"),
        health: "unhealthy",
      },
      {
        name: "restic-nightly",
        label: "Restic nightly",
        image: "restic/restic:0.18",
        project: "backup",
        cpu: 0,
        mem: 0,
        state: "exited",
        exitCode: 0,
      },
    ],
  },
  {
    id: "nas",
    seed: 23,
    info: {
      hostname: "nas",
      os: "Ubuntu 24.04.3 LTS",
      kernel: "6.8.0-88-generic",
      arch: "x64",
      cpuModel: "Intel N100",
      cores: 4,
      docker: "28.5.1",
    },
    uptimeDays: 118.6,
    memTotal: 16 * GB,
    swapTotal: 2 * GB,
    cpuMean: 9,
    memMean: 0.33,
    netMean: 0.5 * MB,
    temp: 44,
    fs: [
      {
        mount: "/",
        device: "/dev/sda2",
        type: "ext4",
        total: 117 * GB,
        used: 22 * GB,
        avail: 89 * GB,
      },
      {
        mount: "/tank",
        device: "tank",
        type: "zfs",
        total: 21.8 * TB,
        used: 13.1 * TB,
        avail: 8.7 * TB,
      },
    ],
    containers: [
      {
        name: "samba",
        label: "Samba",
        image: "ghcr.io/servercontainers/samba:a3.22",
        project: "shares",
        cpu: 1.2,
        mem: 96 * MB,
        ports: [[445, 445]],
        net: 320_000,
      },
      {
        name: "syncthing",
        label: "Syncthing",
        image: "syncthing/syncthing:2.0",
        project: "sync",
        cpu: 3.1,
        mem: 210 * MB,
        ports: [[8384, 8384]],
        url: link("sync"),
        health: "healthy",
        net: 90_000,
      },
      {
        name: "scrutiny",
        label: "Scrutiny",
        image: "ghcr.io/analogj/scrutiny:v0.8",
        project: "disks",
        cpu: 0.2,
        mem: 74 * MB,
        ports: [[8080, 8080]],
        url: link("disks"),
      },
      {
        name: "rest-server",
        label: "Restic REST",
        image: "restic/rest-server:0.14",
        project: "backup",
        cpu: 0.4,
        mem: 38 * MB,
        ports: [[8001, 8000]],
      },
      {
        name: "node-exporter",
        label: "Node exporter",
        image: "prom/node-exporter:v1.10",
        project: "observe",
        cpu: 0.1,
        mem: 18 * MB,
        ports: [[9100, 9100]],
      },
    ],
  },
];

/** A GPU that idles along, with now and then a job (a transcode, a model) working it hard. */
class DemoGpu {
  private readonly rand: () => number;
  private readonly usage: Wander;
  private readonly mem: Wander;
  private readonly temp: Wander;
  private job = 0;
  private jobHeight = 0;
  private lift = 0;

  constructor(
    private readonly spec: DemoGpuSpec,
    seed: number,
  ) {
    // A generator of its own, so the rest of the machine moves as it did before it had a GPU.
    this.rand = mulberry32(seed);
    this.usage = new Wander(this.rand, spec.usageMean, 2.4, 0.06);
    this.mem = new Wander(this.rand, spec.memMean, 0.006, 0.03);
    this.temp = new Wander(this.rand, spec.temp, 0.4, 0.1);
  }

  next(): GpuReading {
    if (this.job > 0) this.job--;
    else if (this.rand() < 0.008) {
      this.job = 15 + Math.floor(this.rand() * 45);
      this.jobHeight = 45 + this.rand() * 50;
    }
    this.lift += ((this.job > 0 ? this.jobHeight : 0) - this.lift) * 0.35;
    const { memTotal } = this.spec;
    const memShare = clamp(this.mem.next() + (this.lift / 100) * 0.45, 0.05, 0.97);
    // Whole numbers, and memory in whole MiB, as nvidia-smi gives them.
    return {
      name: this.spec.name,
      usage: Math.round(clamp(this.usage.next() + this.lift, 0, 100)),
      memUsed: Math.round((memShare * memTotal) / MB) * MB,
      memTotal,
      temp: Math.round(this.temp.next() + this.lift * 0.3),
    };
  }
}

interface DemoContainer {
  spec: DemoContainerSpec;
  id: string;
  state: ContainerState;
  health: Health;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  restarts: number;
  cpu: Wander;
  mem: Wander;
  net: Wander;
}

export class DemoSource implements MachineSource {
  private readonly rand: () => number;
  private readonly cpu: Wander;
  private readonly mem: Wander;
  private readonly net: Wander;
  private readonly temp: Wander;
  private readonly gpu: DemoGpu | null;
  private readonly containers: DemoContainer[];
  private readonly bootTime: number;
  private coreBias: number[];
  private burst = 0;
  private burstHeight = 0;
  private lift = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private emit: (event: SourceEvent) => void = () => {};

  constructor(
    private readonly spec: DemoMachineSpec,
    private readonly interval: number,
    private readonly window: number,
  ) {
    this.rand = mulberry32(spec.seed);
    const now = Date.now();
    this.bootTime = now - spec.uptimeDays * 86_400_000;
    this.cpu = new Wander(this.rand, spec.cpuMean, 1.1, 0.03);
    this.mem = new Wander(this.rand, spec.memMean, 0.004, 0.02);
    this.net = new Wander(this.rand, spec.netMean, spec.netMean * 0.09, 0.04);
    this.temp = new Wander(this.rand, spec.temp, 0.5, 0.1);
    this.gpu = spec.gpu ? new DemoGpu(spec.gpu, spec.seed + 1000) : null;
    this.coreBias = Array.from({ length: spec.info.cores }, () => 0.4 + this.rand() * 1.2);
    this.containers = spec.containers.map((c, index) => ({
      spec: c,
      id: Array.from({ length: 64 }, () => Math.floor(this.rand() * 16).toString(16)).join(""),
      state: c.state ?? "running",
      health: c.health ?? null,
      exitCode: c.exitCode ?? null,
      startedAt: now - (0.2 + this.rand() * Math.min(spec.uptimeDays, 30)) * 86_400_000,
      finishedAt: c.state === "exited" ? now - 6.4 * 3_600_000 : null,
      restarts: index % 7 === 3 ? 2 : 0,
      cpu: new Wander(this.rand, c.cpu, Math.max(0.03, c.cpu * 0.09), 0.08),
      mem: new Wander(this.rand, c.mem, c.mem * 0.006, 0.03),
      net: new Wander(this.rand, c.net ?? 4000, (c.net ?? 4000) * 0.15, 0.1),
    }));
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    const now = Date.now();
    // Fill the whole history window up front so the charts open with something to show.
    const steps = Math.floor(this.window / this.interval);
    const containerEvery = Math.max(1, Math.round(4000 / this.interval));
    for (let i = steps; i > 0; i--) {
      const t = now - i * this.interval;
      this.tickSystem(t);
      if (i % containerEvery === 0 && i <= 150 * containerEvery) this.tickContainers();
    }
    emit({ type: "status", online: true, error: null });
    this.timers.push(
      setInterval(() => this.tickSystem(Date.now()), this.interval),
      setInterval(() => this.tickContainers(), Math.max(this.interval * 2, 4000)),
    );
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  private tickSystem(t: number): void {
    const { spec } = this;
    // Every so often something heavy kicks in for a little while.
    if (this.burst > 0) this.burst--;
    else if (this.rand() < 0.006) {
      this.burst = 12 + Math.floor(this.rand() * 30);
      this.burstHeight = 16 + this.rand() * 22;
    }
    // Ease in and out of the burst so it reads as a job starting and finishing.
    this.lift += ((this.burst > 0 ? this.burstHeight : 0) - this.lift) * 0.3;
    const lift = this.lift;
    const cpu = clamp(this.cpu.next() + lift, 0.5, 100);
    if (this.rand() < 0.05) {
      this.coreBias = this.coreBias.map((b) => clamp(b + (this.rand() - 0.5) * 0.5, 0.15, 2.2));
    }
    const biasSum = this.coreBias.reduce((a, b) => a + b, 0) / this.coreBias.length;
    const cores = this.coreBias.map((bias) =>
      clamp((cpu * bias) / biasSum + (this.rand() - 0.5) * 5, 0, 100),
    );
    const memUsed = clamp(this.mem.next(), 0.1, 0.95) * spec.memTotal;
    const rx = Math.max(800, this.net.next() + (lift / 30) * spec.netMean * 1.6);
    const load = (cpu / 100) * spec.info.cores;
    this.emit({
      type: "sys",
      info: { ...spec.info, bootTime: this.bootTime },
      sample: {
        t,
        cpu,
        cores,
        load: [round(load * 1.05, 2), round(load * 0.9, 2), round(load * 0.82, 2)],
        memUsed,
        memCache: spec.memTotal * 0.36,
        memTotal: spec.memTotal,
        swapUsed: spec.swapTotal * 0.04,
        swapTotal: spec.swapTotal,
        netRx: rx,
        netTx: Math.max(400, rx * (0.3 + this.rand() * 0.04)),
        diskRead: Math.max(0, (this.rand() - 0.6) * 18 * MB) + (lift / 30) * 40 * MB,
        diskWrite: Math.max(0, (this.rand() - 0.4) * 6 * MB),
        temp: round(this.temp.next() + lift * 0.25, 1),
        gpus: this.gpu ? [this.gpu.next()] : [],
      },
      fs: spec.fs,
    });
  }

  private tickContainers(): void {
    const containers = this.containers.map((c): ContainerInfo => {
      const live = c.state === "running";
      const busy = c.spec.cpu > 20 ? 1 + (this.lift / 30) * 1.4 : 1;
      const net = live && c.spec.net ? Math.max(0, c.net.next()) : null;
      return {
        id: c.id,
        name: c.spec.name,
        label: c.spec.label ?? c.spec.name,
        image: c.spec.image,
        state: c.state,
        health: live ? c.health : null,
        exitCode: c.exitCode,
        oomKilled: false,
        muted: false,
        startedAt: c.startedAt,
        finishedAt: c.finishedAt,
        createdAt: c.startedAt - 86_400_000,
        restarts: c.restarts,
        project: c.spec.project,
        group: null,
        ports: (c.spec.ports ?? []).map(([host, container]) => ({ host, container, proto: "tcp" })),
        url: c.spec.url ?? null,
        icon: null,
        self: false,
        cpu: live ? round(Math.max(0, c.cpu.next() * busy), 1) : c.state === "paused" ? 0 : null,
        mem: live || c.state === "paused" ? Math.max(4 * MB, c.mem.next()) : null,
        memLimit: null,
        netRx: net,
        netTx: net === null ? null : net * 0.4,
        cpuHistory: [],
        memHistory: [],
        netRxHistory: [],
        netTxHistory: [],
      };
    });
    this.emit({ type: "ctr", docker: { available: true, error: null }, containers });
  }

  private find(id: string): DemoContainer {
    const container = this.containers.find((c) => c.id === id);
    if (!container) throw new Error("No such container");
    return container;
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    const c = this.find(containerId);
    await Bun.sleep(action === "restart" ? 300 : 500 + this.rand() * 400);
    const now = Date.now();
    if (action === "stop") {
      c.state = "exited";
      c.exitCode = 0;
      c.finishedAt = now;
    } else if (action === "start" || action === "unpause") {
      if (action === "start") c.startedAt = now;
      c.state = "running";
      c.exitCode = null;
    } else if (action === "pause") {
      c.state = "paused";
    } else {
      c.state = "restarting";
      this.tickContainers();
      await Bun.sleep(1200);
      c.state = "running";
      c.exitCode = null;
      c.startedAt = Date.now();
      c.restarts++;
    }
    this.tickContainers();
  }

  async *logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    const c = this.find(containerId);
    const now = Date.now();
    const backlog: LogLine[] = [];
    for (let i = options.tail; i > 0; i--) backlog.push(this.logLine(c, now - i * 4200));
    yield backlog;
    if (!options.follow || c.state !== "running") return;
    while (!options.signal.aborted) {
      await Bun.sleep(700 + Math.random() * 2600);
      if (options.signal.aborted || c.state !== "running") return;
      yield [this.logLine(c, Date.now())];
    }
  }

  private logLine(c: DemoContainer, t: number): LogLine {
    const r = Math.random();
    const ms = (1 + Math.random() * 40).toFixed(1);
    const paths = [
      "/api/health",
      "/api/v1/status",
      "/",
      "/metrics",
      "/api/items?limit=50",
      "/static/app.js",
    ];
    const path = paths[Math.floor(Math.random() * paths.length)];
    if (r < 0.04) {
      return {
        t,
        stream: "stderr",
        text: `level=warn msg="slow upstream response" duration=${(1 + Math.random() * 3).toFixed(2)}s`,
      };
    }
    if (r < 0.62) {
      return {
        t,
        stream: "stdout",
        text: `level=info msg="request completed" method=GET path=${path} status=200 duration=${ms}ms`,
      };
    }
    if (r < 0.8) {
      return {
        t,
        stream: "stdout",
        text: `level=info msg="scheduled task finished" task=cleanup took=${ms}ms`,
      };
    }
    if (r < 0.93) {
      return {
        t,
        stream: "stdout",
        text: `level=debug msg="cache refreshed" entries=${Math.floor(Math.random() * 900)} service=${c.spec.name}`,
      };
    }
    return {
      t,
      stream: "stdout",
      text: `level=info msg="client connected" remote=100.92.14.${Math.floor(Math.random() * 250)}`,
    };
  }
}

interface DemoServiceSpec {
  name: string;
  kind: "http" | "tcp";
  url: string | null;
  target: string;
  group: string;
  ms: number;
  mode?: "down" | "flaky";
}

const DEMO_SERVICES: DemoServiceSpec[] = [
  {
    name: "Jellyfin",
    kind: "http",
    url: link("jellyfin"),
    target: "jellyfin.home.example",
    group: "Media",
    ms: 38,
  },
  {
    name: "Immich",
    kind: "http",
    url: link("photos"),
    target: "photos.home.example",
    group: "Media",
    ms: 52,
  },
  {
    name: "Home Assistant",
    kind: "http",
    url: link("home"),
    target: "home.home.example",
    group: "Home",
    ms: 24,
  },
  {
    name: "Paperless",
    kind: "http",
    url: link("paperless"),
    target: "paperless.home.example",
    group: "Home",
    ms: 71,
  },
  {
    name: "Vaultwarden",
    kind: "http",
    url: link("vault"),
    target: "vault.home.example/alive",
    group: "Home",
    ms: 12,
  },
  {
    name: "Forgejo",
    kind: "http",
    url: link("git"),
    target: "git.home.example",
    group: "Tools",
    ms: 44,
  },
  {
    name: "Grafana",
    kind: "http",
    url: link("grafana"),
    target: "grafana.home.example/api/health",
    group: "Tools",
    ms: 19,
    mode: "flaky",
  },
  {
    name: "Miniflux",
    kind: "http",
    url: link("rss"),
    target: "rss.home.example/healthcheck",
    group: "Tools",
    ms: 30,
    mode: "down",
  },
  { name: "AdGuard DNS", kind: "tcp", url: null, target: "10.0.0.2:53", group: "Network", ms: 2 },
  { name: "NAS shares", kind: "tcp", url: null, target: "nas:445", group: "Network", ms: 3 },
  {
    name: "Router",
    kind: "http",
    url: "https://router.home.example",
    target: "10.0.0.1",
    group: "Network",
    ms: 6,
  },
];

/** Stands in for the service monitor in demo mode, with the same surface. */
export class DemoServices {
  private states: ServiceState[];
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly rand = mulberry32(99);

  constructor(private readonly onChange: (state: ServiceState) => void) {
    const now = Date.now();
    this.states = DEMO_SERVICES.map((spec) => {
      const history: ServicePoint[] = [];
      for (let i = 60; i > 0; i--) {
        history.push(this.point(spec, now - i * 30_000, i));
      }
      const last = history[history.length - 1] as ServicePoint;
      const firstOfRun = [...history].reverse().findIndex((p) => p.ok !== last.ok);
      const since =
        history[history.length - (firstOfRun === -1 ? history.length : firstOfRun)]?.t ?? now;
      return {
        id: spec.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name: spec.name,
        kind: spec.kind,
        url: spec.url,
        target: spec.target,
        group: spec.group,
        icon: null,
        status: last.ok ? "up" : "down",
        latency: last.ms,
        message: last.ok ? null : "HTTP 502",
        since: spec.mode === "down" ? since : now - 9.2 * 86_400_000,
        history,
      };
    });
  }

  private point(spec: DemoServiceSpec, t: number, age: number): ServicePoint {
    let ok = true;
    if (spec.mode === "down") ok = age > 9;
    if (spec.mode === "flaky") ok = !(age === 41 || age === 40 || age === 22);
    const ms = ok ? Math.max(1, Math.round(spec.ms * (0.75 + this.rand() * 0.7))) : null;
    return { t, ok, ms };
  }

  start(): void {
    let index = 0;
    this.timer = setInterval(() => {
      const i = index++ % this.states.length;
      const state = this.states[i] as ServiceState;
      const spec = DEMO_SERVICES[i] as DemoServiceSpec;
      const point = this.point(spec, Date.now(), spec.mode === "down" ? 0 : 100);
      const next: ServiceState = {
        ...state,
        latency: point.ms,
        history: [...state.history.slice(-59), point],
      };
      this.states[i] = next;
      this.onChange(next);
    }, 2700);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  snapshot(): ServiceState[] {
    return this.states;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
