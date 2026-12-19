import type {
  ContainerAction,
  ContainerInfo,
  DockerStatus,
  FsUsage,
  LogLine,
  MachineInfo,
  SystemSample,
} from "../shared/types";
import { readAgentState } from "./agent-state";
import type { Config, Env, MachineConfig } from "./config";
import { ContainerCollector, detectSelfId } from "./containers";
import { DockerClient, DockerError, findDockerSocket } from "./docker";
import { LinuxSystemReader, type VitalsReader } from "./system";
import { DarwinSystemReader } from "./system-darwin";
import { errorMessage, every, log } from "./util";

/** While Docker is not answering it is asked this often: what the alert engine is told must never be more than a few seconds old. */
const DOCKER_RETRY_MS = 5_000;

export type SourceEvent =
  | { type: "sys"; info: MachineInfo | null; sample: SystemSample; fs: FsUsage[] }
  | { type: "ctr"; docker: DockerStatus; containers: ContainerInfo[] }
  | { type: "status"; online: boolean; error: string | null };

export interface LogOptions {
  tail: number;
  follow: boolean;
  signal: AbortSignal;
}

/** Something that reports one machine's vitals and containers, and can act on them. */
export interface MachineSource {
  start(emit: (event: SourceEvent) => void): void;
  stop(): void;
  action(containerId: string, action: ContainerAction): Promise<void>;
  logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]>;
}

/** What one dot.dash hands another over `/api/agent/state`. */
export interface AgentState {
  info: MachineInfo | null;
  sample: SystemSample | null;
  fs: FsUsage[];
  docker: DockerStatus;
  containers: ContainerInfo[];
}

function createSystemReader(root: string, mounts?: string[]): VitalsReader {
  return process.platform === "darwin"
    ? new DarwinSystemReader(mounts)
    : new LinuxSystemReader(root, mounts);
}

/** The machine this process runs on: the OS for vitals, the Docker socket for containers. */
export class LocalSource implements MachineSource {
  private readonly system: VitalsReader;
  private readonly docker: DockerClient;
  private collector: ContainerCollector | null = null;
  private stops: (() => void)[] = [];
  private emit: (event: SourceEvent) => void = () => {};
  private info: MachineInfo | null = null;
  private fs: FsUsage[] = [];
  private fsAt = 0;
  private dockerVersion: string | null = null;
  private dockerDownSince = 0;
  /** Asks a Docker that is not answering again, whatever the container loop's interval. */
  private dockerRetry: ReturnType<typeof setTimeout> | undefined;
  private pollingContainers = false;
  private stopped = false;

  constructor(
    machine: MachineConfig,
    private readonly config: Config,
    env: Env,
  ) {
    this.system = createSystemReader(env.hostRoot, machine.mounts);
    this.docker = new DockerClient(env.dockerHost ?? findDockerSocket);
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    const interval = this.config.sample.interval;

    void (async () => {
      const selfId = await detectSelfId();
      if (this.stopped) return;
      this.collector = new ContainerCollector(this.docker, this.config.containers, selfId);
      await this.system.sample().catch(() => {});
      // Stopped while starting: timers set now would never be cleared.
      if (this.stopped) return;
      this.stops.push(
        every(interval, () => this.sampleSystem(), false),
        every(Math.max(interval * 2, 4000), () => this.pollContainers()),
        every(600_000, () => this.refreshInfo()),
      );
    })();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.dockerRetry);
    for (const stop of this.stops) stop();
    this.stops = [];
    this.system.stop();
  }

  private async refreshInfo(): Promise<void> {
    this.info = { ...(await this.system.info()), docker: this.dockerVersion };
  }

  private async sampleSystem(): Promise<void> {
    const sample = await this.system.sample();
    if (this.stopped) return;
    if (sample.t - this.fsAt > 30_000) {
      this.fs = await this.system.filesystems();
      this.fsAt = sample.t;
    }
    if (!this.info) await this.refreshInfo();
    if (this.stopped) return;
    this.emit({ type: "sys", info: this.info, sample, fs: this.fs });
    this.emit({ type: "status", online: true, error: null });
  }

  /** @param retry asked by the retry timer, which keeps its own time */
  private async pollContainers(retry = false): Promise<void> {
    if (!this.collector || this.pollingContainers || this.stopped) return;
    // While Docker is unreachable, the retry timer asks it again; the loop does not ask sooner.
    // Less than none has passed when the clock was set back: that counts as expired.
    const downFor = Date.now() - this.dockerDownSince;
    if (!retry && this.dockerDownSince && downFor >= 0 && downFor < DOCKER_RETRY_MS) return;
    this.pollingContainers = true;
    try {
      const containers = await this.collector.poll();
      if (this.stopped) return;
      if (this.dockerVersion === null) {
        this.dockerVersion = await this.docker.version().catch(() => null);
        if (this.info) this.info = { ...this.info, docker: this.dockerVersion };
      }
      if (this.stopped) return;
      this.dockerDownSince = 0;
      clearTimeout(this.dockerRetry);
      this.emit({ type: "ctr", docker: { available: true, error: null }, containers });
    } catch (error) {
      if (this.stopped) return;
      if (!this.dockerDownSince) log("warn", "Docker unavailable:", error);
      this.dockerDownSince = Date.now();
      this.dockerVersion = null;
      clearTimeout(this.dockerRetry);
      this.dockerRetry = setTimeout(() => void this.pollContainers(true), DOCKER_RETRY_MS);
      const message = error instanceof DockerError ? error.message : errorMessage(error);
      this.emit({ type: "ctr", docker: { available: false, error: message }, containers: [] });
    } finally {
      this.pollingContainers = false;
    }
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    await this.docker.action(containerId, action);
    this.dockerDownSince = 0;
    void this.pollContainers();
  }

  logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    return this.docker.logs(containerId, options);
  }
}

/** A machine read through another dot.dash's agent endpoints. */
export class RemoteSource implements MachineSource {
  private readonly base: string;
  private stopLoop: (() => void) | null = null;
  private emit: (event: SourceEvent) => void = () => {};
  private lastSampleAt = 0;
  private wasOnline: boolean | null = null;
  /** What was wrong with the last answer, when that is why the machine counts as unreachable. */
  private unreadable: string | null = null;
  /** Ids of the containers whose link was dropped from the last answer, and the log has said so. */
  private unlinked = new Set<string>();
  /** Aborted by stop(), which also hangs up on a poll still in flight. */
  private readonly stopping = new AbortController();

  constructor(
    private readonly machine: MachineConfig,
    private readonly interval: number,
  ) {
    this.base = (machine.url ?? "").replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    return this.machine.token ? { authorization: `Bearer ${this.machine.token}` } : {};
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    this.stopLoop = every(this.interval, () => this.poll());
  }

  stop(): void {
    this.stopLoop?.();
    this.stopping.abort();
  }

  private get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
      const response = await fetch(`${this.base}/api/agent/state`, {
        headers: this.headers(),
        signal: AbortSignal.any([
          this.stopping.signal,
          AbortSignal.timeout(Math.max(this.interval * 2, 5000)),
        ]),
      });
      if (this.stopped) return;
      if (!response.ok) throw new Error(await failureText(response));
      const answer = readAgentState(await response.text());
      if (this.stopped) return;
      // Nothing of an answer that does not fit is used: the machine might as well not have answered.
      if (!answer.ok) {
        throw new UnreadableAnswer(
          `${this.name} sent an answer dot.dash could not read (${answer.problem})`,
        );
      }
      const { state } = answer;
      this.warnOfLinks(answer.unlinked);
      if (this.wasOnline !== true) {
        this.wasOnline = true;
        this.emit({ type: "status", online: true, error: null });
      }
      if (state.sample && state.sample.t !== this.lastSampleAt) {
        this.lastSampleAt = state.sample.t;
        // Restamp with our own clock so every machine shares one time axis.
        const sample = { ...state.sample, t: Date.now() };
        this.emit({ type: "sys", info: state.info, sample, fs: state.fs });
      }
      this.emit({ type: "ctr", docker: state.docker, containers: state.containers });
    } catch (error) {
      // Stopped while the request was out: whatever came of it is not to be reported.
      if (this.stopped) return;
      // Said once per outage, and once more whenever an unreadable answer is wrong in a new way.
      const unreadable = error instanceof UnreadableAnswer ? error.message : null;
      if (this.wasOnline !== false || (unreadable !== null && unreadable !== this.unreadable)) {
        log("warn", `Machine ${this.machine.id} unreachable:`, error);
      }
      this.unreadable = unreadable;
      this.wasOnline = false;
      this.emit({ type: "status", online: false, error: describeRemoteFailure(error) });
    }
  }

  /** The machine as the config names it. */
  private get name(): string {
    return this.machine.name ?? this.machine.id;
  }

  /**
   * Says once per container that its link was dropped. A container that is gone, or whose
   * link is fine again, is forgotten, as the local collector forgets one that is removed.
   */
  private warnOfLinks(unlinked: ContainerInfo[]): void {
    for (const container of unlinked) {
      if (this.unlinked.has(container.id)) continue;
      // The name is the other machine's to choose: quoted, so it cannot break out of its line.
      const name = JSON.stringify(container.name.slice(0, 100));
      log(
        "warn",
        `Ignoring the link ${this.name} sent for ${name}: a link cannot be a javascript:, data: or vbscript: address`,
      );
    }
    this.unlinked = new Set(unlinked.map((container) => container.id));
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    const response = await fetch(
      `${this.base}/api/agent/containers/${encodeURIComponent(containerId)}/${action}`,
      { method: "POST", headers: this.headers(), signal: AbortSignal.timeout(40_000) },
    );
    if (!response.ok) throw new Error(await failureText(response));
    void this.poll();
  }

  async *logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    const query = new URLSearchParams({
      tail: String(options.tail),
      follow: String(options.follow),
    });
    const response = await fetch(
      `${this.base}/api/agent/containers/${encodeURIComponent(containerId)}/logs?${query}`,
      { headers: this.headers(), signal: options.signal },
    );
    if (!response.ok || !response.body) throw new Error(await failureText(response));
    // The agent streams newline-delimited JSON, one batch of lines per row.
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        const rows = buffer.split("\n");
        buffer = rows.pop() ?? "";
        for (const row of rows) if (row.trim()) yield JSON.parse(row) as LogLine[];
      }
    } catch (error) {
      if (!options.signal.aborted) throw error;
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}

/** The agent answered, but not with a state this dot.dash can use. */
class UnreadableAnswer extends Error {
  override name = "UnreadableAnswer";
}

async function failureText(response: Response): Promise<string> {
  if (response.status === 401 || response.status === 403) return "The agent rejected the token";
  if (response.status === 404) return "No dot.dash agent at that address";
  try {
    const body = (await response.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {
    // Fall through to the status code.
  }
  return `The agent answered ${response.status}`;
}

function describeRemoteFailure(error: unknown): string {
  const name = (error as Error | null)?.name ?? "";
  const code = (error as { code?: string } | null)?.code ?? "";
  if (name === "TimeoutError") return "Not answering";
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "Connection refused";
  if (code === "ENOTFOUND") return "Host not found";
  const text = errorMessage(error);
  return /unable to connect|fetch failed/i.test(text) ? "Unreachable" : text;
}
