import type { ServicePoint } from "../../shared/types";

/**
 * A service's recent checks as Morse: a dot for each answer, a dash for each
 * miss, newest on the right. Hidden from screen readers; the row says the same
 * thing in words.
 */
export function Morse({ history, take = 30 }: { history: readonly ServicePoint[]; take?: number }) {
  const recent = history.length > take ? history.slice(-take) : history;
  return (
    <span className="morse" aria-hidden="true">
      {recent.map((point) => (
        <i key={point.t} data-miss={point.ok ? undefined : ""} />
      ))}
    </span>
  );
}
