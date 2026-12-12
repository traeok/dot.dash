import NumberFlow from "@number-flow/react";
import { splitBytes } from "../lib/format";

/** A figure whose digits roll to their new value instead of snapping. */
export function Num({ value, digits = 0 }: { value: number; digits?: number }) {
  return (
    <NumberFlow
      value={Number.isFinite(value) ? value : 0}
      format={{ minimumFractionDigits: 0, maximumFractionDigits: digits, useGrouping: false }}
    />
  );
}

/** A percentage as a headline figure. Under ten it keeps a decimal. */
export function PercentFigure({ value }: { value: number }) {
  return (
    <>
      <Num value={value} digits={value < 10 ? 1 : 0} />
      <span className="figure-unit">%</span>
    </>
  );
}

/** A byte count as a headline figure, with the unit set smaller beside it. */
export function BytesFigure({ value, perSecond = false }: { value: number; perSecond?: boolean }) {
  const [text, unit] = splitBytes(value);
  return (
    <>
      <Num value={Number(text)} digits={1} />
      <span className="figure-unit">
        {unit}
        {perSecond && "/s"}
      </span>
    </>
  );
}
