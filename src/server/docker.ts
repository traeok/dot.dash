import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContainerAction, LogLine } from "../shared/types";

/**
 * A small client for the parts of the Docker Engine API the dashboard uses.
 * Talks to a unix socket or a tcp:// address, so a socket proxy works too.
 */

export interface DockerListEntry {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Created: number;
  Labels: Record<string, string> | null;
  Ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[] | null;
}

export interface DockerInspect {
  Id: string;
  RestartCount?: number;
  Config?: { Tty?: boolean };
  State?: {
    StartedAt?: string;
    FinishedAt?: string;
    ExitCode?: number;
    OOMKilled?: boolean;
    Health?: { Status?: string };
  };
}

export interface DockerStats {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: Record<string, number>;
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

export class DockerError extends Error {
  override name = "DockerError";
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d) /;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escape codes is the point
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\r/g;

/** Splits "2026-01-02T03:04:05.123456789Z message" into a time and the text. */
export function parseLogLine(raw: string, stream: LogLine["stream"]): LogLine {
  const match = TIMESTAMP.exec(raw);
  if (!match) return { t: null, stream, text: raw.replace(ANSI, "") };
  const millis = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const t = Date.parse(`${match[1]}.${millis}${match[3]}`);
  return {
    t: Number.isNaN(t) ? null : t,
    stream,
    text: raw.slice(match[0].length).replace(ANSI, ""),
  };
}

/**
 * Turns Docker's multiplexed log stream into lines. Each frame is an 8-byte
 * header (stream id, three zero bytes, big-endian length) and a payload;
 * containers with a TTY skip the framing and send raw bytes.
 */
export class LogDemuxer {
  private pending = new Uint8Array(0);
  private partial: Record<LogLine["stream"], string> = { stdout: "", stderr: "" };
  private decoders = {
    stdout: new TextDecoder("utf-8", { fatal: false }),
    stderr: new TextDecoder("utf-8", { fatal: false }),
  };

  constructor(private readonly tty: boolean) {}

  push(chunk: Uint8Array): LogLine[] {
    const lines: LogLine[] = [];
    if (this.tty) {
      this.text("stdout", chunk, lines);
      return lines;
    }
    const data = new Uint8Array(this.pending.length + chunk.length);
    data.set(this.pending);
    data.set(chunk, this.pending.length);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let offset = 0;
    while (data.length - offset >= 8) {
      const size = view.getUint32(offset + 4);
      if (data.length - offset - 8 < size) break;
      const stream = data[offset] === 2 ? "stderr" : "stdout";
      this.text(stream, data.subarray(offset + 8, offset + 8 + size), lines);
      offset += 8 + size;
    }
    this.pending = data.slice(offset);
    return lines;
  }

  /** Whatever was left without a trailing newline when the stream ended. */
  flush(): LogLine[] {
    const lines: LogLine[] = [];
    for (const stream of ["stdout", "stderr"] as const) {
      if (this.partial[stream]) lines.push(parseLogLine(this.partial[stream], stream));
      this.partial[stream] = "";
    }
    return lines;
  }

  private text(stream: LogLine["stream"], bytes: Uint8Array, out: LogLine[]): void {
    const text = this.partial[stream] + this.decoders[stream].decode(bytes, { stream: true });
    const parts = text.split("\n");
    this.partial[stream] = parts.pop() ?? "";
    for (const part of parts) out.push(parseLogLine(part, stream));
  }
}

interface Endpoint {
  base: string;
  unix?: string;
}

function parseHost(host: string): Endpoint {
  if (host.startsWith("unix://")) {
    return { base: "http://docker", unix: host.slice("unix://".length) };
  }
  if (host.startsWith("/")) return { base: "http://docker", unix: host };
  if (host.startsWith("tcp://")) return { base: `http://${host.slice("tcp://".length)}` };
  if (/^https?:\/\//.test(host)) return { base: host.replace(/\/+$/, "") };
  throw new DockerError(`Unsupported DOCKER_HOST "${host}"`);
}

const DEFAULT_SOCKET = "/var/run/docker.sock";
/** Docker Desktop, OrbStack and Colima keep their sockets in the home folder. */
const MAC_SOCKETS = [
  ".docker/run/docker.sock",
  ".orbstack/run/docker.sock",
  ".colima/default/docker.sock",
];

/**
 * The socket to use when DOCKER_HOST is unset. On a Mac the engine may start
 * after dot.dash does, so this is asked again for every request.
 */
export function findDockerSocket(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "darwin" || exists(DEFAULT_SOCKET)) return DEFAULT_SOCKET;
  return MAC_SOCKETS.map((path) => join(home, path)).find(exists) ?? DEFAULT_SOCKET;
}

export class DockerClient {
  private readonly endpoint: () => Endpoint;

  /** Takes an address, or a function that is asked for one before every request. */
  constructor(host: string | (() => string)) {
    if (typeof host === "function") {
      this.endpoint = () => parseHost(host());
    } else {
      const fixed = parseHost(host);
      this.endpoint = () => fixed;
    }
  }

  private async request(
    path: string,
    init: { method?: string; timeout?: number; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const signals = [init.signal, init.timeout ? AbortSignal.timeout(init.timeout) : undefined];
    const signal = AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
    const { base, unix } = this.endpoint();
    let response: Response;
    try {
      response = await fetch(base + path, {
        method: init.method ?? "GET",
        signal,
        ...(unix ? { unix } : {}),
      });
    } catch (error) {
      throw new DockerError(describeFailure(error, unix));
    }
    if (response.status >= 400) {
      let message = response.statusText;
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // Not JSON; the status text will do.
      }
      throw new DockerError(message, response.status);
    }
    return response;
  }

  private async json<T>(path: string, timeout = 8000): Promise<T> {
    return (await (await this.request(path, { timeout })).json()) as T;
  }

  async version(): Promise<string> {
    return (await this.json<{ Version?: string }>("/version")).Version ?? "unknown";
  }

  list(): Promise<DockerListEntry[]> {
    return this.json<DockerListEntry[]>("/containers/json?all=true");
  }

  async inspect(id: string): Promise<DockerInspect> {
    return this.json<DockerInspect>(`/containers/${checkId(id)}/json`);
  }

  /** A single reading; CPU percent needs two of these, so the caller keeps the previous one. */
  async stats(id: string): Promise<DockerStats> {
    return this.json<DockerStats>(`/containers/${checkId(id)}/stats?stream=false&one-shot=true`);
  }

  async action(id: string, action: ContainerAction): Promise<void> {
    const query = action === "stop" || action === "restart" ? "?t=10" : "";
    // 304 means it was already in that state, which is as good as done.
    const response = await this.request(`/containers/${checkId(id)}/${action}${query}`, {
      method: "POST",
      timeout: 30_000,
    });
    await response.body?.cancel();
  }

  async *logs(
    id: string,
    options: { tail: number; follow: boolean; signal?: AbortSignal },
  ): AsyncGenerator<LogLine[]> {
    const tty = (await this.inspect(id)).Config?.Tty === true;
    const query = new URLSearchParams({
      stdout: "true",
      stderr: "true",
      timestamps: "true",
      tail: String(options.tail),
      follow: String(options.follow),
    });
    const response = await this.request(`/containers/${checkId(id)}/logs?${query}`, {
      signal: options.signal,
    });
    if (!response.body) return;
    const demux = new LogDemuxer(tty);
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = demux.push(value);
        if (lines.length > 0) yield lines;
      }
      const rest = demux.flush();
      if (rest.length > 0) yield rest;
    } catch (error) {
      if (!options.signal?.aborted)
        throw new DockerError(describeFailure(error, this.endpoint().unix));
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}

function checkId(id: string): string {
  if (!SAFE_ID.test(id)) throw new DockerError("Invalid container id", 400);
  return id;
}

function describeFailure(error: unknown, socket: string | undefined): string {
  const code = (error as { code?: string } | null)?.code ?? "";
  const text = error instanceof Error ? error.message : String(error);
  if (code === "EACCES" || /permission denied|EACCES/i.test(text)) {
    return `Permission denied on ${socket ?? "the Docker API"}`;
  }
  if (code === "ENOENT" || /ENOENT|no such file/i.test(text)) {
    return `No Docker socket at ${socket ?? "the configured address"}`;
  }
  if (code === "ECONNREFUSED" || /ECONNREFUSED|refused/i.test(text)) {
    return "Docker is not accepting connections";
  }
  if (/timed? ?out|TimeoutError/i.test(text) || (error as Error | null)?.name === "TimeoutError") {
    return "Docker did not answer in time";
  }
  return text || "Could not reach Docker";
}
