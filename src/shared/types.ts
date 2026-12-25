/**
 * The wire contract between the server and the browser. Everything the
 * dashboard draws arrives in one of these shapes.
 */

export type ContainerState =
  | "running"
  | "exited"
  | "paused"
  | "restarting"
  | "created"
  | "dead"
  | "removing";

export type Health = "healthy" | "unhealthy" | "starting" | null;

export const CONTAINER_ACTIONS = ["start", "stop", "restart", "pause", "unpause"] as const;
export type ContainerAction = (typeof CONTAINER_ACTIONS)[number];

export interface PortMapping {
  host: number;
  container: number;
  proto: "tcp" | "udp";
}

export interface ContainerInfo {
  id: string;
  /** The Docker name, without the leading slash. */
  name: string;
  /** What the dashboard calls it: a `dotdash.name` label, a config override, or the name. */
  label: string;
  image: string;
  state: ContainerState;
  health: Health;
  exitCode: number | null;
  /** The kernel killed it for running out of memory. */
  oomKilled: boolean;
  /** Left out of alerts, by a `dotdash.alerts: "false"` label or a config override. */
  muted: boolean;
  /** Epoch milliseconds. */
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  restarts: number;
  /** Compose project, when the container belongs to one. */
  project: string | null;
  group: string | null;
  ports: PortMapping[];
  url: string | null;
  icon: string | null;
  /** True for the container dot.dash itself runs in. */
  self: boolean;
  /** Percent of one core, as `docker stats` reports it: 250 means two and a half cores. */
  cpu: number | null;
  /** Bytes, excluding reclaimable page cache. */
  mem: number | null;
  memLimit: number | null;
  /** Bytes per second. */
  netRx: number | null;
  netTx: number | null;
  cpuHistory: number[];
  memHistory: number[];
  /** Bytes per second, a reading at the same index in both. */
  netRxHistory: number[];
  netTxHistory: number[];
}

export interface MachineInfo {
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cores: number;
  /** Epoch milliseconds. */
  bootTime: number;
  docker: string | null;
}

export interface FsUsage {
  mount: string;
  device: string;
  type: string;
  total: number;
  used: number;
  avail: number;
}

/** One GPU's reading. */
export interface GpuReading {
  /** What the system calls it, when it says: a model name, or only the maker. */
  name: string | null;
  /** 0 to 100. */
  usage: number;
  /** Bytes. */
  memUsed: number | null;
  memTotal: number | null;
  /** Degrees Celsius. */
  temp: number | null;
}

export interface SystemSample {
  t: number;
  /** 0 to 100 across every core. */
  cpu: number;
  cores: number[];
  load: [number, number, number];
  memUsed: number;
  memCache: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  /** Bytes per second. */
  netRx: number;
  netTx: number;
  diskRead: number;
  diskWrite: number;
  /** Degrees Celsius. */
  temp: number | null;
  /** Every GPU that could be read; empty when there is none. */
  gpus: GpuReading[];
}

/** Column-oriented history, one entry per sample, oldest first. */
export interface SeriesHistory {
  t: number[];
  cpu: number[];
  mem: number[];
  netRx: number[];
  netTx: number[];
  diskRead: number[];
  diskWrite: number[];
  /** The busiest GPU's usage, 0 for a sample without one. */
  gpu: number[];
}

export interface DockerStatus {
  available: boolean;
  error: string | null;
}

export interface MachineState {
  id: string;
  name: string;
  /** Hostname used to link published ports. Null means "whatever the browser used". */
  host: string | null;
  remote: boolean;
  online: boolean;
  error: string | null;
  info: MachineInfo | null;
  sample: SystemSample | null;
  fs: FsUsage[];
  history: SeriesHistory;
  docker: DockerStatus;
  containers: ContainerInfo[];
}

export type ServiceStatus = "up" | "down" | "pending";

export interface ServicePoint {
  t: number;
  ok: boolean;
  /** Milliseconds; null when the check failed. */
  ms: number | null;
}

export interface ServiceState {
  id: string;
  name: string;
  kind: "http" | "tcp";
  /** Where a click goes. */
  url: string | null;
  /** What the check talks to, shortened for display. */
  target: string;
  group: string | null;
  icon: string | null;
  status: ServiceStatus;
  latency: number | null;
  /** Why the last check failed. */
  message: string | null;
  /** Epoch milliseconds of the last change of status. */
  since: number | null;
  history: ServicePoint[];
}

export type TileType =
  | "cpu"
  | "gpu"
  | "memory"
  | "network"
  | "storage"
  | "host"
  | "containers"
  | "services"
  | "busiest";

export interface TileSpec {
  type: TileType;
  /** 1-based grid placement on the 12 by 8 desktop grid. */
  col?: number;
  row?: number;
  w: number;
  h: number;
}

export interface DashState {
  title: string;
  version: string;
  demo: boolean;
  /** Milliseconds between vitals samples. */
  interval: number;
  /** Milliseconds of history the server keeps. */
  window: number;
  /** The Tailscale login of the viewer, when `tailscale serve` supplies one. */
  user: string | null;
  /** Whether this viewer may start, stop and restart containers. */
  canAct: boolean;
  portLinks: boolean;
  layout: TileSpec[] | null;
  machines: MachineState[];
  services: ServiceState[];
}

/** Server-sent events on `/api/stream`. */
export type StreamEvent =
  | { type: "init"; state: DashState }
  | {
      type: "sys";
      id: string;
      info: MachineInfo | null;
      sample: SystemSample;
      fs: FsUsage[];
    }
  | { type: "ctr"; id: string; docker: DockerStatus; containers: ContainerInfo[] }
  | { type: "status"; id: string; online: boolean; error: string | null }
  | { type: "svc"; service: ServiceState };

export interface LogLine {
  /** Epoch milliseconds, when Docker supplied a timestamp. */
  t: number | null;
  stream: "stdout" | "stderr";
  text: string;
}

export interface ApiError {
  error: string;
}
