import { ArrowUpRight, Play, RotateCw, Search, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ContainerInfo, MachineState, TileSpec } from "../../shared/types";
import { Sparkline } from "../charts/Sparkline";
import { Avatar } from "../components/Avatar";
import { Glyph } from "../components/Glyph";
import { Segmented } from "../components/Segmented";
import { Tile } from "../components/Tile";
import { bytes, percent, shortDuration } from "../lib/format";
import { useNow } from "../lib/hooks";
import { containerLink, containerStatus } from "../lib/status";
import { act, openContainer, useStore } from "../store";

type Filter = "all" | "running" | "stopped" | "issues";
type Sort = "name" | "cpu" | "mem";

const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;

interface ContainersTileProps {
  spec: TileSpec;
  machine: MachineState;
  canAct: boolean;
  portLinks: boolean;
  order: number;
}

const isUp = (c: ContainerInfo) =>
  c.state === "running" || c.state === "restarting" || c.state === "paused";

export function ContainersTile({ spec, machine, canAct, portLinks, order }: ContainersTileProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("name");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const pending = useStore((s) => s.pending);
  const now = useNow();
  const { containers } = machine;

  // "/" jumps to the search box, the way it does in most tools.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement;
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const counts = useMemo(() => {
    const running = containers.filter(isUp).length;
    return {
      all: containers.length,
      running,
      stopped: containers.length - running,
      issues: containers.filter((c) => containerStatus(c).attention).length,
    };
  }, [containers]);

  const active: Filter = filter === "issues" && counts.issues === 0 ? "all" : filter;

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (active === "running" && !isUp(c)) return false;
      if (active === "stopped" && isUp(c)) return false;
      if (active === "issues" && !containerStatus(c).attention) return false;
      if (!needle) return true;
      return [c.label, c.name, c.image, c.project ?? ""].some((text) =>
        text.toLowerCase().includes(needle),
      );
    });
    if (sort === "cpu") list.sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1));
    else if (sort === "mem") list.sort((a, b) => (b.mem ?? -1) - (a.mem ?? -1));
    return list;
  }, [containers, active, sort, query]);

  const filters: { value: Filter; label: string; count: number }[] = [
    { value: "all", label: "All", count: counts.all },
    { value: "running", label: "Running", count: counts.running },
    { value: "stopped", label: "Stopped", count: counts.stopped },
  ];
  if (counts.issues > 0) filters.push({ value: "issues", label: "Issues", count: counts.issues });

  return (
    <Tile spec={spec} label="Containers" grow order={order}>
      <div className="tile-body !p-0">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-4 pb-3">
          <h2 className="tile-title mr-1">Containers</h2>
          <Segmented label="Show" value={active} options={filters} onChange={setFilter} />
          <div className="flex-1" />
          <div className="hide-narrow">
            <Segmented
              label="Sort by"
              value={sort}
              options={[
                { value: "name", label: "Name" },
                { value: "cpu", label: "CPU" },
                { value: "mem", label: "Memory" },
              ]}
              onChange={setSort}
            />
          </div>
          <label className="relative flex items-center">
            <Search {...ICON} className="pointer-events-none absolute left-2 text-ink-3" />
            <input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("");
                  event.currentTarget.blur();
                }
              }}
              placeholder="Search"
              aria-label="Search containers"
              className="h-7 w-36 rounded-lg bg-raised pr-2 pl-8 text-[13px] text-ink outline-offset-0 placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
            />
          </label>
        </header>

        {shown.length > 0 ? (
          <ul className="scroll-y grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(264px,1fr))] content-start gap-2 px-3 pb-3">
            {shown.map((container) => (
              <Card
                key={container.id}
                container={container}
                machine={machine}
                busy={pending[container.id] !== undefined}
                canAct={canAct}
                link={containerLink(container, machine, portLinks)}
                now={now}
              />
            ))}
          </ul>
        ) : (
          <Empty machine={machine} filtered={containers.length > 0} />
        )}
      </div>
    </Tile>
  );
}

function Empty({ machine, filtered }: { machine: MachineState; filtered: boolean }) {
  let title = "No containers on this machine";
  let detail: string | null = null;
  if (filtered) {
    title = "Nothing matches";
  } else if (!machine.online && machine.error) {
    title = `${machine.name} is offline`;
    detail = machine.error;
  } else if (!machine.docker.available && machine.docker.error) {
    title = "Docker is not reachable";
    detail = machine.docker.error;
  } else if (!machine.sample) {
    title = "Waiting for the first reading";
  }
  return (
    <div className="grid min-h-32 flex-1 place-items-center px-6 pb-6 text-center">
      <div>
        <p className="text-[14px] text-ink-2">{title}</p>
        {detail && <p className="meta mt-1">{detail}</p>}
      </div>
    </div>
  );
}

interface CardProps {
  container: ContainerInfo;
  machine: MachineState;
  busy: boolean;
  canAct: boolean;
  link: string | null;
  now: number;
}

function Card({ container: c, machine, busy, canAct, link, now }: CardProps) {
  const status = containerStatus(c);
  const up = isUp(c);
  const quiet = status.label === "Running";
  const live = c.state === "running" && c.cpu !== null;

  let detail: string;
  if (quiet) {
    const since = c.startedAt ? shortDuration(now - c.startedAt) : null;
    detail = [c.project, since && `up ${since}`].filter(Boolean).join(" · ");
  } else {
    const since = !up && c.finishedAt ? `${shortDuration(now - c.finishedAt)} ago` : null;
    detail = [status.label, since ?? c.project].filter(Boolean).join(" · ");
  }

  return (
    <li className="card">
      <button
        type="button"
        className="card-hit"
        aria-label={`${c.label}, ${status.label.toLowerCase()}. Show details`}
        onClick={() => openContainer(machine.id, c.id)}
      />
      <Avatar name={c.label} icon={c.icon} dim={!up} />
      <div className="pointer-events-none min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <Glyph shape={busy ? "busy" : status.shape} tone={status.tone} />
          <span
            className={`min-w-0 flex-1 truncate text-[14px] leading-5 font-medium ${up ? "" : "text-ink-2"}`}
          >
            {c.label}
          </span>
          {live && (
            <span className="flex-none text-ink-3">
              <Sparkline values={c.cpuHistory} floor={Math.max(5, (c.cpu ?? 0) * 1.5)} />
            </span>
          )}
        </div>
        <div className="meta flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate">{detail || c.name}</span>
          {live && (
            <span className="flex-none text-ink-2">
              {percent(c.cpu ?? 0)}
              {c.mem !== null && <span className="text-ink-3"> · {bytes(c.mem)}</span>}
            </span>
          )}
        </div>
      </div>
      <div className="card-actions">
        {link && (
          <a
            className="icon-btn"
            href={link}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${c.label}`}
            data-tip="Open"
          >
            <ArrowUpRight {...ICON} />
          </a>
        )}
        {canAct && up && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            aria-label={`Restart ${c.label}`}
            data-tip="Restart"
            onClick={() => act(machine.id, c, "restart")}
          >
            <RotateCw {...ICON} />
          </button>
        )}
        {canAct && up && !c.self && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            aria-label={`Stop ${c.label}`}
            data-tip="Stop"
            onClick={() => act(machine.id, c, "stop")}
          >
            <Square {...ICON} />
          </button>
        )}
        {canAct && !up && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            aria-label={`Start ${c.label}`}
            data-tip="Start"
            onClick={() => act(machine.id, c, "start")}
          >
            <Play {...ICON} />
          </button>
        )}
      </div>
    </li>
  );
}
