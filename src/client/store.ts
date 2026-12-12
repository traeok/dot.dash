import { useSyncExternalStore } from "react";
import type {
  ContainerAction,
  ContainerInfo,
  DashState,
  MachineState,
  SeriesHistory,
  StreamEvent,
} from "../shared/types";
import { resolveView } from "./lib/machines";

export type Connection = "connecting" | "live" | "lost";
export type Theme = "dark" | "light";

export interface Toast {
  id: number;
  tone: "good" | "bad";
  text: string;
}

export interface Store {
  dash: DashState | null;
  connection: Connection;
  /** The machine on screen, or ALL_MACHINES. */
  machineId: string | null;
  /** Width of the chart window in milliseconds. */
  range: number;
  theme: Theme;
  /** Container id to the action in flight on it. */
  pending: Record<string, ContainerAction>;
  toasts: Toast[];
  /** The container whose sheet is open, as "machine/container". */
  open: string | null;
}

const CONTAINER_HISTORY = 150;
const listeners = new Set<() => void>();

function saved(key: string): string | null {
  try {
    return localStorage.getItem(`dotdash:${key}`);
  } catch {
    return null;
  }
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(`dotdash:${key}`, value);
  } catch {
    // Private browsing; the choice just will not survive a reload.
  }
}

let store: Store = {
  dash: null,
  connection: "connecting",
  machineId: saved("machine"),
  range: Number(saved("range")) || 900_000,
  theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  pending: {},
  toasts: [],
  open: null,
};

function set(patch: Partial<Store>): void {
  store = { ...store, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStore<T>(select: (store: Store) => T): T {
  return useSyncExternalStore(subscribe, () => select(store));
}

function append(list: number[], value: number, cap: number): number[] {
  const next = list.length >= cap ? list.slice(list.length - cap + 1) : list.slice();
  next.push(value);
  return next;
}

function patchMachine(
  id: string,
  change: (machine: MachineState, dash: DashState) => MachineState,
) {
  const { dash } = store;
  if (!dash) return;
  set({
    dash: { ...dash, machines: dash.machines.map((m) => (m.id === id ? change(m, dash) : m)) },
  });
}

function apply(event: StreamEvent): void {
  switch (event.type) {
    case "init": {
      const ids = event.state.machines.map((m) => m.id);
      set({ dash: event.state, machineId: resolveView(ids, store.machineId) });
      break;
    }
    case "sys":
      patchMachine(event.id, (machine, dash) => {
        const cap = Math.ceil(dash.window / dash.interval);
        const { sample } = event;
        const h = machine.history;
        const history: SeriesHistory = {
          t: append(h.t, sample.t, cap),
          cpu: append(h.cpu, sample.cpu, cap),
          mem: append(
            h.mem,
            sample.memTotal > 0 ? (sample.memUsed / sample.memTotal) * 100 : 0,
            cap,
          ),
          netRx: append(h.netRx, sample.netRx, cap),
          netTx: append(h.netTx, sample.netTx, cap),
          diskRead: append(h.diskRead, sample.diskRead, cap),
          diskWrite: append(h.diskWrite, sample.diskWrite, cap),
        };
        const name =
          machine.name === machine.id && event.info?.hostname ? event.info.hostname : machine.name;
        return {
          ...machine,
          name,
          info: event.info ?? machine.info,
          sample,
          fs: event.fs,
          history,
        };
      });
      break;
    case "ctr":
      patchMachine(event.id, (machine) => {
        const previous = new Map(machine.containers.map((c) => [c.id, c]));
        // Updates carry the latest reading only; the sparkline history is kept here.
        const containers = event.containers.map((container): ContainerInfo => {
          const before = previous.get(container.id);
          const cpuHistory = before?.cpuHistory ?? [];
          const memHistory = before?.memHistory ?? [];
          return {
            ...container,
            cpuHistory:
              container.cpu === null
                ? cpuHistory
                : append(cpuHistory, container.cpu, CONTAINER_HISTORY),
            memHistory:
              container.mem === null
                ? memHistory
                : append(memHistory, container.mem, CONTAINER_HISTORY),
          };
        });
        return { ...machine, docker: event.docker, containers };
      });
      break;
    case "status":
      patchMachine(event.id, (machine) => ({
        ...machine,
        online: event.online,
        error: event.error,
      }));
      break;
    case "svc": {
      const { dash } = store;
      if (!dash) return;
      set({
        dash: {
          ...dash,
          services: dash.services.map((s) => (s.id === event.service.id ? event.service : s)),
        },
      });
      break;
    }
  }
}

let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Opens the live stream. The browser reconnects by itself; this covers the cases where it gives up. */
export function connect(): () => void {
  const open = () => {
    source?.close();
    source = new EventSource("/api/stream");
    source.onopen = () => set({ connection: "live" });
    source.onmessage = (message) => {
      try {
        apply(JSON.parse(message.data) as StreamEvent);
      } catch (error) {
        console.error("Bad stream event", error);
      }
    };
    source.onerror = () => {
      set({ connection: store.dash ? "lost" : "connecting" });
      if (source?.readyState === EventSource.CLOSED) {
        clearTimeout(retry);
        retry = setTimeout(open, 2000);
      }
    };
  };
  open();
  return () => {
    clearTimeout(retry);
    source?.close();
    source = null;
  };
}

export function selectMachine(id: string): void {
  save("machine", id);
  set({ machineId: id });
}

export function setRange(range: number): void {
  save("range", String(range));
  set({ range });
}

export function toggleTheme(): void {
  const theme: Theme = store.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", theme === "dark" ? "#0b0c0f" : "#f1f2f5");
  save("theme", theme);
  set({ theme });
}

export function openContainer(machineId: string, containerId: string): void {
  set({ open: `${machineId}/${containerId}` });
}

export function closeContainer(): void {
  set({ open: null });
}

let toastId = 0;

export function toast(text: string, tone: Toast["tone"] = "good"): void {
  const id = ++toastId;
  set({ toasts: [...store.toasts.slice(-2), { id, tone, text }] });
  setTimeout(
    () => set({ toasts: store.toasts.filter((t) => t.id !== id) }),
    tone === "bad" ? 6000 : 3200,
  );
}

const DONE: Record<ContainerAction, string> = {
  start: "Started",
  stop: "Stopped",
  restart: "Restarted",
  pause: "Paused",
  unpause: "Resumed",
};

export async function act(
  machineId: string,
  container: Pick<ContainerInfo, "id" | "label">,
  action: ContainerAction,
): Promise<void> {
  if (store.pending[container.id]) return;
  set({ pending: { ...store.pending, [container.id]: action } });
  try {
    const response = await fetch(
      `/api/machines/${encodeURIComponent(machineId)}/containers/${encodeURIComponent(container.id)}/${action}`,
      { method: "POST", headers: { "x-dotdash": "1" } },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `The server answered ${response.status}`);
    }
    toast(`${DONE[action]} ${container.label}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Request failed";
    toast(`Could not ${action} ${container.label}: ${reason}`, "bad");
  } finally {
    const { [container.id]: _, ...pending } = store.pending;
    set({ pending });
  }
}
