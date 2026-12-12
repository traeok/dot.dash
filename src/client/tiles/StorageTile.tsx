import { TriangleAlert } from "lucide-react";
import { Tile } from "../components/Tile";
import { bytes, percent, rate } from "../lib/format";
import type { VitalsProps } from "./types";

const NEARLY_FULL = 90;

export function StorageTile({ spec, machine, order }: VitalsProps) {
  const { fs, sample } = machine;
  return (
    <Tile spec={spec} label="Storage" skin="brass" order={order}>
      <div className="tile-body">
        <h2 className="tile-title">Storage</h2>
        {fs.length === 0 ? (
          <p className="mt-2 text-[13px] text-ink-2">No disks to show</p>
        ) : (
          <ul className="scroll-y -mr-2 mt-2 flex min-h-0 flex-1 flex-col gap-3 pr-2">
            {fs.map((disk) => {
              const share = disk.total > 0 ? (disk.used / disk.total) * 100 : 0;
              const tight = share >= NEARLY_FULL;
              return (
                <li key={disk.mount}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 font-mono text-[12px] leading-4">
                      {tight && (
                        <TriangleAlert
                          size={16}
                          strokeWidth={1.5}
                          className="flex-none self-center"
                          aria-label="Nearly full"
                        />
                      )}
                      <span
                        className="truncate"
                        title={`${disk.mount} · ${disk.device} · ${disk.type}`}
                      >
                        {disk.mount}
                      </span>
                    </span>
                    <span className="meta flex-none text-ink-2">{bytes(disk.avail)} free</span>
                  </div>
                  {/* biome-ignore lint/a11y/useSemanticElements: a native meter cannot be styled to sit on the tile gradient consistently across browsers */}
                  <div
                    className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-track"
                    role="meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(share)}
                    aria-label={`${disk.mount}: ${percent(share)} used, ${bytes(disk.avail)} free of ${bytes(disk.total)}`}
                    data-tip={`${percent(share)} of ${bytes(disk.total)} used`}
                  >
                    <div
                      className="h-full rounded-full bg-current transition-[width] duration-500"
                      style={{ width: `${Math.max(2, share)}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {sample && (
          <div className="meta when-roomy mt-3 flex gap-x-4 text-ink-2">
            <span>Read {rate(sample.diskRead)}</span>
            <span>Write {rate(sample.diskWrite)}</span>
          </div>
        )}
      </div>
    </Tile>
  );
}
