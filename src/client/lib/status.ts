import { isUnsafeLink } from "../../shared/links";
import type { ContainerInfo, MachineState, ServiceState } from "../../shared/types";

export type Shape = "dot" | "dash" | "ring";
export type Tone = "good" | "warn" | "bad" | "idle";

export interface Status {
  shape: Shape;
  tone: Tone;
  label: string;
  /** Worth a second look: unhealthy, crashed, restarting. */
  attention: boolean;
}

/** The dashboard's one status vocabulary: a dot is up, a dash is down, a ring is in between. */
export function containerStatus(c: ContainerInfo): Status {
  switch (c.state) {
    case "running":
      if (c.health === "unhealthy") {
        return { shape: "dot", tone: "warn", label: "Unhealthy", attention: true };
      }
      if (c.health === "starting") {
        return { shape: "ring", tone: "good", label: "Starting", attention: false };
      }
      return { shape: "dot", tone: "good", label: "Running", attention: false };
    case "restarting":
      return { shape: "ring", tone: "warn", label: "Restarting", attention: true };
    case "paused":
      return { shape: "ring", tone: "idle", label: "Paused", attention: false };
    case "created":
      return { shape: "dash", tone: "idle", label: "Created", attention: false };
    case "dead":
      return { shape: "dash", tone: "bad", label: "Dead", attention: true };
    case "removing":
      return { shape: "ring", tone: "idle", label: "Removing", attention: false };
    default:
      if (c.exitCode !== null && c.exitCode !== 0) {
        return { shape: "dash", tone: "bad", label: `Exited (${c.exitCode})`, attention: true };
      }
      return { shape: "dash", tone: "idle", label: "Stopped", attention: false };
  }
}

export function serviceStatus(s: ServiceState): Status {
  if (s.status === "up") return { shape: "dot", tone: "good", label: "Up", attention: false };
  if (s.status === "down") return { shape: "dash", tone: "bad", label: "Down", attention: true };
  return { shape: "ring", tone: "idle", label: "Checking", attention: false };
}

export function machineStatus(m: MachineState): Status {
  if (m.online) return { shape: "dot", tone: "good", label: "Online", attention: false };
  if (m.error) return { shape: "dash", tone: "bad", label: "Offline", attention: true };
  return { shape: "ring", tone: "idle", label: "Connecting", attention: false };
}

/**
 * Where a container's link goes: its configured address, else its first published TCP port.
 * An address that would run script counts as none. The server drops those, but an agent
 * running an older dot.dash passes its labels on unchecked.
 */
export function containerLink(
  c: ContainerInfo,
  machine: MachineState,
  portLinks: boolean,
): string | null {
  if (c.url && !isUnsafeLink(c.url)) return c.url;
  if (!portLinks || c.state !== "running") return null;
  const port = c.ports.find(
    (p) => p.proto === "tcp" && ![22, 53, 445, 1883, 2222].includes(p.host),
  );
  return port ? portUrl(port.host, machine) : null;
}

/** Where a click on a service goes, if anywhere. Never to an address that would run script. */
export function serviceLink(s: ServiceState): string | null {
  return s.url && !isUnsafeLink(s.url) ? s.url : null;
}

export function portUrl(port: number, machine: MachineState): string {
  const host = machine.host ?? window.location.hostname;
  const name = host.includes(":") ? `[${host}]` : host;
  if (port === 443) return `https://${name}`;
  if (port === 80) return `http://${name}`;
  return `http://${name}:${port}`;
}
