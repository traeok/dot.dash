import { useMemo } from "react";
import type { ContainerInfo, MachineState, TileSpec } from "../../shared/types";
import { Avatar } from "../components/Avatar";
import { Tile } from "../components/Tile";
import { bytes, percent } from "../lib/format";
import { openContainer } from "../store";

interface BusiestTileProps {
  spec: TileSpec;
  machine: MachineState;
  order: number;
}

const TAKE = 5;

function top(containers: ContainerInfo[], by: "cpu" | "mem"): ContainerInfo[] {
  return containers
    .filter((c) => c.state === "running" && c[by] !== null)
    .sort((a, b) => (b[by] ?? 0) - (a[by] ?? 0))
    .slice(0, TAKE);
}

/** The containers using the most CPU and the most memory right now, as two short ranked lists. */
export function BusiestTile({ spec, machine, order }: BusiestTileProps) {
  const byCpu = useMemo(() => top(machine.containers, "cpu"), [machine.containers]);
  const byMem = useMemo(() => top(machine.containers, "mem"), [machine.containers]);
  const empty = byCpu.length === 0 && byMem.length === 0;

  return (
    <Tile spec={spec} label="Busiest containers" grow order={order}>
      <div className="tile-body !p-0">
        <header className="px-5 pt-4 pb-2">
          <h2 className="tile-title">Busiest</h2>
        </header>
        {empty ? (
          <div className="grid flex-1 place-items-center px-6 pb-6 text-center">
            <p className="text-[14px] text-ink-2">Nothing running</p>
          </div>
        ) : (
          <div className="scroll-y min-h-0 flex-1 px-3 pb-3">
            <Ranking
              title="CPU"
              machineId={machine.id}
              rows={byCpu.map((c) => ({ c, value: c.cpu ?? 0, text: percent(c.cpu ?? 0) }))}
            />
            <Ranking
              title="Memory"
              machineId={machine.id}
              rows={byMem.map((c) => ({ c, value: c.mem ?? 0, text: bytes(c.mem ?? 0) }))}
            />
          </div>
        )}
      </div>
    </Tile>
  );
}

interface RankingProps {
  title: string;
  machineId: string;
  rows: { c: ContainerInfo; value: number; text: string }[];
}

function Ranking({ title, machineId, rows }: RankingProps) {
  const max = Math.max(...rows.map((row) => row.value), Number.EPSILON);
  return (
    <section className="mt-3 first:mt-0">
      <h3 className="px-2 pb-1 text-[12px] leading-4 text-ink-3">{title}</h3>
      <ul>
        {rows.map(({ c, value, text }) => (
          <li key={c.id}>
            <button
              type="button"
              className="row w-full text-left hover:bg-raised"
              onClick={() => openContainer(machineId, c.id)}
            >
              <Avatar name={c.label} icon={c.icon} size={20} />
              <span className="w-[38%] flex-none truncate text-[14px]">{c.label}</span>
              <span className="h-1.5 min-w-0 flex-1" aria-hidden="true">
                <span
                  className="block h-full rounded-r-full rounded-l-[1px] bg-ink-2 transition-[width] duration-500"
                  style={{ width: `${Math.max(2, (value / max) * 100)}%` }}
                />
              </span>
              <span className="meta w-16 flex-none text-right text-ink-2">{text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
