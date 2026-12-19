import clsx from "clsx";
import { ArrowDown, ArrowUpRight, Pause, Play, RotateCw, Square, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ContainerInfo, LogLine, MachineState } from "../shared/types";
import { MirrorChart } from "./charts/MirrorChart";
import { TimeChart } from "./charts/TimeChart";
import { Avatar } from "./components/Avatar";
import { Glyph } from "./components/Glyph";
import { bytes, clock, duration, percent, rate } from "./lib/format";
import { useNow } from "./lib/hooks";
import { niceByteCeiling, summarize } from "./lib/series";
import { containerLink, containerStatus, portUrl } from "./lib/status";
import { act, closeContainer, useStore } from "./store";

const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;
const MAX_LINES = 2000;

/** The detail view for one container: actions, recent usage, facts and a live log. */
export function ContainerSheet() {
  const open = useStore((s) => s.open);
  const dash = useStore((s) => s.dash);
  const dialog = useRef<HTMLDialogElement>(null);
  // Keeps the last container on screen while the sheet slides shut.
  const last = useRef<{ machine: MachineState; container: ContainerInfo } | null>(null);

  const [machineId, containerId] = open ? open.split("/") : [null, null];
  const machine = dash?.machines.find((m) => m.id === machineId);
  const container = machine?.containers.find((c) => c.id === containerId);
  if (machine && container) last.current = { machine, container };
  const present = Boolean(machine && container);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (present && !element.open) element.showModal();
    if (!present && element.open) element.close();
    // The container went away while its sheet was open.
    if (!present && open) closeContainer();
  }, [present, open]);

  const shown = last.current;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a modal dialog; the click is for the backdrop
    <dialog
      ref={dialog}
      className="sheet"
      aria-label={shown ? `${shown.container.label} details` : "Container details"}
      onClose={closeContainer}
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current.close();
      }}
    >
      {shown && dash && (
        <Details
          machine={shown.machine}
          container={shown.container}
          canAct={dash.canAct}
          portLinks={dash.portLinks}
          step={Math.max(dash.interval * 2, 4000)}
          live={present}
          onClose={() => dialog.current?.close()}
        />
      )}
    </dialog>
  );
}

interface DetailsProps {
  machine: MachineState;
  container: ContainerInfo;
  canAct: boolean;
  portLinks: boolean;
  /** Milliseconds between container readings. */
  step: number;
  live: boolean;
  onClose: () => void;
}

function Details({ machine, container: c, canAct, portLinks, step, live, onClose }: DetailsProps) {
  const now = useNow(30_000);
  const busy = useStore((s) => s.pending[c.id] !== undefined);
  const status = containerStatus(c);
  const up = c.state === "running" || c.state === "restarting" || c.state === "paused";
  const link = containerLink(c, machine, portLinks);
  const end = machine.sample?.t ?? now;

  const since =
    up && c.startedAt
      ? `up ${duration(now - c.startedAt)}`
      : c.finishedAt
        ? `${duration(now - c.finishedAt)} ago`
        : null;

  const facts = containerFacts(c, up && hasNetwork(c));

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 px-5 pt-5">
        <Avatar name={c.label} icon={c.icon} size={40} dim={!up} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[18px] leading-6 font-medium">{c.label}</h2>
          <div className="flex items-center gap-1.5 text-[13px] text-ink-2">
            <Glyph shape={busy ? "busy" : status.shape} tone={status.tone} />
            {status.label}
            {since && <span className="text-ink-3">· {since}</span>}
            <span className="text-ink-3">· {machine.name}</span>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Close"
          data-tip="Close"
          onClick={onClose}
        >
          <X {...ICON} />
        </button>
      </header>

      <div className="flex flex-wrap gap-2 px-5 pt-4">
        {link && (
          <a className="btn btn-primary" href={link} target="_blank" rel="noreferrer">
            Open
            <ArrowUpRight {...ICON} />
          </a>
        )}
        {canAct && up && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => act(machine.id, c, "restart")}
          >
            <RotateCw {...ICON} />
            Restart
          </button>
        )}
        {canAct && up && !c.self && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => act(machine.id, c, "stop")}
          >
            <Square {...ICON} />
            Stop
          </button>
        )}
        {canAct && c.state === "running" && !c.self && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => act(machine.id, c, "pause")}
          >
            <Pause {...ICON} />
            Pause
          </button>
        )}
        {canAct && c.state === "paused" && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => act(machine.id, c, "unpause")}
          >
            <Play {...ICON} />
            Resume
          </button>
        )}
        {canAct && !up && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => act(machine.id, c, "start")}
          >
            <Play {...ICON} />
            Start
          </button>
        )}
        {c.self && <span className="meta self-center">This container runs the dashboard</span>}
      </div>

      {up && <UsageCards container={c} end={end} step={step} />}

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-5 pt-4 text-[13px] leading-5">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-ink-3">{name}</dt>
            <dd className="truncate font-mono text-[12px] text-ink-2">{value}</dd>
          </div>
        ))}
        {c.ports.length > 0 && (
          <div className="contents">
            <dt className="text-ink-3">Ports</dt>
            <dd className="flex flex-wrap gap-1.5">
              {c.ports.map((port) => {
                const text = `${port.host}:${port.container}${port.proto === "udp" ? "/udp" : ""}`;
                const className =
                  "rounded-md bg-raised px-1.5 font-mono text-[12px] leading-5 text-ink-2";
                return port.proto === "tcp" && portLinks && up ? (
                  <a
                    key={text}
                    className={`${className} transition-colors hover:bg-raised-2 hover:text-ink`}
                    href={portUrl(port.host, machine)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {text}
                  </a>
                ) : (
                  <span key={text} className={className}>
                    {text}
                  </span>
                );
              })}
            </dd>
          </div>
        )}
      </dl>

      <Logs
        // A restart ends the old stream, so key on the start time to pick the new one up.
        key={`${c.id}:${c.startedAt}:${up}`}
        machineId={machine.id}
        containerId={c.id}
        enabled={live}
      />
    </div>
  );
}

/** Whether there is any network traffic to draw: a history, or at least a reading now. */
export function hasNetwork(c: ContainerInfo): boolean {
  return c.netRxHistory.length > 0 || (c.netRx !== null && c.netTx !== null);
}

/** The facts under the charts. The network rates are left out when a card shows them. */
export function containerFacts(c: ContainerInfo, networkCard: boolean): [string, string][] {
  const facts: [string, string][] = [
    ["Image", c.image],
    ["Name", c.name],
    ["ID", c.id.slice(0, 12)],
  ];
  if (c.project) facts.push(["Project", c.project]);
  facts.push(["Created", new Date(c.createdAt).toLocaleString()]);
  if (c.restarts > 0) facts.push(["Restarts", String(c.restarts)]);
  if (c.memLimit) facts.push(["Memory limit", bytes(c.memLimit)]);
  if (c.netRx !== null && c.netTx !== null && !networkCard) {
    facts.push(["Network", networkRates(c.netRx, c.netTx)]);
  }
  return facts;
}

function networkRates(rx: number, tx: number): string {
  return `${rate(rx)} down · ${rate(tx)} up`;
}

interface UsageCardsProps {
  container: ContainerInfo;
  /** Time of the latest reading. */
  end: number;
  /** Milliseconds between container readings. */
  step: number;
}

/** Recent usage of a running container: CPU and memory, and network when it has any. */
export function UsageCards({ container: c, end, step }: UsageCardsProps) {
  return (
    <div className="grid grid-cols-2 gap-2 px-5 pt-4">
      <Usage
        title="CPU"
        value={c.cpu === null ? "–" : percent(c.cpu)}
        values={c.cpuHistory}
        end={end}
        step={step}
        max={Math.max(10, Math.ceil((Math.max(...c.cpuHistory, 0) * 1.2) / 10) * 10)}
        format={percent}
      />
      <Usage
        title="Memory"
        value={c.mem === null ? "–" : bytes(c.mem)}
        values={c.memHistory}
        end={end}
        step={step}
        max={niceByteCeiling(Math.max(...c.memHistory, 0) * 1.25, 16 * 1024 * 1024)}
        format={bytes}
      />
      {hasNetwork(c) && <NetworkUsage container={c} end={end} step={step} />}
    </div>
  );
}

interface UsageProps {
  title: string;
  value: string;
  values: number[];
  end: number;
  step: number;
  max: number;
  format: (value: number) => string;
}

function Usage({ title, value, values, end, step, max, format }: UsageProps) {
  const { t, from } = useAxis(values, end, step);
  return (
    <Card title={title} value={value}>
      <TimeChart
        t={t}
        v={values}
        from={from}
        to={end}
        max={max}
        ticks={[max]}
        format={format}
        inset={12}
        summary={`${title} over the last ${Math.round((149 * step) / 60_000)} minutes, now ${value}`}
      />
    </Card>
  );
}

/** Download above the baseline and upload below, as on the machine's Network tile. */
function NetworkUsage({ container: c, end, step }: UsageCardsProps) {
  const { t, from } = useAxis(c.netRxHistory, end, step);
  const down = c.netRx === null ? null : rate(c.netRx);
  const up = c.netTx === null ? null : rate(c.netTx);
  const peakDown = rate(summarize(c.netRxHistory, 0).max);
  const peakUp = rate(summarize(c.netTxHistory, 0).max);
  return (
    <Card
      title="Network"
      value={c.netRx !== null && c.netTx !== null ? networkRates(c.netRx, c.netTx) : "–"}
      wide
    >
      <MirrorChart
        t={t}
        above={c.netRxHistory}
        below={c.netTxHistory}
        labels={["down", "up"]}
        from={from}
        to={end}
        inset={12}
        summary={`Network over the last ${Math.round((149 * step) / 60_000)} minutes: down ${down ?? "unknown"} now, peak ${peakDown}; up ${up ?? "unknown"} now, peak ${peakUp}`}
      />
    </Card>
  );
}

/** Container readings arrive without timestamps; they are evenly spaced, so rebuild the axis. */
function useAxis(values: number[], end: number, step: number): { t: number[]; from: number } {
  const t = useMemo(
    () => values.map((_, index) => end - (values.length - 1 - index) * step),
    [values, end, step],
  );
  return { t, from: end - 149 * step };
}

interface CardProps {
  title: string;
  value: string;
  /** Spans both columns of the grid. */
  wide?: boolean;
  children: React.ReactNode;
}

function Card({ title, value, wide = false, children }: CardProps) {
  return (
    <div
      className={clsx(
        "flex h-28 flex-col overflow-hidden rounded-xl bg-raised",
        wide && "col-span-2",
      )}
      style={{ "--ring": "var(--raised)" } as React.CSSProperties}
    >
      <div className="flex items-baseline justify-between px-3 pt-2.5">
        <span className="text-[12px] leading-4 text-ink-3">{title}</span>
        <span className="num text-[14px] leading-5 font-medium">{value}</span>
      </div>
      <div className="mt-1 flex min-h-0 flex-1 text-ink-2">{children}</div>
    </div>
  );
}

type LogState = "loading" | "live" | "ended" | "failed";

interface LogsProps {
  machineId: string;
  containerId: string;
  enabled: boolean;
}

function Logs({ machineId, containerId, enabled }: LogsProps) {
  const [lines, setLines] = useState<(LogLine & { id: number })[]>([]);
  const [state, setState] = useState<LogState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [pinned, setPinned] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const source = new EventSource(
      `/api/machines/${encodeURIComponent(machineId)}/containers/${encodeURIComponent(containerId)}/logs?tail=200`,
    );
    source.onopen = () => {
      // A reconnect replays the tail, so start over rather than show it twice.
      setLines([]);
      setState("live");
    };
    source.onmessage = (message) => {
      const batch = (JSON.parse(message.data) as LogLine[]).map((line) => ({
        ...line,
        id: nextId.current++,
      }));
      setLines((current) => current.concat(batch).slice(-MAX_LINES));
    };
    source.addEventListener("end", () => {
      setState("ended");
      source.close();
    });
    source.addEventListener("failed", (event) => {
      try {
        setError((JSON.parse((event as MessageEvent).data) as { error: string }).error);
      } catch {
        setError(null);
      }
      setState("failed");
      source.close();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setState("failed");
    };
    return () => source.close();
  }, [machineId, containerId, enabled]);

  // Follow the tail unless the reader has scrolled up to look at something.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when lines arrive
  useLayoutEffect(() => {
    const element = box.current;
    if (element && pinned) element.scrollTop = element.scrollHeight;
  }, [lines, pinned]);

  const note =
    state === "loading"
      ? "Loading"
      : state === "failed"
        ? (error ?? "Could not read the logs")
        : lines.length === 0
          ? "No output yet"
          : null;

  return (
    <section className="relative mt-4 flex min-h-40 flex-1 flex-col border-t border-line">
      <header className="flex items-center justify-between px-5 py-2.5">
        <h3 className="tile-title">Logs</h3>
        <span className="meta flex items-center gap-1.5">
          {state === "live" && (
            <>
              <Glyph shape="dot" tone="good" />
              Following
            </>
          )}
          {state === "ended" && "Stream ended"}
        </span>
      </header>
      <div
        ref={box}
        className="logs scroll-y min-h-0 flex-1 pb-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
      >
        {note ? (
          <p className="px-5 font-sans text-[13px] text-ink-3">{note}</p>
        ) : (
          lines.map((line) => (
            <div key={line.id} className="log-line" data-stream={line.stream}>
              <span className="text-ink-3 select-none">{line.t ? clock(line.t) : ""}</span>
              <span className="text-ink-2">{line.text}</span>
            </div>
          ))
        )}
      </div>
      {!pinned && (
        <button
          type="button"
          className="btn absolute right-5 bottom-4 h-8 shadow-(--shadow-float)"
          onClick={() => setPinned(true)}
        >
          <ArrowDown {...ICON} />
          Latest
        </button>
      )}
    </section>
  );
}
