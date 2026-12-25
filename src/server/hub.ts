import { busiestGpu } from "../shared/gpu";
import type {
  ContainerAction,
  ContainerInfo,
  DashState,
  LogLine,
  MachineState,
  SeriesHistory,
  ServiceState,
  StreamEvent,
} from "../shared/types";
import type { AlertSink } from "./alerts";
import type { Config, Env } from "./config";
import { DEMO_MACHINES, DemoServices, DemoSource } from "./demo";
import { ServiceMonitor } from "./services";
import {
  type AgentState,
  LocalSource,
  type LogOptions,
  type MachineSource,
  RemoteSource,
  type SourceEvent,
} from "./sources";
import { pushCapped } from "./util";
import { VERSION } from "./version";

const CONTAINER_HISTORY = 150;

interface Machine {
  state: MachineState;
  source: MachineSource;
  /** Recent CPU, memory and network per container id, for the sparklines and the detail view. */
  usage: Map<string, { cpu: number[]; mem: number[]; netRx: number[]; netTx: number[] }>;
}

export interface Viewer {
  user: string | null;
  canAct: boolean;
}

function emptyHistory(): SeriesHistory {
  return { t: [], cpu: [], mem: [], netRx: [], netTx: [], diskRead: [], diskWrite: [], gpu: [] };
}

/**
 * Holds the state of the whole dashboard: it starts a source per machine,
 * keeps their history, and fans every change out to connected browsers.
 */
export class Hub {
  private machines = new Map<string, Machine>();
  private services: { start(): void; stop(): void; snapshot(): ServiceState[] };
  private listeners = new Set<(event: StreamEvent) => void>();
  private closers = new Set<() => void>();
  private readonly historyCap: number;
  private localId: string | null = null;
  private stopped = false;

  constructor(
    readonly config: Config,
    private readonly env: Env,
    private readonly alerts: AlertSink | null = null,
  ) {
    const { interval, history } = config.sample;
    this.historyCap = Math.ceil(history / interval);
    const onService = (service: ServiceState) => {
      if (this.stopped) return;
      this.broadcast({ type: "svc", service });
      this.alerts?.service(service);
    };

    if (env.demo) {
      for (const spec of DEMO_MACHINES) {
        this.add(spec.id, spec.info.hostname, null, false, new DemoSource(spec, interval, history));
      }
      this.localId = DEMO_MACHINES[0]?.id ?? null;
      this.services = new DemoServices(onService);
      return;
    }

    for (const machine of config.machines) {
      const remote = Boolean(machine.url);
      const source = remote
        ? new RemoteSource(machine, interval)
        : new LocalSource(machine, config, env);
      const host = machine.host ?? (machine.url ? new URL(machine.url).hostname : null);
      this.add(machine.id, machine.name ?? machine.id, host, remote, source);
      if (!remote) this.localId = machine.id;
    }
    this.services = new ServiceMonitor(config.services, onService);
  }

  private add(
    id: string,
    name: string,
    host: string | null,
    remote: boolean,
    source: MachineSource,
  ) {
    this.machines.set(id, {
      source,
      usage: new Map(),
      state: {
        id,
        name,
        host,
        remote,
        online: false,
        error: null,
        info: null,
        sample: null,
        fs: [],
        history: emptyHistory(),
        docker: { available: false, error: null },
        containers: [],
      },
    });
  }

  start(): void {
    for (const [id, machine] of this.machines) {
      machine.source.start((event) => this.ingest(id, machine, event));
    }
    this.services.start();
  }

  stop(): void {
    // The alert engine outlives this hub. A late report from here would reach it
    // after the hub that took over, which only passes on changes and so never corrects it.
    this.stopped = true;
    for (const machine of this.machines.values()) machine.source.stop();
    this.services.stop();
    this.listeners.clear();
    // Hang up on every open stream; browsers reconnect and land on whatever replaced this hub.
    for (const close of this.closers) close();
    this.closers.clear();
  }

  /** Registers something to run when the hub shuts down. Returns a function that unregisters it. */
  onClose(close: () => void): () => void {
    this.closers.add(close);
    return () => this.closers.delete(close);
  }

  private ingest(id: string, machine: Machine, event: SourceEvent): void {
    if (this.stopped) return;
    const { state } = machine;
    if (event.type === "status") {
      if (state.online === event.online && state.error === event.error) return;
      state.online = event.online;
      state.error = event.error;
      this.broadcast({ type: "status", id, online: event.online, error: event.error });
      this.alerts?.machineStatus(id, event.online, event.error);
      return;
    }

    if (event.type === "sys") {
      const { sample } = event;
      state.info = event.info ?? state.info;
      // A machine named only by its id takes its hostname once that is known.
      if (state.name === id && event.info?.hostname) state.name = event.info.hostname;
      state.sample = sample;
      state.fs = event.fs;
      const h = state.history;
      const cap = this.historyCap;
      pushCapped(h.t, sample.t, cap);
      pushCapped(h.cpu, round(sample.cpu), cap);
      pushCapped(
        h.mem,
        sample.memTotal > 0 ? round((sample.memUsed / sample.memTotal) * 100) : 0,
        cap,
      );
      pushCapped(h.netRx, Math.round(sample.netRx), cap);
      pushCapped(h.netTx, Math.round(sample.netTx), cap);
      pushCapped(h.diskRead, Math.round(sample.diskRead), cap);
      pushCapped(h.diskWrite, Math.round(sample.diskWrite), cap);
      pushCapped(h.gpu, round(busiestGpu(sample.gpus)?.usage ?? 0), cap);
      this.broadcast({ type: "sys", id, info: state.info, sample, fs: state.fs });
      return;
    }

    const alive = new Set<string>();
    for (const container of event.containers) {
      alive.add(container.id);
      let usage = machine.usage.get(container.id);
      if (!usage) {
        usage = { cpu: [], mem: [], netRx: [], netTx: [] };
        machine.usage.set(container.id, usage);
      }
      if (container.cpu !== null) pushCapped(usage.cpu, round(container.cpu), CONTAINER_HISTORY);
      if (container.mem !== null) pushCapped(usage.mem, container.mem, CONTAINER_HISTORY);
      // Both or neither, so a reading sits at the same index in the two.
      if (container.netRx !== null && container.netTx !== null) {
        pushCapped(usage.netRx, Math.round(container.netRx), CONTAINER_HISTORY);
        pushCapped(usage.netTx, Math.round(container.netTx), CONTAINER_HISTORY);
      }
    }
    for (const known of machine.usage.keys()) if (!alive.has(known)) machine.usage.delete(known);
    state.docker = event.docker;
    state.containers = event.containers;
    // Browsers keep their own copy of the sparkline history and append to it.
    this.broadcast({ type: "ctr", id, docker: event.docker, containers: event.containers });
    this.alerts?.containers(id, event.docker, event.containers);
  }

  private withHistory(machine: Machine): ContainerInfo[] {
    return machine.state.containers.map((container) => {
      const usage = machine.usage.get(container.id);
      return {
        ...container,
        cpuHistory: usage?.cpu ?? [],
        memHistory: usage?.mem ?? [],
        netRxHistory: usage?.netRx ?? [],
        netTxHistory: usage?.netTx ?? [],
      };
    });
  }

  snapshot(viewer: Viewer): DashState {
    return {
      title: this.config.title,
      version: VERSION,
      demo: this.env.demo,
      interval: this.config.sample.interval,
      window: this.config.sample.history,
      user: viewer.user,
      canAct: viewer.canAct,
      portLinks: this.config.containers.portLinks,
      layout: this.config.layout,
      machines: [...this.machines.values()].map((machine) => ({
        ...machine.state,
        containers: this.withHistory(machine),
      })),
      services: this.services.snapshot(),
    };
  }

  /** This machine alone, for another dot.dash to read. Null when there is no local machine. */
  agentState(): AgentState | null {
    const machine = this.localId ? this.machines.get(this.localId) : undefined;
    if (!machine) return null;
    const { info, sample, fs, docker, containers } = machine.state;
    return { info, sample, fs, docker, containers };
  }

  get localMachineId(): string | null {
    return this.localId;
  }

  subscribe(listener: (event: StreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(event: StreamEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private machine(id: string): Machine {
    const machine = this.machines.get(id);
    if (!machine) throw new NotFoundError(`No machine "${id}"`);
    return machine;
  }

  /** Resolves a container on a machine and refuses the actions that would take the dashboard down. */
  async action(machineId: string, containerId: string, action: ContainerAction): Promise<void> {
    const machine = this.machine(machineId);
    const container = machine.state.containers.find((c) => c.id === containerId);
    if (!container) throw new NotFoundError("No such container");
    if (container.self && action !== "restart") {
      throw new ForbiddenError("That is the container running this dashboard");
    }
    await machine.source.action(containerId, action);
  }

  logs(machineId: string, containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    const machine = this.machine(machineId);
    if (!machine.state.containers.some((c) => c.id === containerId)) {
      throw new NotFoundError("No such container");
    }
    return machine.source.logs(containerId, options);
  }
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}

export class ForbiddenError extends Error {
  override name = "ForbiddenError";
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
