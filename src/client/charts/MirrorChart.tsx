import { curveMonotoneX } from "@visx/curve";
import { LinearGradient } from "@visx/gradient";
import { useParentSize } from "@visx/responsive";
import { scaleLinear } from "@visx/scale";
import { AreaClosed, LinePath } from "@visx/shape";
import { useId, useMemo } from "react";
import { clock, rate } from "../lib/format";
import {
  downsample,
  firstAtOrAfter,
  nearest,
  niceByteCeiling,
  type Point,
  summarize,
} from "../lib/series";
import { scrubIndex, useScrub } from "./useScrub";

export interface MirrorChartProps {
  t: readonly number[];
  /** Drawn above the baseline. */
  above: readonly number[];
  /** Drawn below it, on the same scale. */
  below: readonly number[];
  labels: [above: string, below: string];
  from: number;
  to: number;
  /** The least each half's scale covers, so charts side by side can share one. */
  peaks?: [above: number, below: number];
  summary: string;
  inset?: number;
}

const TOP = 12;
const BOTTOM = 10;
const END = 14;

/**
 * Two rates that share a unit, mirrored around one baseline. Both halves use
 * the same pixels-per-byte, so their heights compare directly; the baseline
 * sits wherever that leaves each side the room it needs.
 */
export function MirrorChart(props: MirrorChartProps) {
  const { t, above, below, labels, from, to, summary, inset = 20 } = props;
  const [leastA, leastB] = props.peaks ?? [0, 0];
  const { parentRef, width, height } = useParentSize({ debounceTime: 40 });
  const id = useId().replace(/[^a-z0-9]/gi, "");

  const { a, b, peakA, peakB } = useMemo(() => {
    const start = firstAtOrAfter(t, from);
    const limit = Math.max(24, Math.floor(width / 3));
    return {
      a: downsample(t, above, start, limit),
      b: downsample(t, below, start, limit),
      peakA: niceByteCeiling(Math.max(leastA, summarize(above, start).max), 16 * 1024),
      peakB: niceByteCeiling(Math.max(leastB, summarize(below, start).max), 16 * 1024),
    };
  }, [t, above, below, from, width, leastA, leastB]);

  const room = Math.max(1, height - TOP - BOTTOM);
  // Give the quieter side at least 30% so it never collapses into the baseline.
  const share = Math.min(0.7, Math.max(0.3, peakA / (peakA + peakB)));
  const perByte = Math.min((room * share) / peakA, (room * (1 - share)) / peakB);
  const mid = TOP + room * share;

  const x = scaleLinear({ domain: [from, to], range: [0, Math.max(1, width - END)] });
  const up = scaleLinear({ domain: [0, peakA], range: [mid, mid - peakA * perByte] });
  const down = scaleLinear({ domain: [0, peakB], range: [mid, mid + peakB * perByte] });

  const { scrub, handlers } = useScrub(a.length);
  const active = scrubIndex(scrub, a.length, (px) => nearest(a, x.invert(px)));
  const focusA = active === null ? null : (a[active] as Point);
  const focusB = focusA ? (b[nearest(b, focusA.t)] ?? null) : null;
  const lastA = a[a.length - 1];
  const lastB = b[b.length - 1];
  const ready = width > 0 && height > 0;
  const topLine = Math.round(up(peakA)) + 0.5;

  return (
    <div
      ref={parentRef}
      className="chart touch-pan-y"
      role="img"
      aria-label={summary}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: focus lets the arrow keys move the crosshair
      tabIndex={0}
      {...handlers}
    >
      {ready && (
        <svg aria-hidden="true">
          <LinearGradient
            id={`${id}a`}
            from="currentColor"
            to="currentColor"
            fromOpacity={0.26}
            toOpacity={0.03}
          />
          <LinearGradient
            id={`${id}b`}
            from="currentColor"
            to="currentColor"
            fromOpacity={0.02}
            toOpacity={0.16}
          />
          <line x1={0} x2={width} y1={topLine} y2={topLine} stroke="var(--line)" />
          <text className="chart-tick" x={inset} y={topLine + 13}>
            {rate(peakA)}
          </text>
          {a.length > 1 && (
            <>
              <AreaClosed<Point>
                data={a}
                x={(p) => x(p.t)}
                y={(p) => up(p.v)}
                yScale={up}
                curve={curveMonotoneX}
                fill={`url(#${id}a)`}
              />
              <AreaClosed<Point>
                data={b}
                x={(p) => x(p.t)}
                y={(p) => down(p.v)}
                yScale={down}
                curve={curveMonotoneX}
                fill={`url(#${id}b)`}
              />
              <LinePath<Point>
                data={a}
                x={(p) => x(p.t)}
                y={(p) => up(p.v)}
                curve={curveMonotoneX}
                stroke="currentColor"
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <LinePath<Point>
                data={b}
                x={(p) => x(p.t)}
                y={(p) => down(p.v)}
                curve={curveMonotoneX}
                stroke="currentColor"
                strokeOpacity={0.62}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </>
          )}
          <line
            x1={0}
            x2={width}
            y1={Math.round(mid) + 0.5}
            y2={Math.round(mid) + 0.5}
            stroke="currentColor"
            strokeOpacity={0.3}
          />
          {focusA && (
            <line
              x1={Math.round(x(focusA.t)) + 0.5}
              x2={Math.round(x(focusA.t)) + 0.5}
              y1={0}
              y2={height}
              stroke="currentColor"
              strokeOpacity={0.45}
            />
          )}
          {[[focusA ?? lastA, up] as const, [focusB ?? lastB, down] as const].map(
            ([point, scale], index) =>
              point && (
                <circle
                  // biome-ignore lint/suspicious/noArrayIndexKey: two fixed series
                  key={index}
                  cx={x(point.t)}
                  cy={scale(point.v)}
                  r={4}
                  fill="currentColor"
                  stroke="var(--ring)"
                  strokeWidth={2}
                />
              ),
          )}
        </svg>
      )}
      {ready && focusA && (
        <div
          className="chart-tip"
          style={{
            left: Math.min(Math.max(x(focusA.t), 76), width - 76),
            top: 4,
            translate: "-50% 0",
          }}
        >
          <Row keyOpacity={1} value={rate(focusA.v)} label={labels[0]} />
          {focusB && <Row keyOpacity={0.62} value={rate(focusB.v)} label={labels[1]} />}
          <div className="num opacity-70">{clock(focusA.t)}</div>
        </div>
      )}
    </div>
  );
}

function Row({ keyOpacity, value, label }: { keyOpacity: number; value: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="h-0.5 w-3 rounded-full bg-current" style={{ opacity: keyOpacity }} />
      <span className="num font-medium">{value}</span>
      <span className="opacity-70">{label}</span>
    </div>
  );
}
