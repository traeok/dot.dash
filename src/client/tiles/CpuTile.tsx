import { CoreBars } from "../charts/CoreBars";
import { TimeChart } from "../charts/TimeChart";
import { PercentFigure } from "../components/Num";
import { Tile } from "../components/Tile";
import { percent, rangeLabel, rangeWords } from "../lib/format";
import { firstAtOrAfter, percentCeiling, summarize } from "../lib/series";
import type { VitalsProps } from "./types";

export function CpuTile({ spec, machine, from, to, range, order }: VitalsProps) {
  const { sample, history } = machine;
  const stats = summarize(history.cpu, firstAtOrAfter(history.t, from));
  const ceiling = percentCeiling(stats.max);
  return (
    <Tile spec={spec} label="CPU" skin="garnet" order={order}>
      <div className="tile-body">
        <div className="flex items-start justify-between gap-4">
          <h2 className="tile-title">CPU</h2>
          {sample && <CoreBars cores={sample.cores} />}
        </div>
        <div className="flex items-end justify-between gap-4">
          <div className="figure">{sample ? <PercentFigure value={sample.cpu} /> : "–"}</div>
          {sample && (
            <div className="meta hide-tight pb-1 text-right text-ink-2">
              <div>Load {sample.load.map((n) => n.toFixed(2)).join(" · ")}</div>
              <div>
                {sample.temp !== null && `${Math.round(sample.temp)} °C · `}
                peak {percent(stats.max)}
              </div>
            </div>
          )}
        </div>
        <div className="bleed mt-3 flex min-h-0 flex-1">
          <TimeChart
            t={history.t}
            v={history.cpu}
            from={from}
            to={to}
            max={ceiling}
            ticks={[ceiling / 2, ceiling]}
            tickFormat={(value) => `${value}%`}
            format={percent}
            since={`${rangeLabel(range)} ago`}
            summary={`CPU over the last ${rangeWords(range)}: now ${percent(sample?.cpu ?? 0)}, low ${percent(stats.min)}, high ${percent(stats.max)}`}
          />
        </div>
      </div>
    </Tile>
  );
}
