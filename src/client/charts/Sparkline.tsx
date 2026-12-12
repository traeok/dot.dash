import { curveMonotoneX } from "@visx/curve";
import { scaleLinear } from "@visx/scale";
import { LinePath } from "@visx/shape";

interface SparklineProps {
  values: readonly number[];
  width?: number;
  height?: number;
  /** Lowest value the top of the box can stand for, so a flat idle line stays near the bottom. */
  floor?: number;
  /** How many of the latest values to draw. */
  take?: number;
}

/** A trend at a glance beside a figure. It has no axis and no hover; the figure carries the value. */
export function Sparkline({
  values,
  width = 56,
  height = 16,
  floor = 1,
  take = 45,
}: SparklineProps) {
  const data = values.length > take ? values.slice(-take) : values;
  if (data.length < 2) return <svg width={width} height={height} aria-hidden="true" />;
  const max = Math.max(floor, ...data);
  const x = scaleLinear({ domain: [0, take - 1], range: [1, width - 1] });
  const y = scaleLinear({ domain: [0, max], range: [height - 1.5, 1.5] });
  const offset = take - data.length;
  return (
    <svg width={width} height={height} aria-hidden="true" className="block">
      <LinePath
        data={data as number[]}
        x={(_, i) => x(i + offset)}
        y={(value) => y(value)}
        curve={curveMonotoneX}
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
