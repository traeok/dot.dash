import { ArrowDown, ArrowUp } from "lucide-react";
import { MirrorChart } from "../charts/MirrorChart";
import { BytesFigure } from "../components/Num";
import { Tile } from "../components/Tile";
import { rangeWords, rate } from "../lib/format";
import { firstAtOrAfter, summarize } from "../lib/series";
import type { VitalsProps } from "./types";

export function NetworkTile({ spec, machine, from, to, range, order }: VitalsProps) {
  const { sample, history } = machine;
  const start = firstAtOrAfter(history.t, from);
  const peakDown = summarize(history.netRx, start).max;
  const peakUp = summarize(history.netTx, start).max;
  return (
    <Tile spec={spec} label="Network" skin="cobalt" order={order}>
      <div className="tile-body">
        <h2 className="tile-title">Network</h2>
        <div className="mt-2 flex gap-8">
          <div>
            <div className="flex items-center gap-1 text-[12px] leading-4 text-ink-2">
              <ArrowDown size={16} strokeWidth={1.5} aria-hidden="true" />
              Down
            </div>
            <div className="figure figure-sm mt-1">
              {sample ? <BytesFigure value={sample.netRx} perSecond /> : "–"}
            </div>
          </div>
          <div>
            <div className="flex items-center gap-1 text-[12px] leading-4 text-ink-2">
              <ArrowUp size={16} strokeWidth={1.5} aria-hidden="true" />
              Up
            </div>
            <div className="figure figure-sm mt-1">
              {sample ? <BytesFigure value={sample.netTx} perSecond /> : "–"}
            </div>
          </div>
        </div>
        <div className="bleed mt-3 flex min-h-0 flex-1">
          <MirrorChart
            t={history.t}
            above={history.netRx}
            below={history.netTx}
            labels={["down", "up"]}
            from={from}
            to={to}
            summary={`Network over the last ${rangeWords(range)}: down ${rate(sample?.netRx ?? 0)} now, peak ${rate(peakDown)}; up ${rate(sample?.netTx ?? 0)} now, peak ${rate(peakUp)}`}
          />
        </div>
      </div>
    </Tile>
  );
}
