import { type CSSProperties, useEffect } from "react";
import type { DashState, MachineState, TileSpec } from "../shared/types";
import { ContainerSheet } from "./ContainerSheet";
import { Glyph } from "./components/Glyph";
import { Header } from "./components/Header";
import { Tips } from "./components/Tips";
import { Toasts } from "./components/Toasts";
import { defaultLayout, rowsFor } from "./lib/layout";
import { ALL_MACHINES } from "./lib/machines";
import { containerStatus } from "./lib/status";
import { Overview } from "./Overview";
import { connect, useStore } from "./store";
import { BusiestTile } from "./tiles/BusiestTile";
import { ContainersTile } from "./tiles/ContainersTile";
import { CpuTile } from "./tiles/CpuTile";
import { GpuTile } from "./tiles/GpuTile";
import { HostTile } from "./tiles/HostTile";
import { MemoryTile } from "./tiles/MemoryTile";
import { NetworkTile } from "./tiles/NetworkTile";
import { ServicesTile } from "./tiles/ServicesTile";
import { StorageTile } from "./tiles/StorageTile";

export function App() {
  const dash = useStore((s) => s.dash);
  const connection = useStore((s) => s.connection);
  const machineId = useStore((s) => s.machineId);
  const range = useStore((s) => s.range);

  useEffect(() => connect(), []);

  const machine = dash?.machines.find((m) => m.id === machineId) ?? dash?.machines[0];

  // Put the number of things needing attention in the tab title.
  useEffect(() => {
    if (!dash) return;
    const troubled =
      dash.machines.flatMap((m) => m.containers).filter((c) => containerStatus(c).attention)
        .length +
      dash.services.filter((s) => s.status === "down").length +
      dash.machines.filter((m) => !m.online && m.error).length;
    document.title = troubled > 0 ? `(${troubled}) ${dash.title}` : dash.title;
  }, [dash]);

  if (!dash || !machine) {
    return (
      <div className="grid h-full place-items-center">
        <p className="flex items-center gap-2 text-[14px] text-ink-2" role="status">
          <Glyph shape="busy" />
          {connection === "connecting" ? "Connecting" : "Waiting for the server"}
        </p>
      </div>
    );
  }

  const window = Math.min(range, dash.window);
  const all = machineId === ALL_MACHINES;
  return (
    <div className="shell">
      <Header dash={dash} machineId={all ? ALL_MACHINES : machine.id} />
      {all ? (
        <Overview dash={dash} range={window} />
      ) : (
        <MachineGrid dash={dash} machine={machine} window={window} />
      )}
      <ContainerSheet />
      <Toasts />
      <Tips />
    </div>
  );
}

interface MachineGridProps {
  dash: DashState;
  machine: MachineState;
  window: number;
}

/** One machine in full, on the tile grid. */
function MachineGrid({ dash, machine, window }: MachineGridProps) {
  const hasGpu = (machine.sample?.gpus.length ?? 0) > 0;
  const layout = dash.layout ?? defaultLayout(dash.services.length > 0, hasGpu);
  const rows = rowsFor(layout);
  const to = machine.history.t[machine.history.t.length - 1] ?? Date.now();
  const from = to - window;

  return (
    <main
      className="grid-tiles"
      style={
        rows > 8
          ? ({ gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` } as CSSProperties)
          : undefined
      }
    >
      {layout.map((spec, index) => (
        <TileFor
          // biome-ignore lint/suspicious/noArrayIndexKey: the layout is a fixed list
          key={`${spec.type}-${index}`}
          spec={spec}
          order={index}
          machine={machine}
          from={from}
          to={to}
          range={window}
        />
      ))}
    </main>
  );
}

interface TileForProps {
  spec: TileSpec;
  order: number;
  machine: MachineState;
  from: number;
  to: number;
  range: number;
}

function TileFor({ spec, order, machine, from, to, range }: TileForProps) {
  const services = useStore((s) => s.dash?.services);
  const canAct = useStore((s) => s.dash?.canAct ?? false);
  const portLinks = useStore((s) => s.dash?.portLinks ?? false);
  const vitals = { spec, order, machine, from, to, range };
  switch (spec.type) {
    case "cpu":
      return <CpuTile {...vitals} />;
    case "gpu":
      return <GpuTile {...vitals} />;
    case "memory":
      return <MemoryTile {...vitals} />;
    case "network":
      return <NetworkTile {...vitals} />;
    case "storage":
      return <StorageTile {...vitals} />;
    case "host":
      return <HostTile {...vitals} />;
    case "containers":
      return (
        <ContainersTile
          spec={spec}
          order={order}
          machine={machine}
          canAct={canAct}
          portLinks={portLinks}
        />
      );
    case "services":
      return <ServicesTile spec={spec} order={order} services={services ?? []} />;
    case "busiest":
      return <BusiestTile spec={spec} order={order} machine={machine} />;
  }
}
