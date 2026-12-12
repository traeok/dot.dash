import { TimeChart } from "../charts/TimeChart";
import { BytesFigure } from "../components/Num";
import { Tile } from "../components/Tile";
import { bytes, percent, rangeLabel, rangeWords } from "../lib/format";
import { firstAtOrAfter, summarize } from "../lib/series";
import type { VitalsProps } from "./types";

export function MemoryTile({ spec, machine, from, to, range, order }: VitalsProps) {
  const { sample, history } = machine;
  const stats = summarize(history.mem, firstAtOrAfter(history.t, from));
  const total = sample?.memTotal ?? 0;
  const used = sample?.memUsed ?? 0;
  const cache = sample?.memCache ?? 0;
  const free = Math.max(0, total - used - cache);
  const share = (part: number) => (total > 0 ? (part / total) * 100 : 0);
  const parts = [
    { name: "Used", value: used, opacity: 1 },
    { name: "Cache", value: cache, opacity: 0.46 },
    { name: "Free", value: free, opacity: 0.18 },
  ];

  return (
    <Tile spec={spec} label="Memory" skin="lagoon" order={order}>
      <div className="tile-body">
        <div className="flex items-start justify-between gap-4">
          <h2 className="tile-title">Memory</h2>
          {sample && sample.swapTotal > 0 && (
            <span className="meta mt-0.5">
              Swap {bytes(sample.swapUsed)} of {bytes(sample.swapTotal)}
            </span>
          )}
        </div>
        <div className="mt-1 flex items-baseline gap-2">
          <span className="figure">{sample ? <BytesFigure value={used} /> : "–"}</span>
          {sample && <span className="text-[13px] text-ink-2">of {bytes(total)}</span>}
        </div>
        {sample && (
          <>
            <div
              className="mt-3 flex h-2 gap-0.5"
              role="img"
              aria-label={parts.map((p) => `${p.name} ${percent(share(p.value))}`).join(", ")}
            >
              {parts.map(
                (part) =>
                  part.value > 0 && (
                    <div
                      key={part.name}
                      className="min-w-1 rounded-full bg-current transition-[flex-grow] duration-500"
                      style={{ flexGrow: part.value, flexBasis: 0, opacity: part.opacity }}
                      data-tip={`${part.name} · ${bytes(part.value)}`}
                    />
                  ),
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 text-[12px] leading-4 text-ink-2">
              {parts.map((part) => (
                <span key={part.name} className="flex items-center gap-1.5">
                  <span className="size-2 rounded-[2px] bg-ink" style={{ opacity: part.opacity }} />
                  {part.name}
                  <span className="num font-mono">{percent(share(part.value))}</span>
                </span>
              ))}
            </div>
          </>
        )}
        <div className="bleed mt-3 flex min-h-0 flex-1">
          <TimeChart
            t={history.t}
            v={history.mem}
            from={from}
            to={to}
            max={100}
            ticks={[50, 100]}
            tickFormat={(value) => `${value}%`}
            format={percent}
            since={`${rangeLabel(range)} ago`}
            summary={`Memory in use over the last ${rangeWords(range)}: now ${percent(share(used))}, low ${percent(stats.min)}, high ${percent(stats.max)}`}
          />
        </div>
      </div>
    </Tile>
  );
}
