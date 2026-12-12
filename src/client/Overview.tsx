import { ArrowRight, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { DashState, MachineState } from "../shared/types";
import { MirrorChart } from "./charts/MirrorChart";
import { TimeChart } from "./charts/TimeChart";
import { Glyph } from "./components/Glyph";
import { BytesFigure, PercentFigure } from "./components/Num";
import type { Skin } from "./components/Tile";
import { bytes, duration, percent, rangeWords, rate } from "./lib/format";
import { useNow } from "./lib/hooks";
import { diskShare, fullestDisk, type Peaks, sharedPeaks, troubled } from "./lib/machines";
import { percentCeiling } from "./lib/series";
import { containerStatus, machineStatus } from "./lib/status";
import { openContainer, selectMachine } from "./store";
import { ServicesTile } from "./tiles/ServicesTile";

/** How many containers needing attention a card names before it just counts the rest. */
const NAMED = 3;
const NEARLY_FULL = 90;

/** Every machine side by side, on one time axis and one scale, so they can be compared directly. */
export function Overview({ dash, range }: { dash: DashState; range: number }) {
  const latest = Math.max(...dash.machines.map((m) => m.history.t.at(-1) ?? 0));
  const to = latest > 0 ? latest : Date.now();
  const from = to - range;
  const peaks = sharedPeaks(dash.machines, from);
  return (
    <main className="overview" data-services={dash.services.length > 0 || undefined}>
      <div className="machines">
        {dash.machines.map((machine, index) => (
          <MachineCard
            key={machine.id}
            machine={machine}
            from={from}
            to={to}
            range={range}
            peaks={peaks}
            order={index}
          />
        ))}
      </div>
      {dash.services.length > 0 && (
        <ServicesTile
          spec={{ type: "services", w: 1, h: 1 }}
          services={dash.services}
          order={dash.machines.length}
        />
      )}
    </main>
  );
}

interface MachineCardProps {
  machine: MachineState;
  from: number;
  to: number;
  range: number;
  peaks: Peaks;
  order: number;
}

function MachineCard({ machine, from, to, range, peaks, order }: MachineCardProps) {
  const now = useNow();
  const { info, history, containers, docker } = machine;
  const status = machineStatus(machine);
  const offline = !machine.online && machine.error !== null;
  // The last reading of a machine that stopped answering is not what it is doing now.
  const sample = machine.online ? machine.sample : null;
  const ceiling = percentCeiling(peaks.cpu);
  const memory = sample && sample.memTotal > 0 ? (sample.memUsed / sample.memTotal) * 100 : 0;
  const words = rangeWords(range);

  return (
    <section
      className="machine enter"
      aria-label={machine.name}
      style={{ animationDelay: `${Math.min(order, 6) * 45}ms` }}
    >
      <header className="px-2 pt-1">
        <h2>
          <button
            type="button"
            className="machine-open"
            data-tip={`Open ${machine.name}`}
            onClick={() => selectMachine(machine.id)}
          >
            <Glyph shape={status.shape} tone={status.tone} />
            <span className="truncate">{machine.name}</span>
            <span className="sr-only">, {status.label}</span>
            <ArrowRight
              size={16}
              strokeWidth={1.5}
              aria-hidden="true"
              className="flex-none text-ink-3"
            />
          </button>
        </h2>
        <p className="meta mt-0.5 truncate">
          {offline
            ? `Offline: ${machine.error}`
            : info
              ? `${info.os} · up ${duration(now - info.bootTime)}`
              : "Waiting for the first reading"}
        </p>
      </header>

      <div className="panels">
        <Panel
          skin="garnet"
          title="CPU"
          figure={sample && <PercentFigure value={sample.cpu} />}
          note={sample && sample.temp !== null ? `${Math.round(sample.temp)} °C` : null}
        >
          <TimeChart
            t={history.t}
            v={history.cpu}
            from={from}
            to={to}
            max={ceiling}
            ticks={[ceiling]}
            format={percent}
            inset={14}
            summary={`CPU on ${machine.name} over the last ${words}: now ${sample ? percent(sample.cpu) : "unknown"}`}
          />
        </Panel>
        <Panel
          skin="lagoon"
          title="Memory"
          figure={sample && <PercentFigure value={memory} />}
          note={sample && `${bytes(sample.memUsed)} of ${bytes(sample.memTotal)}`}
        >
          <TimeChart
            t={history.t}
            v={history.mem}
            from={from}
            to={to}
            max={100}
            ticks={[100]}
            format={percent}
            inset={14}
            summary={`Memory in use on ${machine.name} over the last ${words}: now ${sample ? percent(memory) : "unknown"}`}
          />
        </Panel>
        <Panel
          skin="cobalt"
          title="Network"
          wide
          figure={sample && <BytesFigure value={sample.netRx} perSecond />}
          note={sample && `↑ ${rate(sample.netTx)}`}
        >
          <MirrorChart
            t={history.t}
            above={history.netRx}
            below={history.netTx}
            labels={["down", "up"]}
            from={from}
            to={to}
            peaks={[peaks.netRx, peaks.netTx]}
            inset={14}
            summary={`Network on ${machine.name} over the last ${words}: ${sample ? `down ${rate(sample.netRx)}, up ${rate(sample.netTx)} now` : "now unknown"}`}
          />
        </Panel>
      </div>

      <Disk machine={machine} />
      {containers.length > 0 && !offline ? (
        <Containers machine={machine} />
      ) : (
        <p className="truncate px-2 pb-1 text-[13px] text-ink-3">
          {offline
            ? "Containers unknown while offline"
            : !docker.available
              ? (docker.error ?? "Waiting for Docker")
              : "No containers"}
        </p>
      )}
    </section>
  );
}

interface PanelProps {
  skin: Skin;
  title: string;
  /** Null while there is no current reading. */
  figure: ReactNode;
  note: string | null;
  /** On a phone, take the whole row. */
  wide?: boolean;
  children: ReactNode;
}

function Panel({ skin, title, figure, note, wide, children }: PanelProps) {
  return (
    <div className={`panel skin skin-${skin}`} data-wide={wide || undefined}>
      <div className="px-3.5 pt-2.5">
        <h3 className="tile-title">{title}</h3>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="figure">{figure ?? "–"}</span>
          {note && <span className="meta truncate text-ink-2">{note}</span>}
        </div>
      </div>
      <div className="mt-1 flex min-h-0 flex-1">{children}</div>
    </div>
  );
}

function Disk({ machine }: { machine: MachineState }) {
  const disk = fullestDisk(machine.fs);
  if (!disk) return null;
  const share = diskShare(disk);
  return (
    <div className="flex items-center gap-3 px-2" data-tip={`${percent(share)} used`}>
      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[12px] leading-4">
        {share >= NEARLY_FULL && (
          <TriangleAlert
            size={14}
            strokeWidth={1.5}
            className="tone-warn flex-none"
            aria-label="Nearly full"
          />
        )}
        <span className="truncate">{disk.mount}</span>
      </span>
      <div className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-track">
        <div
          className="h-full rounded-full bg-ink-2 transition-[width] duration-500"
          style={{ width: `${Math.max(2, share)}%` }}
        />
      </div>
      <span className="meta flex-none">{bytes(disk.avail)} free</span>
    </div>
  );
}

function Containers({ machine }: { machine: MachineState }) {
  const { containers } = machine;
  const running = containers.filter((c) => c.state === "running").length;
  const issues = troubled(containers);
  const named = issues.slice(0, NAMED);
  return (
    <div>
      <p className="num px-2 pb-1 text-[13px] text-ink-2">
        {running} of {containers.length} containers running
      </p>
      {named.length > 0 && (
        <ul>
          {named.map((container) => {
            const status = containerStatus(container);
            return (
              <li key={container.id}>
                <button
                  type="button"
                  className="row w-full text-left"
                  onClick={() => openContainer(machine.id, container.id)}
                >
                  <Glyph shape={status.shape} tone={status.tone} />
                  <span className="min-w-0 flex-1 truncate text-[14px]">{container.label}</span>
                  <span className="meta flex-none">{status.label}</span>
                </button>
              </li>
            );
          })}
          {issues.length > NAMED && (
            <li className="meta px-2 py-1">and {issues.length - NAMED} more</li>
          )}
        </ul>
      )}
    </div>
  );
}
