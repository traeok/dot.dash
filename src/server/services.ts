import { connect } from "node:net";
import type { ServicePoint, ServiceState } from "../shared/types";
import type { ServiceConfig } from "./config";
import { errorMessage, pushCapped } from "./util";

const HISTORY = 60;

/** Parses 200, "200-299" or "200,204,301-302" into a predicate. */
export function statusMatcher(expect: string | number | undefined): (status: number) => boolean {
  if (expect === undefined) return (status) => status < 400;
  const ranges = String(expect)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [from, to] = part.split("-").map((n) => Number(n.trim()));
      return { from: from ?? 0, to: to ?? from ?? 0 };
    });
  return (status) => ranges.some((range) => status >= range.from && status <= range.to);
}

export interface CheckResult {
  ok: boolean;
  ms: number | null;
  message: string | null;
}

export async function checkHttp(service: ServiceConfig): Promise<CheckResult> {
  const target = service.check ?? service.url;
  if (!target) return { ok: false, ms: null, message: "Nothing to check" };
  const started = performance.now();
  try {
    const response = await fetch(target, {
      method: service.method,
      redirect: "follow",
      signal: AbortSignal.timeout(service.timeout),
      headers: { "user-agent": "dot.dash", accept: "*/*" },
      ...(service.insecure ? { tls: { rejectUnauthorized: false } } : {}),
    });
    const ms = Math.round(performance.now() - started);
    await response.body?.cancel();
    if (statusMatcher(service.expect)(response.status)) return { ok: true, ms, message: null };
    return { ok: false, ms: null, message: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, ms: null, message: describe(error) };
  }
}

export function checkTcp(target: string, timeout: number): Promise<CheckResult> {
  const index = target.lastIndexOf(":");
  const host = target.slice(0, index).replace(/^\[|\]$/g, "");
  const port = Number(target.slice(index + 1));
  const started = performance.now();
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (result: CheckResult) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () =>
      finish({ ok: true, ms: Math.round(performance.now() - started), message: null }),
    );
    socket.once("timeout", () => finish({ ok: false, ms: null, message: "Timed out" }));
    socket.once("error", (error) => finish({ ok: false, ms: null, message: describe(error) }));
  });
}

function describe(error: unknown): string {
  const code = (error as { code?: string } | null)?.code ?? "";
  const name = (error as Error | null)?.name ?? "";
  if (name === "TimeoutError" || code === "ETIMEDOUT") return "Timed out";
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "Connection refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "Host not found";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "Host unreachable";
  if (/certificate|CERT_|self.signed/i.test(`${code} ${errorMessage(error)}`)) {
    return "Certificate not trusted";
  }
  const text = errorMessage(error);
  if (/unable to connect|typo in the url/i.test(text)) return "Could not connect";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function displayTarget(service: ServiceConfig): string {
  if (service.tcp) return service.tcp;
  try {
    const url = new URL(service.check ?? service.url ?? "");
    return url.host + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return service.check ?? service.url ?? "";
  }
}

export function initialService(service: ServiceConfig): ServiceState {
  return {
    id: service.id,
    name: service.name,
    kind: service.tcp ? "tcp" : "http",
    url: service.url ?? null,
    target: displayTarget(service),
    group: service.group ?? null,
    icon: service.icon ?? null,
    status: "pending",
    latency: null,
    message: null,
    since: null,
    history: [],
  };
}

/** Folds one check result into a service's state. */
export function applyCheck(state: ServiceState, result: CheckResult, now: number): ServiceState {
  const status = result.ok ? "up" : "down";
  const history = state.history.slice();
  pushCapped<ServicePoint>(history, { t: now, ok: result.ok, ms: result.ms }, HISTORY);
  return {
    ...state,
    status,
    latency: result.ms,
    message: result.message,
    since: state.status === status ? (state.since ?? now) : now,
    history,
  };
}

/** Runs every configured check on its own timer and reports each result. */
export class ServiceMonitor {
  private states = new Map<string, ServiceState>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private stopped = false;

  constructor(
    private readonly services: ServiceConfig[],
    private readonly onChange: (state: ServiceState) => void,
  ) {
    for (const service of services) this.states.set(service.id, initialService(service));
  }

  start(): void {
    this.services.forEach((service, index) => {
      // Stagger the first round so a long list does not fire all at once.
      const run = async () => {
        if (this.stopped) return;
        const result = service.tcp
          ? await checkTcp(service.tcp, service.timeout)
          : await checkHttp(service);
        if (this.stopped) return;
        const next = applyCheck(
          this.states.get(service.id) ?? initialService(service),
          result,
          Date.now(),
        );
        this.states.set(service.id, next);
        this.onChange(next);
        this.timers[index] = setTimeout(run, service.interval);
      };
      this.timers[index] = setTimeout(run, Math.min(index * 150, 3000));
    });
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
  }

  snapshot(): ServiceState[] {
    return this.services.map((service) => this.states.get(service.id) ?? initialService(service));
  }
}
