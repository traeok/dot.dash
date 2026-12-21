import { busiestGpu } from "../../shared/gpu";
import { CoreBars } from "../charts/CoreBars";
import { TimeChart } from "../charts/TimeChart";
import { PercentFigure } from "../components/Num";
import { Tile } from "../components/Tile";
import { bytes, percent, rangeLabel, rangeWords } from "../lib/format";
import { firstAtOrAfter, percentCeiling, summarize } from "../lib/series";
import type { VitalsProps } from "./types";

export function GpuTile({ spec, machine, from, to, range, order }: VitalsProps) {
  const { sample, history } = machine;
  const gpus = sample?.gpus ?? [];
  // With several GPUs, the figure and the chart follow the busiest.
  const gpu = busiestGpu(gpus);
  const stats = summarize(history.gpu, firstAtOrAfter(history.t, from));
  const ceiling = percentCeiling(stats.max);
  return (
    <Tile spec={spec} label="GPU" skin="amethyst" order={order}>
      <div className="tile-body">
        <div className="flex items-start justify-between gap-4">
          <h2 className="tile-title">GPU</h2>
          {gpus.length > 1 && <CoreBars cores={gpus.map((g) => g.usage)} />}
        </div>
        <div className="flex items-end justify-between gap-4">
          <div className="figure">{gpu ? <PercentFigure value={gpu.usage} /> : "–"}</div>
          {sample && (
            <div className="meta hide-tight pb-1 text-right text-ink-2">
              {gpu ? (
                <>
                  {gpu.name !== null && <div>{gpu.name}</div>}
                  {gpu.memUsed !== null && gpu.memTotal !== null && (
                    <div>
                      {bytes(gpu.memUsed)} of {bytes(gpu.memTotal)}
                    </div>
                  )}
                  <div>
                    {gpu.temp !== null && `${Math.round(gpu.temp)} °C · `}
                    peak {percent(stats.max)}
                  </div>
                </>
              ) : (
                <div>No GPU found</div>
              )}
            </div>
          )}
        </div>
        <div className="bleed mt-3 flex min-h-0 flex-1">
          <TimeChart
            t={history.t}
            v={history.gpu}
            from={from}
            to={to}
            max={ceiling}
            ticks={[ceiling / 2, ceiling]}
            tickFormat={(value) => `${value}%`}
            format={percent}
            since={`${rangeLabel(range)} ago`}
            summary={`GPU over the last ${rangeWords(range)}: now ${percent(gpu?.usage ?? 0)}, low ${percent(stats.min)}, high ${percent(stats.max)}`}
          />
        </div>
      </div>
    </Tile>
  );
}
