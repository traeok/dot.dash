import { curveMonotoneX } from "@visx/curve";
import { LinearGradient } from "@visx/gradient";
import { useParentSize } from "@visx/responsive";
import { scaleLinear } from "@visx/scale";
import { AreaClosed, LinePath } from "@visx/shape";
import { useId, useMemo } from "react";
import { clock } from "../lib/format";
import { downsample, firstAtOrAfter, nearest, type Point } from "../lib/series";
import { scrubIndex, useScrub } from "./useScrub";

export interface TimeChartProps {
  t: readonly number[];
  v: readonly number[];
  /** The time window to draw. */
  from: number;
  to: number;
  /** Top of the value axis. */
  max: number;
  /** Values that get a gridline. The highest one is labelled, which is enough to read the scale. */
  ticks?: number[];
  tickFormat?: (value: number) => string;
  format: (value: number) => string;
  /** Read out by screen readers in place of the picture. */
  summary: string;
  /** Short note in the bottom-left corner saying how far back the chart reaches. */
  since?: string;
  /** Space kept clear on the left for tick labels, usually the tile padding. */
  inset?: number;
}

const TOP = 12;
const END = 14;

/** A single series over time: a 2px line over a soft wash, with a crosshair on hover and arrow keys. */
export function TimeChart(props: TimeChartProps) {
  const { t, v, from, to, max, ticks = [], format, summary, since, inset = 20 } = props;
  const tickFormat = props.tickFormat ?? format;
  const { parentRef, width, height } = useParentSize({ debounceTime: 40 });
  const gradient = `wash-${useId().replace(/[^a-z0-9]/gi, "")}`;

  const points = useMemo(
    () => downsample(t, v, firstAtOrAfter(t, from), Math.max(24, Math.floor(width / 3))),
    [t, v, from, width],
  );

  const x = scaleLinear({ domain: [from, to], range: [0, Math.max(1, width - END)] });
  const y = scaleLinear({ domain: [0, max], range: [height, TOP], clamp: true });
  const { scrub, handlers } = useScrub(points.length);
  const active = scrubIndex(scrub, points.length, (px) => nearest(points, x.invert(px)));
  const focus = active === null ? null : (points[active] as Point);
  const last = points[points.length - 1];
  const ready = width > 0 && height > 0;
  const top = Math.max(...ticks);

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
            id={gradient}
            from="currentColor"
            to="currentColor"
            fromOpacity={0.26}
            toOpacity={0.02}
          />
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={0}
                x2={width}
                y1={Math.round(y(tick)) + 0.5}
                y2={Math.round(y(tick)) + 0.5}
                stroke="var(--line)"
              />
              {tick === top && (
                <text className="chart-tick" x={inset} y={y(tick) + 13}>
                  {tickFormat(tick)}
                </text>
              )}
            </g>
          ))}
          {points.length > 1 && (
            <>
              <AreaClosed<Point>
                data={points}
                x={(p) => x(p.t)}
                y={(p) => y(p.v)}
                yScale={y}
                curve={curveMonotoneX}
                fill={`url(#${gradient})`}
              />
              <LinePath<Point>
                data={points}
                x={(p) => x(p.t)}
                y={(p) => y(p.v)}
                curve={curveMonotoneX}
                stroke="currentColor"
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </>
          )}
          {since && (
            <text className="chart-tick" x={inset} y={height - 10}>
              {since}
            </text>
          )}
          {focus ? (
            <>
              <line
                x1={Math.round(x(focus.t)) + 0.5}
                x2={Math.round(x(focus.t)) + 0.5}
                y1={0}
                y2={height}
                stroke="currentColor"
                strokeOpacity={0.45}
              />
              <circle
                cx={x(focus.t)}
                cy={y(focus.v)}
                r={4}
                fill="currentColor"
                stroke="var(--ring)"
                strokeWidth={2}
              />
            </>
          ) : (
            last && (
              <circle
                cx={x(last.t)}
                cy={y(last.v)}
                r={4}
                fill="currentColor"
                stroke="var(--ring)"
                strokeWidth={2}
              />
            )
          )}
        </svg>
      )}
      {ready && focus && (
        <div
          className="chart-tip"
          style={{
            left: Math.min(Math.max(x(focus.t), 52), width - 52),
            top: y(focus.v) > 56 ? y(focus.v) - 50 : y(focus.v) + 14,
            translate: "-50% 0",
          }}
        >
          <div className="num font-medium">{format(focus.v)}</div>
          <div className="num opacity-70">{clock(focus.t)}</div>
        </div>
      )}
    </div>
  );
}
