import { Glyph } from "../components/Glyph";
import { Tile } from "../components/Tile";
import { duration } from "../lib/format";
import { useNow } from "../lib/hooks";
import { machineStatus } from "../lib/status";
import type { VitalsProps } from "./types";

export function HostTile({ spec, machine, order }: VitalsProps) {
  const now = useNow();
  const { info } = machine;
  const status = machineStatus(machine);
  return (
    <Tile spec={spec} label="Machine" order={order}>
      <div className="tile-body justify-center">
        <div className="flex items-center gap-2">
          <Glyph shape={status.shape} tone={status.tone} />
          <h2 className="truncate text-[15px] leading-5 font-medium">
            {info?.hostname ?? machine.name}
          </h2>
          <span className="sr-only">{status.label}</span>
        </div>
        {machine.online || !machine.error ? (
          info && (
            <>
              <p
                className="mt-1 truncate text-[12px] leading-4 text-ink-2"
                title={`${info.os} · ${info.kernel}`}
              >
                {info.os}
              </p>
              <p className="meta mt-0.5 truncate">
                Up {duration(now - info.bootTime)}
                {info.docker && ` · Docker ${info.docker}`}
              </p>
              <dl className="when-tall mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px] leading-4">
                <dt className="text-ink-3">CPU</dt>
                <dd className="truncate text-ink-2" title={info.cpuModel}>
                  {info.cpuModel} · {info.cores} threads
                </dd>
                <dt className="text-ink-3">Kernel</dt>
                <dd className="truncate text-ink-2">
                  {info.kernel} · {info.arch}
                </dd>
              </dl>
            </>
          )
        ) : (
          <p className="mt-1 text-[12px] leading-4 text-ink-2">Offline: {machine.error}</p>
        )}
      </div>
    </Tile>
  );
}
