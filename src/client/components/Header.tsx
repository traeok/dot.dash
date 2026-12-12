import { Lock, Moon, Sun } from "lucide-react";
import { useEffect } from "react";
import type { DashState } from "../../shared/types";
import { rangeLabel } from "../lib/format";
import { ALL_MACHINES } from "../lib/machines";
import { containerStatus, machineStatus } from "../lib/status";
import { selectMachine, setRange, toggleTheme, useStore } from "../store";
import { Glyph } from "./Glyph";
import { Segmented } from "./Segmented";

const RANGES = [300_000, 900_000, 3_600_000];
const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;

/** The mark: a dot and a dash, which is also the letter A in Morse. */
function Mark() {
  return (
    <svg width="30" height="8" viewBox="0 0 30 8" aria-hidden="true" className="flex-none">
      <circle cx="4" cy="4" r="4" fill="currentColor" />
      <rect x="12" y="0" width="18" height="8" rx="4" fill="currentColor" />
    </svg>
  );
}

export function Header({ dash, machineId }: { dash: DashState; machineId: string }) {
  const range = useStore((s) => s.range);
  const theme = useStore((s) => s.theme);
  const connection = useStore((s) => s.connection);
  const ranges = RANGES.filter((ms) => ms <= dash.window);

  // Number keys switch machines, and 0 shows them all.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.target instanceof HTMLInputElement ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      if (dash.machines.length < 2) return;
      const machine = dash.machines[Number(event.key) - 1];
      if (event.key === "0") selectMachine(ALL_MACHINES);
      else if (machine) selectMachine(machine.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dash.machines]);

  const containers = dash.machines.flatMap((m) => m.containers);
  const running = containers.filter((c) => c.state === "running").length;
  const troubled = containers.filter((c) => containerStatus(c).attention).length;
  const up = dash.services.filter((s) => s.status === "up").length;
  const down = dash.services.filter((s) => s.status === "down").length;

  return (
    <header className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-2">
      <div className="flex items-center gap-2.5">
        <Mark />
        <h1 className="text-[15px] leading-5 font-medium">{dash.title}</h1>
      </div>

      {dash.machines.length > 1 && (
        <div className="order-last flex w-full min-w-0 sm:order-none sm:ml-2 sm:w-auto">
          <nav className="seg max-w-full overflow-x-auto" aria-label="Machines">
            <button
              type="button"
              aria-pressed={machineId === ALL_MACHINES}
              data-tip="Every machine · press 0"
              onClick={() => selectMachine(ALL_MACHINES)}
            >
              All
            </button>
            {dash.machines.map((machine, index) => {
              const status = machineStatus(machine);
              return (
                <button
                  key={machine.id}
                  type="button"
                  aria-pressed={machine.id === machineId}
                  className="flex items-center gap-1.5"
                  data-tip={`${status.label} · press ${index + 1}`}
                  onClick={() => selectMachine(machine.id)}
                >
                  <Glyph shape={status.shape} tone={status.tone} />
                  {machine.name}
                </button>
              );
            })}
          </nav>
        </div>
      )}

      <div className="flex-1" />

      {connection === "lost" ? (
        <span className="flex items-center gap-2 text-[13px] text-ink-2" role="status">
          <Glyph shape="busy" tone="warn" />
          Reconnecting
        </span>
      ) : (
        <div className="hidden items-center gap-4 text-[13px] text-ink-2 md:flex">
          {dash.demo && <span className="text-ink-3">Demo data</span>}
          {containers.length > 0 && (
            <span className="flex items-center gap-1.5">
              <Glyph shape="dot" tone={troubled > 0 ? "warn" : "good"} />
              <span className="num">
                {running} of {containers.length} running
              </span>
            </span>
          )}
          {dash.services.length > 0 && (
            <span className="flex items-center gap-1.5">
              <Glyph shape={down > 0 ? "dash" : "dot"} tone={down > 0 ? "bad" : "good"} />
              <span className="num">
                {up} of {dash.services.length} up
              </span>
            </span>
          )}
        </div>
      )}

      {!dash.canAct && (
        <span
          className="flex items-center gap-1.5 text-[13px] text-ink-3"
          data-tip="Actions are turned off for you"
        >
          <Lock {...ICON} />
          <span className="hidden sm:inline">Read-only</span>
        </span>
      )}

      {ranges.length > 1 && (
        <Segmented
          label="Chart range"
          value={ranges.includes(range) ? range : (ranges[1] ?? ranges[0] ?? range)}
          options={ranges.map((ms) => ({ value: ms, label: rangeLabel(ms) }))}
          onChange={setRange}
        />
      )}

      <button
        type="button"
        className="icon-btn"
        aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        data-tip={theme === "dark" ? "Light theme" : "Dark theme"}
        onClick={toggleTheme}
      >
        {theme === "dark" ? <Sun {...ICON} /> : <Moon {...ICON} />}
      </button>
    </header>
  );
}
