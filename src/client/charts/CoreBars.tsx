import { percent } from "../lib/format";

/** One thin column per core, each in a well a shade darker than the tile, so the spread of load reads at a glance. */
export function CoreBars({ cores }: { cores: readonly number[] }) {
  if (cores.length === 0) return null;
  // Past 32 cores the columns thin out rather than push the tile wider.
  const thin = cores.length > 32;
  return (
    <div
      className="flex h-6 items-stretch"
      style={{ gap: thin ? 1 : 2 }}
      role="img"
      aria-label={`Load per core, ${cores.length} cores, busiest at ${percent(Math.max(...cores))}`}
    >
      {cores.map((value, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: cores have no identity beyond their position
          key={index}
          className="relative flex items-end overflow-hidden rounded-[2px] bg-black/20"
          style={{ width: thin ? 2 : cores.length > 16 ? 4 : 6 }}
          data-tip={`Core ${index} · ${percent(value)}`}
        >
          <div
            className="w-full rounded-[2px] bg-current opacity-90 transition-[height] duration-500"
            style={{ height: `${Math.max(8, value)}%` }}
          />
        </div>
      ))}
    </div>
  );
}
